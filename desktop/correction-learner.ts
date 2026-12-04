import { randomUUID } from 'node:crypto';
import { scopedTerms, termKey } from './hotwords';
import type { InferenceClient, OnlineSecrets } from './inference';
import { decideRuntime } from './precheck';
import { hasCorrectionDiff } from './prompts';
import type { AcpmRuntimeInfo, Settings, Term, TermGroup } from './shared';
import type { LibraryStore } from './store';

/**
 * Tracks post-dictation user edits for 25 seconds (and debounced manuscript edits),
 * extracts novel terms via LLM, atomically appends them to SQLite, and manages the
 * 6-second undoable toast state.
 */
export class CorrectionLearner {
  private observation?: { id: string; group: TermGroup };
  private learned: Term[] = [];
  private dismissTimer?: NodeJS.Timeout;
  private readonly manuscriptEdits = new Map<string, {
    baseText: string;
    editedText: string;
    transcript?: string;
    group: TermGroup;
    timer?: NodeJS.Timeout;
  }>();

  constructor(
    private readonly store: LibraryStore,
    private readonly inference: InferenceClient,
    private readonly getContext: () => {
      settings: Settings;
      acpm: AcpmRuntimeInfo;
      secrets: OnlineSecrets;
      shuttingDown: boolean;
    },
    private readonly onChanged: () => void,
    private readonly onLibrarySynced: () => void,
    private readonly onToastUpdated: (terms: string[] | undefined) => void,
    private readonly onNotice: (message: string) => void,
    private readonly manuscriptEditDebounceMs = 2500,
  ) {}

  arm(id: string, group: TermGroup): void {
    this.observation = { id, group };
  }

  disarm(): void {
    this.observation = undefined;
  }

  scheduleManuscriptEdit(entry: {
    manuscriptId: string;
    baseText: string;
    editedText: string;
    transcript?: string;
    group: TermGroup;
  }): void {
    if (!entry.manuscriptId || typeof entry.baseText !== 'string' || typeof entry.editedText !== 'string') return;
    const existing = this.manuscriptEdits.get(entry.manuscriptId);
    if (existing?.timer) clearTimeout(existing.timer);
    const baseText = existing ? existing.baseText : entry.baseText;
    const transcript = existing?.transcript ?? entry.transcript;
    const group = existing ? existing.group : entry.group;
    if (!hasCorrectionDiff(baseText, entry.editedText)) {
      this.manuscriptEdits.delete(entry.manuscriptId);
      return;
    }
    const timer = setTimeout(() => {
      void this.flushManuscriptEdit(entry.manuscriptId);
    }, Math.max(0, this.manuscriptEditDebounceMs));
    this.manuscriptEdits.set(entry.manuscriptId, {
      baseText,
      editedText: entry.editedText,
      transcript,
      group,
      timer,
    });
  }

  cancelManuscriptEdit(manuscriptId?: string): void {
    if (manuscriptId !== undefined) {
      const existing = this.manuscriptEdits.get(manuscriptId);
      if (existing?.timer) clearTimeout(existing.timer);
      this.manuscriptEdits.delete(manuscriptId);
      return;
    }
    for (const pending of this.manuscriptEdits.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.manuscriptEdits.clear();
  }

  private async flushManuscriptEdit(manuscriptId: string): Promise<void> {
    const pending = this.manuscriptEdits.get(manuscriptId);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.manuscriptEdits.delete(manuscriptId);
    await this.learnFromDiff(pending.baseText, pending.editedText, pending.group, pending.transcript);
  }

  syncToastOnStateChange(busy: boolean, currentTerms?: string[]): string[] | undefined {
    if (!busy && this.learned.length && !currentTerms) {
      const names = this.learned.map(item => item.term);
      clearTimeout(this.dismissTimer);
      this.dismissTimer = setTimeout(() => {
        this.clear();
        this.onChanged();
      }, 6000);
      return names;
    }
    return currentTerms;
  }

  clear(): void {
    clearTimeout(this.dismissTimer);
    this.dismissTimer = undefined;
    this.learned = [];
    this.onToastUpdated(undefined);
  }

  async handleCorrection(value: { observationId: string; original: string; text: string; transcript?: string }): Promise<void> {
    const observation = this.observation;
    if (!observation || value.observationId !== observation.id) return;
    this.observation = undefined;
    if (typeof value.original !== 'string' || typeof value.text !== 'string') return;
    await this.learnFromDiff(
      value.original,
      value.text,
      observation.group,
      typeof value.transcript === 'string' && value.transcript ? value.transcript : undefined,
    );
  }

  private async learnFromDiff(
    original: string,
    corrected: string,
    group: TermGroup,
    transcript?: string,
  ): Promise<void> {
    if (!hasCorrectionDiff(original, corrected)) return;

    const ctx = this.getContext();
    const runtime = decideRuntime(ctx.settings.online, ctx.acpm);
    if (runtime.capabilities.text === 'unavailable' || ctx.shuttingDown) return;

    let candidates: string[];
    try {
      candidates = await this.inference.extractCorrectionTerms(
        original,
        corrected,
        ctx.settings,
        ctx.secrets,
        transcript,
        undefined,
        runtime.capabilities.text === 'acpm',
      );
    } catch {
      return;
    }

    const after = this.getContext();
    const afterRuntime = decideRuntime(after.settings.online, after.acpm);
    if (after.shuttingDown || afterRuntime.capabilities.text === 'unavailable') return;

    const scope = scopedTerms(this.store.library.lexicon, group);
    const seen = new Set([...scope.application, ...scope.global].map(item => termKey(item.term)));
    const terms = candidates.filter(term => {
      const key = termKey(term);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!terms.length) return;

    const proposed: Term[] = terms.map(term => ({
      id: randomUUID(),
      term,
      hint: '',
      aliases: [],
      group,
      createdAt: Date.now(),
    }));
    let added: Term[];
    try {
      added = this.store.addTerms(proposed);
      this.onLibrarySynced();
    } catch {
      this.onNotice('词库保存失败，本次纠词未收录。');
      return;
    }
    if (!added.length) return;
    this.learned.push(...added);
    clearTimeout(this.dismissTimer);
    this.dismissTimer = undefined;
    this.onToastUpdated(undefined);
    this.onChanged();
  }

  undo(): void {
    const ids = this.learned.map(item => item.id);
    if (!ids.length) {
      this.clear();
      this.onChanged();
      return;
    }
    try {
      this.store.deleteTerms(ids);
      this.onLibrarySynced();
    } catch {
      this.onNotice('撤销未保存，请重试。');
      return;
    }
    this.clear();
    this.onChanged();
  }
}
