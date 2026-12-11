import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  ACTIONS,
  Action,
  AppState,
  ASRResult,
  busy,
  Capability,
  characterCount,
  cocoaNow,
  defaultAcpmInfo,
  defaultSettings,
  Destination,
  inferAppCategoryFromKey,
  isTermGroup,
  Language,
  LANGUAGES,
  Manuscript,
  NativeStatus,
  normalizeAppKey,
  Page,
  resolveEffectiveStyle,
  SECONDARY_ASR_MODEL,
  Settings,
  Shortcut,
  shortcutID,
  TaskEvent,
  Term,
  TermGroup,
  validateSettings,
} from './shared';
import { NativeBridge, TaskAudio } from './processes';
import { InferenceClient, InferenceTaskPayload, OnlineSecrets } from './inference';
import { AppInputEvent, LibraryStore } from './store';
import { decideRuntime } from './precheck';
import { matchedTermIDs, scopedTerms, selectASRHotwords, termGroup, termKey } from './hotwords';
import { DictationSession } from './dictation-session';
import { CorrectionLearner } from './correction-learner';

interface Task {
  id: string;
  action: Action;
  settings: Settings;
  destination: Destination;
  lexicon: Term[];
  started: number;
  manuscriptID: string;
  original: string;
  asrResults: ASRResult[];
  audio?: TaskAudio;
  abort: AbortController;
  audioData?: Buffer;
  audioWarning?: string;
  userText?: string;
  manual?: boolean;
  writeToFocus?: boolean;
  recordingEndedAtMs?: number;
  screenshotImage?: Buffer;
  pretranscribed?: boolean;
  session?: DictationSession;
  prefillAbort?: AbortController;
}

export class Controller extends EventEmitter {
  readonly state: AppState;
  private task?: Task;
  private shuttingDown = false;
  private userEdited = false;
  private clock?: NodeJS.Timeout;
  private dismiss?: NodeJS.Timeout;
  private cancelling?: Promise<unknown>;
  private settingsQueue: Promise<unknown> = Promise.resolve();
  private remoteRevision = 0;
  private readonly learner: CorrectionLearner;
  /** Selected text in 言墨's focused main window, if any. */
  ownSelection?: () => Promise<string>;
  /** A single local screenshot, requested only when ending an opted-in recording. */
  captureRecordingScreenshot?: () => Promise<Buffer | undefined>;

  constructor(
    readonly store: LibraryStore,
    readonly native: NativeBridge,
    readonly inference: InferenceClient,
    options?: { manuscriptEditDebounceMs?: number },
  ) {
    super();
    this.state = {
      page: 'desk', stage: 'idle', action: 'dictation', settings: store.settings, library: store.library,
      selectedID: null, draft: '', original: '', liveTranscript: '', liveProvisional: '', asrResults: [], notice: store.error, seconds: 0, level: 0,
      destinationName: '言墨文稿', checking: false, modelsChecked: false, overlayVisible: false,
      acpm: defaultAcpmInfo(store.settings.acpm.mode), acpmTokenSaved: false,
      native: { accessibility: false, eventTap: false, microphone: 0, devices: [] },
      translation: { source: '', result: '', language: store.settings.selectionTarget, loading: false, error: '' },
      captureAction: null, shortcutNotice: '', launchAtLogin: false, onlineKeys: { asr: false, text: false },
      runtime: decideRuntime(store.settings.online),
    };
    this.remoteRevision = store.remoteRevision;
    this.learner = new CorrectionLearner(
      store,
      inference,
      () => ({
        settings: this.state.settings,
        acpm: this.state.acpm,
        secrets: this.secrets(),
        shuttingDown: this.shuttingDown,
      }),
      () => this.changed(),
      () => {
        this.state.library = this.store.library;
        this.remoteRevision = this.store.remoteRevision;
      },
      terms => { this.state.learnedTerms = terms; },
      message => this.notice(message),
      options?.manuscriptEditDebounceMs,
    );

    native.on('shortcut', ({ action, destination }: { action: Action; destination: Destination }) => {
      if (action in ACTIONS) void this.perform(action, destination);
    });
    native.on('correction', value => void this.learner.handleCorrection(value));
    native.on('inputDispatched', (event: AppInputEvent) => this.recordAppInput(event));
    native.on('cancel', () => void this.cancel());
    native.on('permissions', () => void this.permissions());
    native.on('meter', ({ taskId, level }: { taskId: string; level: number }) => {
      if (this.task?.id === taskId && this.state.stage === 'recording') {
        this.state.level = Math.min(1, Math.max(0, Number(level) || 0));
        this.emit('meter', { level: this.state.level, seconds: this.state.seconds });
      }
    });
    native.on('audioSegment', ({ taskId, audioBase64, tailPreviewPcm16Base64 }: { taskId: string; audioBase64?: string; tailPreviewPcm16Base64?: string }) => {
      const task = this.task;
      if (!task || task.id !== taskId) return;
      task.session?.onAudioSegment(audioBase64, tailPreviewPcm16Base64);
    });
    native.on('audioPreviewChunk', ({ taskId, segmentIndex, pcm16Base64 }: { taskId?: string; segmentIndex?: number; pcm16Base64?: string }) => {
      const task = this.task;
      if (!task || task.id !== taskId) return;
      task.session?.onPreviewChunk(segmentIndex, pcm16Base64);
    });
    native.on('shortcutCaptured', ({ shortcut }: { shortcut?: Shortcut }) => {
      if (!shortcut) void this.endCapture();
      else void this.saveCaptured(shortcut);
    });
    native.on('fault', () => {
      if (busy(this.state.stage)) void this.cancel();
      this.notice('系统桥接已退出，请重新检查权限或重启言墨。');
    });
  }

  private keys: Partial<Record<Capability, string>> = {};
  private acpmToken = '';

  /** Decrypted by the main process; the renderer only learns whether a key exists. */
  setOnlineKeys(keys: Partial<Record<Capability, string>>) {
    this.keys = keys;
    this.state.onlineKeys = { asr: !!keys.asr, text: !!keys.text };
    this.changed();
  }

  setAcpmToken(token: string) {
    this.acpmToken = token;
    this.state.acpmTokenSaved = !!token;
    this.changed();
  }

  private secrets(): OnlineSecrets {
    return { online: this.keys, acpmToken: this.acpmToken };
  }

  changed() {
    this.state.learnedTerms = this.learner.syncToastOnStateChange(busy(this.state.stage), this.state.learnedTerms);
    this.emit('state', this.state);
  }

  private refreshRuntime() {
    this.state.runtime = decideRuntime(this.state.settings.online, this.state.acpm);
  }

  notice(message: string) {
    this.state.notice = message;
    this.changed();
  }

  private checkRemoteSyncConflict(): boolean {
    if (this.store.remoteRevision !== this.remoteRevision) {
      this.reloadLibraryFromStore();
      this.state.notice = '文稿或词库已在后台同步更新，请重试刚才的操作。';
      this.changed();
      return true;
    }
    return false;
  }

  private bindings(settings = this.state.settings) {
    return (Object.keys(ACTIONS) as Action[]).flatMap(action => settings.shortcuts[action].map(shortcut => ({ action, shortcut })));
  }

  async initialize() {
    await this.native.start();
    try {
      this.state.native = await this.native.call('configure', { bindings: this.bindings(), readContext: this.state.settings.readContext });
    } catch (error) {
      this.state.notice = (error as Error).message;
      this.state.native = await this.native.call('status');
    }
    if (!this.store.error) {
      try {
        this.store.updateSettings(this.state.settings);
        this.state.library = this.store.library;
        this.remoteRevision = this.store.remoteRevision;
      } catch {
        this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
      }
    }
    this.changed();
    await this.checkModels();
  }

  async permissions(request = false, guide: { app?: string; source?: { x: number; y: number; width: number; height: number } } = {}) {
    this.state.native = await this.native.call('permissions', { request, ...guide });
    try {
      this.state.native = await this.native.call('configure', { bindings: this.bindings(), readContext: this.state.settings.readContext });
    } catch (error) {
      this.state.native.eventTap = false;
      this.state.notice = (error as Error).message;
    }
    this.changed();
  }

  async checkModels() {
    if (this.shuttingDown || busy(this.state.stage) || this.state.checking || this.state.captureAction) return;
    const settings = structuredClone(this.state.settings);
    const outdated = () => JSON.stringify(settings.acpm) !== JSON.stringify(this.state.settings.acpm);
    this.state.checking = true;
    this.changed();
    try {
      await this.cancelling;
      const [acpm, native] = await Promise.all([
        this.inference.checkStatus(settings, this.secrets()),
        this.native.call('status'),
      ]);
      if (outdated()) return;
      this.state.acpm = acpm;
      this.state.native = native;
      this.refreshRuntime();
      if (!acpm.connected && !this.state.settings.online.asr.enabled) {
        this.state.notice = acpm.error || '未检测到运行中的 AcpmRuntime，请先启动 AcpmRuntime。';
      } else if (acpm.connected && /未检测到运行中的 AcpmRuntime|无法连接到 AcpmRuntime|AcpmRuntime 服务未在运行|AcpmRuntime 发现文件|AcpmRuntime 鉴权失败/.test(this.state.notice)) {
        this.state.notice = '';
      }
    } catch (error) {
      this.state.notice = (error as Error).message;
    } finally {
      this.state.checking = false;
      if (outdated()) await this.checkModels();
      else {
        this.state.modelsChecked = true;
        this.changed();
      }
    }
  }

  updateSettings(patch: Partial<Settings>) {
    const next = this.settingsQueue.then(() => this.applySettings(patch));
    this.settingsQueue = next.catch(() => {});
    return next;
  }

  private async applySettings(patch: Partial<Settings>) {
    if (busy(this.state.stage)) throw new Error('请先结束当前任务，再修改设置。');
    const allowed = Object.keys(defaultSettings());
    if (Object.keys(patch).some(key => !allowed.includes(key))) throw new Error('设置项目无效。');
    const proposed = { ...this.state.settings, ...patch };
    validateSettings(proposed);
    let native = this.state.native;
    if (JSON.stringify(proposed.shortcuts) !== JSON.stringify(this.state.settings.shortcuts) || proposed.readContext !== this.state.settings.readContext) {
      native = await this.native.call('configure', { bindings: this.bindings(proposed), readContext: proposed.readContext });
    }
    const acpmChanged = JSON.stringify(proposed.acpm) !== JSON.stringify(this.state.settings.acpm);
    this.state.settings = proposed;
    this.state.native = native;
    try {
      this.store.updateSettings(proposed);
      this.state.library = this.store.library;
      this.remoteRevision = this.store.remoteRevision;
    } catch {
      this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
    }
    if (this.state.selectedID && !this.state.library.manuscripts.some(item => item.id === this.state.selectedID)) {
      this.state.selectedID = null;
      this.state.draft = '';
      this.state.original = '';
      this.state.asrResults = [];
      this.userEdited = false;
    }
    if (acpmChanged) this.state.acpm = defaultAcpmInfo(proposed.acpm.mode);
    this.refreshRuntime();
    this.changed();
    this.emit('preferences', proposed);
    if (acpmChanged && !this.state.checking) await this.checkModels();
  }

  async beginCapture(action: Action) {
    if (busy(this.state.stage) || this.state.checking || !(action in ACTIONS)) return;
    this.state.captureAction = action;
    this.state.shortcutNotice = '';
    await this.native.call('captureShortcut', { enabled: true });
    this.changed();
  }

  async endCapture() {
    await this.native.call('captureShortcut', { enabled: false });
    this.state.captureAction = null;
    this.changed();
  }

  async saveCaptured(shortcut: Shortcut) {
    const action = this.state.captureAction;
    if (!action) return;
    try {
      const shortcuts = structuredClone(this.state.settings.shortcuts);
      shortcuts[action].push(shortcut);
      await this.updateSettings({ shortcuts });
      this.state.captureAction = null;
      this.state.shortcutNotice = '快捷键已保存。轻按开始，再按结束；Esc 取消。';
    } catch (error) {
      this.state.shortcutNotice = (error as Error).message;
    }
    this.changed();
  }

  async removeShortcut(action: Action, id: string) {
    const next = this.settingsQueue.then(() => {
      const shortcuts = structuredClone(this.state.settings.shortcuts);
      shortcuts[action] = shortcuts[action].filter(key => shortcutID(key) !== id);
      return this.applySettings({ shortcuts });
    });
    this.settingsQueue = next.catch(() => {});
    return next;
  }

  async resetShortcut(action: Action) {
    const next = this.settingsQueue.then(() => {
      const shortcuts = structuredClone(this.state.settings.shortcuts);
      shortcuts[action] = defaultSettings().shortcuts[action];
      return this.applySettings({ shortcuts });
    });
    this.settingsQueue = next.catch(() => {});
    return next;
  }

  setPage(page: Page) {
    if (['desk', 'manuscripts', 'dictionary', 'settings'].includes(page)) {
      if (this.state.captureAction) void this.endCapture();
      this.state.page = page;
      this.changed();
    }
  }

  private async begin(action: Action, captured?: Destination, showOverlay = true, manuscriptID?: string): Promise<Task | undefined> {
    if (this.shuttingDown || busy(this.state.stage) || this.state.checking || this.state.captureAction) return;
    const needsAudio = action !== 'selectionTranslation' && showOverlay;
    const missingText = (action !== 'dictation' || !needsAudio) && this.state.runtime.capabilities.text === 'unavailable';
    const missingASR = needsAudio && this.state.runtime.capabilities.asr === 'unavailable';
    if (missingText || missingASR) {
      this.state.page = 'settings';
      this.notice(missingText
        ? '请先启动 AcpmRuntime 并准备文字模型，或在设置中启用在线文字处理 API。'
        : '请先启动 AcpmRuntime 并准备语音识别模型，或在设置中启用在线语音识别。');
      this.emit('reveal');
      return;
    }
    this.learner.disarm();
    this.learner.clear();
    void this.native.call('correction.stop').catch(() => {});
    clearTimeout(this.dismiss);
    const task: Task = {
      id: randomUUID(),
      action,
      abort: new AbortController(),
      settings: structuredClone(this.state.settings),
      destination: {},
      lexicon: structuredClone(this.state.library.lexicon),
      started: Date.now(),
      manuscriptID: manuscriptID ?? randomUUID(),
      original: '',
      asrResults: [],
    };
    this.task = task;
    this.state.action = action;
    this.state.stage = 'preparing';
    this.state.notice = '';
    this.state.liveTranscript = '';
    this.state.liveProvisional = '';
    this.state.level = 0;
    this.state.seconds = 0;
    this.state.overlayVisible = showOverlay && action !== 'selectionTranslation';
    this.changed();
    try {
      await this.cancelling;
      if (!this.valid(task)) return;
      task.destination = captured ?? await this.native.call('capture', { readContext: task.settings.readContext });
      if (!this.valid(task)) return;
      this.state.destinationName = task.destination.name || '言墨文稿';
      await this.native.call('active', { value: true });
      if (!this.valid(task)) return;
      return task;
    } catch (error) {
      if (this.valid(task)) await this.fail(task, (error as Error).message);
    }
  }

  private valid(task: Task) {
    return this.task?.id === task.id;
  }

  async perform(action: Action, destination?: Destination) {
    if (action === 'selectionTranslation') return this.translateSelection(destination);
    // The dictation key ends any recording; another action's key only ends its own.
    if (this.state.stage === 'recording') {
      if (action === 'dictation' || this.state.action === action) return this.finishRecording();
      return;
    }
    const task = await this.begin(action, destination);
    if (!task) return;
    task.writeToFocus = true;
    this.state.selectedID = null;
    this.state.draft = '';
    this.state.original = '';
    this.state.liveTranscript = '';
    this.state.liveProvisional = '';
    this.state.asrResults = [];
    this.userEdited = false;

    const session = new DictationSession(task.id, task.action, task.settings, task.abort, this.native, this.inference, {
      isValid: () => this.valid(task),
      isRecording: () => this.state.stage === 'recording',
      payload: operation => this.payload(task, operation),
      onTranscriptUpdated: (original, asrResults, liveTranscript) => {
        task.original = original;
        task.asrResults = asrResults;
        this.state.original = original;
        this.state.liveTranscript = liveTranscript;
        this.changed();
      },
      onPreviewUpdated: (liveTranscript, liveProvisional) => {
        this.state.liveTranscript = liveTranscript;
        this.state.liveProvisional = liveProvisional;
        this.changed();
      },
      onDurationUpdated: seconds => {
        this.state.seconds = seconds;
      },
    });
    task.session = session;

    try {
      await session.start(this.state.runtime.capabilities.asr === 'acpm');
      if (!this.valid(task)) return;
      task.started = Date.now();
      this.state.stage = 'recording';
      this.changed();
      const prewarmAcpm = this.state.runtime.capabilities.asr === 'acpm'
        || (this.state.runtime.capabilities.text === 'acpm' && (action !== 'dictation' || task.settings.polishEnabled));
      const prewarmPromise = prewarmAcpm
        ? this.inference.prewarm(task.settings, this.secrets(), action, {
            skipAsr: session.canStreamFinish,
            includeSecondaryAsr: this.state.acpm.secondaryAsrReady,
          }).catch(() => {})
        : undefined;
      if (task.settings.readContext && !task.destination.before && !task.destination.after && !task.destination.secure) {
        void this.native.call('capture', { readContext: true })
          .then(refreshed => {
            if (!this.valid(task) || this.state.stage !== 'recording') return;
            if (refreshed.before && !task.destination.before) task.destination.before = String(refreshed.before);
            if (refreshed.after && !task.destination.after) task.destination.after = String(refreshed.after);
            if (refreshed.category && (!task.destination.category || task.destination.category === 'general')) {
              task.destination.category = String(refreshed.category);
            }
          })
          .catch(() => {})
          .finally(() => {
            this.triggerPolishPrefill(task, prewarmPromise);
          });
      } else {
        this.triggerPolishPrefill(task, prewarmPromise);
      }
      this.clock = setInterval(() => {
        if (!this.valid(task)) return;
        this.state.seconds = (Date.now() - task.started) / 1000;
        this.emit('meter', { level: this.state.level, seconds: this.state.seconds });
        if (this.state.seconds >= 300) void this.finishRecording();
      }, 200);
    } catch (error) {
      if (this.valid(task)) await this.fail(task, (error as Error).message);
    }
  }

  private triggerPolishPrefill(task: Task, afterPrewarm?: Promise<void>) {
    if (!this.valid(task) || this.state.stage !== 'recording' || task.prefillAbort) return;
    if (task.action !== 'dictation' || !task.settings.polishEnabled) return;
    if (this.state.runtime.capabilities.text !== 'acpm' || !this.inference.prefillPolish) return;
    const abort = new AbortController();
    task.prefillAbort = abort;
    const run = () => {
      if (abort.signal.aborted || !this.valid(task) || this.state.stage !== 'recording') return;
      void this.inference.prefillPolish?.(this.payload(task, 'dictation'), abort.signal).catch(() => {});
    };
    if (afterPrewarm) void afterPrewarm.finally(run);
    else run();
  }

  async finishRecording() {
    const task = this.task;
    const session = task?.session;
    if (!task || !session || this.state.stage !== 'recording') return;
    task.prefillAbort?.abort();
    const canStreamFinish = session.beginFinishing();
    this.state.liveProvisional = '';
    task.recordingEndedAtMs = Date.now();
    const seconds = (task.recordingEndedAtMs - task.started) / 1000;
    clearInterval(this.clock);
    this.state.seconds = seconds;
    const likelySecondaryReview = canStreamFinish
      && this.state.acpm.secondaryAsrReady
      && !task.settings.online.asr.enabled
      && task.settings.acpm.asrModel !== SECONDARY_ASR_MODEL
      && (task.action === 'voiceTranslation'
        || (task.settings.polishEnabled && this.state.runtime.capabilities.text !== 'unavailable'));
    this.state.stage = canStreamFinish
      ? (likelySecondaryReview
          ? 'reviewing'
          : (task.action === 'voiceTranslation' ? 'translating' : 'polishing'))
      : 'transcribing';
    this.state.liveTranscript = session.liveTranscript;
    this.state.level = 0;
    this.changed();

    let screenshot: Promise<Buffer | undefined> | undefined;
    try {
      await session.finalizeRecording(canStreamFinish, seconds, () => {
        if (seconds >= 0.35 && task.settings.keepHistory && task.settings.saveRecordingScreenshot) {
          screenshot = this.captureRecordingScreenshot?.().catch(() => undefined);
        }
      });
      if (!this.valid(task)) return;
      task.audio = session.audio;
      task.original = session.original;
      task.asrResults = session.asrResults;
      task.pretranscribed = session.pretranscribed;
      await this.process(task, screenshot);
    } catch (error) {
      if (this.valid(task)) {
        task.original = session.original || task.original;
        task.asrResults = session.asrResults.length ? session.asrResults : task.asrResults;
        if (task.original && screenshot) task.screenshotImage = await screenshot;
        await this.fail(task, (error as Error).message);
      }
    } finally {
      await this.deleteAudio(task);
    }
  }

  async importAudio(path: string) {
    const task = await this.begin('dictation', {});
    if (!task) return;
    this.state.selectedID = null;
    this.state.draft = '';
    this.state.original = '';
    this.state.asrResults = [];
    this.userEdited = false;
    try {
      const audio = await this.native.call('audio.import', { path });
      task.audio = audio.path;
      if (!this.valid(task)) return;
      this.state.seconds = audio.seconds;
      await this.process(task);
    } catch (error) {
      if (this.valid(task)) await this.fail(task, (error as Error).message);
    } finally {
      await this.deleteAudio(task);
    }
  }

  private payload(task: Task, operation: InferenceTaskPayload['operation'], text = '', language?: Language): InferenceTaskPayload {
    const voice = operation === 'dictation' || operation === 'voiceTranslation';
    const scope = scopedTerms(task.lexicon, task.destination.category);
    const includeLexiconInPrompt = operation === 'selectionTranslation'
      || operation === 'voiceTranslation'
      || (operation === 'dictation' && resolveEffectiveStyle(task.settings.style, task.destination.category) === '保留原话');
    const promptLexicon = includeLexiconInPrompt
      ? selectASRHotwords(scope).map(term => ({ term }))
      : [];
    const pretranscribed = task.session?.pretranscribed ?? task.pretranscribed;
    const original = task.session?.original || task.original;
    const asrResults = task.session?.asrResults.length ? task.session.asrResults : task.asrResults;
    return {
      task_id: task.id,
      operation,
      text: pretranscribed ? original : text,
      target_language: language ?? task.settings.voiceTarget,
      asr_results: (operation === 'polish' || pretranscribed) ? asrResults : [],
      ...(pretranscribed ? { pretranscribed: true } : {}),
      polish: task.settings.polishEnabled,
      style: task.settings.style,
      archive_audio: task.settings.keepHistory && voice,
      ...(voice ? { asr_hotwords: selectASRHotwords(scope) } : {}),
      ...((operation === 'dictation' || operation === 'polish') && task.lexicon.length > 0
        ? {
          polish_lexicon: task.lexicon.map(entry => ({
            term: entry.term,
            aliases: entry.aliases,
            group: entry.group,
            matchCount: entry.matchCount,
            lastMatchedAt: entry.lastMatchedAt,
            createdAt: entry.createdAt,
          })),
        }
        : {}),
      acpm: task.settings.acpm,
      acpmToken: this.acpmToken,
      acpmSecondaryAsrReady: this.state.acpm.secondaryAsrReady,
      acpmTextReady: this.state.runtime.capabilities.text === 'acpm',
      acpmVadReady: this.state.acpm.vadReady,
      online: Object.fromEntries((Object.keys(task.settings.online) as Capability[])
        .filter(capability => task.settings.online[capability].enabled && (capability !== 'text' || operation !== 'dictation' || task.settings.polishEnabled))
        .map(capability => [capability, { base_url: task.settings.online[capability].baseURL, model: task.settings.online[capability].model.trim(), api_key: this.keys[capability] || '' }])),
      context: {
        application: task.destination.name || '言墨',
        category: task.destination.category || 'general',
        lexicon: promptLexicon,
        before: task.settings.readContext ? (task.destination.before || '').slice(-300) : '',
        after: task.settings.readContext ? (task.destination.after || '').slice(0, 300) : '',
        ...(task.userText ? { user_text: task.userText } : {}),
      },
    };
  }

  private async collect(task: Task, operation: InferenceTaskPayload['operation'], text = '', language?: Language) {
    let result: TaskEvent | undefined;
    const running = this.inference.run(this.payload(task, operation, text, language), task.audio, event => {
      if (!this.valid(task)) return;
      if (event.event === 'stage' && ['transcribing', 'reviewing', 'polishing', 'translating'].includes(event.stage || '')) {
        this.state.stage = event.stage!;
        this.changed();
      }
      if (event.event === 'transcript') {
        task.original = event.text || '';
        task.asrResults = structuredClone(event.asr_results || []);
        this.state.original = task.original;
        this.state.asrResults = task.asrResults;
        this.changed();
      }
      if (event.event === 'audio') {
        if (event.audio_data) task.audioData = Buffer.from(event.audio_data, 'base64');
        if (event.audio_warning) {
          task.audioWarning = event.audio_warning;
          this.notice(event.audio_warning);
        }
      }
      if (['result', 'error', 'cancelled'].includes(event.event)) result = event;
    }, task.abort.signal);
    if (Buffer.isBuffer(task.audio)) task.audio = undefined;
    await running;
    if (!this.valid(task)) return;
    if (!result || result.event !== 'result' || !result.text) throw new Error(result?.message || '处理未完成，已保留原文。');
    return result;
  }

  private saveTask(
    task: Task,
    text: string,
    processed: boolean,
    matches?: Set<string>,
    overrides?: { application?: string; appKey?: string; appCategory?: string; deliveryNote?: string },
  ) {
    this.state.draft = text;
    this.state.original = task.original;
    this.state.asrResults = task.asrResults;
    this.state.selectedID = task.manuscriptID;
    this.userEdited = !!task.userText;
    if (task.settings.keepHistory) {
      const existing = this.store.library.manuscripts.find(value => value.id === task.manuscriptID);
      const overrideKey = normalizeAppKey(overrides?.appKey);
      const startKey = normalizeAppKey(task.destination.appKey);
      const appKey = overrideKey ?? startKey ?? existing?.appKey;
      const switchedTarget = Boolean(
        (overrideKey && startKey && overrideKey.toLowerCase() !== startKey.toLowerCase())
        || (overrides?.application && task.destination.name && overrides.application !== task.destination.name),
      );
      const appCategory = overrides?.appCategory
        || inferAppCategoryFromKey(appKey)
        || (switchedTarget ? 'general' : task.destination.category)
        || existing?.appCategory;
      const item: Manuscript = {
        ...existing,
        id: task.manuscriptID,
        date: cocoaNow(),
        original: task.original,
        text,
        seconds: this.state.seconds,
        application: overrides?.application || task.destination.name || '言墨文稿',
        ...(appKey ? { appKey } : {}),
        ...(appCategory ? { appCategory } : {}),
        polished: processed,
        asrResults: structuredClone(task.asrResults),
        userEdited: this.userEdited,
        ...(overrides?.deliveryNote !== undefined ? { deliveryNote: overrides.deliveryNote } : {}),
        ...(task.audioWarning ? { audioWarning: task.audioWarning } : {}),
        ...(task.recordingEndedAtMs ? { recordingEndedAtMs: task.recordingEndedAtMs } : {}),
      };
      const audioData = task.audioData?.length ? task.audioData : undefined;
      const screenshotImage = task.screenshotImage?.length ? task.screenshotImage : undefined;
      try {
        this.store.upsertManuscript(item, audioData || screenshotImage ? { id: task.manuscriptID, audioData, screenshotImage } : undefined, { bumpMatches: matches });
        this.state.library = this.store.library;
        this.remoteRevision = this.store.remoteRevision;
      } catch {
        this.state.selectedID = null;
        this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
        return false;
      }
    } else if (matches?.size) {
      try {
        this.store.bumpTermMatches(matches);
        this.state.library = this.store.library;
        this.remoteRevision = this.store.remoteRevision;
      } catch {
        this.state.notice = '本次词库命中记录未保存。';
      }
    }
    return true;
  }

  private recordAppInput(event: AppInputEvent) {
    if (!event.eventId || !event.appKey || !Number.isSafeInteger(event.occurredAtMs)
        || !Number.isSafeInteger(event.characters) || event.characters <= 0) return;
    try { this.store.recordAppInput(event); }
    catch { this.notice('本次应用发送字数未能保存。'); }
  }

  private async process(task: Task, screenshot?: Promise<Buffer | undefined>) {
    const result = await this.collect(task, task.action === 'voiceTranslation' ? 'voiceTranslation' : 'dictation');
    if (!result || !this.valid(task)) return;
    // Only successful live dictation counts. Rank against every in-scope term,
    // including those that did not fit in this recording's ASR prompt.
    const scope = scopedTerms(task.lexicon, task.destination.category);
    const matches = task.writeToFocus && task.action === 'dictation'
      ? matchedTermIDs([...scope.application, ...scope.global], result.text!)
      : undefined;
    const settleScreenshot = async () => {
      if (!screenshot) return true;
      task.screenshotImage = await screenshot;
      if (!this.valid(task)) return false;
      if (!task.screenshotImage?.length) this.state.notice = '本次未能保存截屏，文字处理继续。';
      return true;
    };
    if (task.writeToFocus) {
      if (task.session?.committedStreamText && !task.settings.polishEnabled && task.action === 'dictation') {
        if (!(await settleScreenshot())) return;
        const characters = characterCount(result.text!);
        const appName = task.session.streamDestinationName || task.destination.name || '当前应用';
        this.recordAppInput({
          eventId: task.id,
          occurredAtMs: Date.now(),
          appKey: task.session.streamAppKey || 'name:' + appName,
          appName,
          characters,
          confirmed: false,
        });
        this.state.destinationName = appName;
        this.saveTask(task, result.text!, result.processed === true, matches, {
          application: appName,
          appKey: task.session.streamAppKey || task.destination.appKey,
          deliveryNote: '已向当前输入位置发送一次粘贴。',
        });
        this.state.stage = 'idle';
        if (appName === '言墨') {
          this.state.page = 'manuscripts';
          this.emit('reveal');
        }
      } else {
        this.state.stage = 'inserting';
        this.changed();
        try {
          const observationId = task.action === 'dictation' && this.state.runtime.capabilities.text !== 'unavailable' ? task.id : undefined;
          if (observationId) this.learner.arm(observationId, termGroup(task.destination.category));
          else this.learner.disarm();
          const transcript = task.original !== result.text && task.original.length <= 2000 ? task.original : undefined;
          const characters = characterCount(result.text!);
          const response = await this.native.call('insert', {
            text: result.text!,
            inputEventId: task.id,
            characterCount: characters,
            ...(observationId ? { observationId, transcript } : {}),
          });
          if (!response.dispatchReported) {
            const appName = response.name || '当前应用';
            this.recordAppInput({
              eventId: task.id,
              occurredAtMs: Date.now(),
              appKey: response.appKey || 'name:' + appName,
              appName,
              characters,
              confirmed: false,
            });
          }
          if (!this.valid(task)) return;
          if (!(await settleScreenshot())) return;
          if (response.name) this.state.destinationName = response.name;
          this.saveTask(task, result.text!, result.processed === true, matches, {
            application: response.name || task.destination.name || '言墨文稿',
            appKey: response.appKey || task.destination.appKey,
            deliveryNote: response.message || '已向当前输入位置发送一次粘贴。',
          });
          this.state.stage = 'idle';
          if (response.name === '言墨') {
            this.state.page = 'manuscripts';
            this.emit('reveal');
          }
        } catch (error) {
          if (!this.valid(task)) return;
          if (!(await settleScreenshot())) return;
          this.saveTask(task, result.text!, result.processed === true, matches, {
            deliveryNote: '未写入：' + (error as Error).message,
          });
          await this.fail(task, (error as Error).message);
          return;
        }
      }
    } else {
      if (!(await settleScreenshot())) return;
      this.saveTask(task, result.text!, result.processed === true, matches);
      this.state.stage = 'idle';
      this.state.page = 'manuscripts';
      this.emit('reveal');
    }
    await this.finishTask(task);
    this.changed();
  }

  async translateSelection(destination?: Destination) {
    const task = await this.begin('selectionTranslation', destination);
    if (!task) return;
    this.state.translation = { source: '', result: '', language: task.settings.selectionTarget, loading: true, error: '' };
    this.changed();
    try {
      let text: string;
      if (task.destination.id) ({ text } = await this.native.call('selection', { destinationId: task.destination.id }));
      else {
        // Native capture skips 言墨's own windows, so a selection there (e.g. the guide's practice field) is read from the page.
        text = (await this.ownSelection?.())?.trim() || '';
        if (!text) throw new Error('请先选中文字，再按划词翻译快捷键。');
        if ([...text].length > 4000) throw new Error('单次支持 4000 字以内的翻译，请缩小选区。');
      }
      if (!this.valid(task)) return;
      this.state.translation.source = text;
      this.emit('translationShow');
      this.changed();
      await this.translate(task, text, task.settings.selectionTarget);
    } catch (error) {
      if (this.valid(task)) {
        this.state.translation.error = (error as Error).message;
        this.state.translation.loading = false;
        this.state.stage = 'idle';
        await this.finishTask(task);
        this.emit('translationShow');
        this.changed();
      }
    }
  }

  private async translate(task: Task, text: string, language: Language) {
    try {
      const result = await this.collect(task, 'selectionTranslation', text, language);
      if (result && this.valid(task)) this.state.translation.result = result.text!;
    } catch (error) {
      if (this.valid(task)) this.state.translation.error = (error as Error).message;
    }
    if (this.valid(task)) {
      this.state.translation.loading = false;
      this.state.stage = 'idle';
      await this.finishTask(task);
      this.changed();
    }
  }

  async retryTranslation(language: Language) {
    if (!Object.hasOwn(LANGUAGES, language) || !this.state.translation.source) return;
    const task = await this.begin('selectionTranslation', {});
    if (!task) return;
    this.state.translation.language = language;
    this.state.translation.loading = true;
    this.state.translation.error = '';
    this.state.translation.result = '';
    this.changed();
    await this.translate(task, this.state.translation.source, language);
  }

  async closeTranslation() {
    if (this.task?.action === 'selectionTranslation') await this.cancel();
    this.state.translation = { source: '', result: '', language: this.state.settings.selectionTarget, loading: false, error: '' };
    this.changed();
  }

  async polishDraft() {
    if (!this.state.draft) return;
    const text = this.state.draft;
    const selected = this.state.selectedID;
    if (selected) this.learner.cancelManuscriptEdit(selected);
    const task = await this.begin('dictation', {}, false, selected ?? undefined);
    if (!task) return;
    task.manual = true;
    task.asrResults = structuredClone(this.state.asrResults);
    task.original = this.state.original;
    if (selected) task.manuscriptID = selected;
    if (this.userEdited) task.userText = text;
    try {
      const result = await this.collect(task, 'polish', text);
      if (!result || !this.valid(task)) return;
      this.state.draft = result.text!;
      this.state.selectedID = selected;
      let saved = true;
      if (selected && this.store.library.manuscripts.some(value => value.id === selected)) {
        if (this.checkRemoteSyncConflict()) {
          saved = false;
        } else {
          try {
            this.store.updateManuscriptText(selected, result.text!, { polished: true });
            this.state.library = this.store.library;
            this.remoteRevision = this.store.remoteRevision;
          } catch {
            saved = false;
            this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
          }
        }
      }
      this.state.stage = 'idle';
      if (saved) this.state.notice = '文字已整理完成，请核对正文。';
      await this.finishTask(task);
      this.changed();
    } catch (error) {
      if (this.valid(task)) {
        this.state.stage = 'idle';
        await this.finishTask(task);
        this.notice((error as Error).message);
      }
    }
  }

  private async fail(task: Task, message: string) {
    if (!this.valid(task)) return;
    const saved = !task.original || this.saveTask(task, task.original, false);
    const notice = saved ? message : message + ' ' + this.state.notice;
    this.state.stage = 'failure';
    this.state.notice = notice;
    this.state.liveTranscript = '';
    this.state.liveProvisional = '';
    this.state.level = 0;
    await this.finishTask(task);
    this.scheduleDismiss(3500);
    this.changed();
  }

  private scheduleDismiss(ms: number) {
    clearTimeout(this.dismiss);
    this.dismiss = setTimeout(() => {
      if (!this.task && ['success', 'failure'].includes(this.state.stage)) {
        this.state.stage = 'idle';
        this.changed();
      }
    }, ms);
  }

  private async finishTask(task: Task) {
    if (!this.valid(task)) return;
    clearInterval(this.clock);
    this.task = undefined;
    this.state.liveTranscript = '';
    this.state.liveProvisional = '';
    await this.native.call('active', { value: false }).catch(() => {});
  }

  private async deleteAudio(task: Task) {
    const path = typeof task.audio === 'string' ? task.audio : undefined;
    task.audio = undefined;
    if (task.session) task.session.audio = undefined;
    if (path) await this.native.call('audio.delete', { path }).catch(() => {});
    else if (task.session) await this.native.call('audio.release', { taskId: task.id }).catch(() => {});
  }

  async cancel() {
    clearTimeout(this.dismiss);
    const task = this.task;
    if (!task) {
      this.state.stage = 'idle';
      this.state.liveTranscript = '';
      this.state.liveProvisional = '';
      this.state.overlayVisible = false;
      this.changed();
      return;
    }
    task.session?.cancel();
    task.prefillAbort?.abort();
    if (task.session?.original && !task.original) task.original = task.session.original;
    if (task.session?.asrResults.length && !task.asrResults.length) task.asrResults = task.session.asrResults;
    this.task = undefined;
    task.abort.abort();
    clearInterval(this.clock);
    this.state.level = 0;
    this.state.stage = 'idle';
    this.state.liveTranscript = '';
    this.state.liveProvisional = '';
    this.state.overlayVisible = false;
    if (task.action === 'selectionTranslation') {
      this.state.translation.loading = false;
      this.state.translation.error = '已取消翻译。';
    } else if (task.manual) {
      this.state.notice = '已停止整理，当前文稿已保留。';
    } else if (task.original) {
      const saved = this.saveTask(task, task.original, false);
      this.state.notice = saved ? '已停止整理，识别原文已保留。' : '已停止整理。' + this.state.notice;
    } else {
      this.state.notice = '已取消，本次录音已丢弃。';
    }
    this.cancelling = Promise.all([
      this.native.call('record.cancel').catch(() => {}),
      this.native.call('active', { value: false }).catch(() => {}),
      this.inference.cancel(task.id),
    ]);
    this.changed();
    await this.cancelling;
  }

  select(id: string) {
    if (busy(this.state.stage)) return;
    const item = this.state.library.manuscripts.find(value => value.id === id);
    if (item) {
      this.state.selectedID = id;
      this.state.draft = item.text;
      this.state.original = item.original;
      this.state.asrResults = structuredClone(item.asrResults || []);
      this.userEdited = item.userEdited === true;
      this.state.page = 'manuscripts';
      this.changed();
    }
  }

  reloadLibraryFromStore() {
    this.state.library = this.store.library;
    this.remoteRevision = this.store.remoteRevision;
    if (this.state.selectedID) {
      const selected = this.state.library.manuscripts.find(value => value.id === this.state.selectedID);
      if (selected) {
        this.state.draft = selected.text;
        this.state.original = selected.original;
        this.state.asrResults = structuredClone(selected.asrResults || []);
        this.userEdited = selected.userEdited === true;
      } else {
        this.state.selectedID = null;
        this.state.draft = '';
        this.state.original = '';
        this.state.asrResults = [];
        this.userEdited = false;
      }
    }
    this.changed();
  }

  updateDraft(id: string | null, text: string) {
    if (typeof text !== 'string') return;
    const isCurrentSelection = id === this.state.selectedID;
    if (!isCurrentSelection || busy(this.state.stage)) {
      if (!id || id === this.task?.manuscriptID) return;
      if (this.checkRemoteSyncConflict()) return;
      const existing = this.store.library.manuscripts.find(item => item.id === id);
      if (!existing) return;
      if (isCurrentSelection) {
        if (text !== this.state.draft) this.userEdited = true;
        this.state.draft = text;
      }
      try {
        this.store.updateManuscriptText(id, text, { userEdited: true });
        this.state.library = this.store.library;
        this.remoteRevision = this.store.remoteRevision;
        if (text !== existing.text) {
          this.learner.scheduleManuscriptEdit({
            manuscriptId: id,
            baseText: existing.text,
            editedText: text,
            transcript: existing.original !== existing.text ? existing.original : undefined,
            group: 'global',
          });
        }
      } catch {
        this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
      }
      this.changed();
      return;
    }
    if (this.checkRemoteSyncConflict()) return;
    if (text !== this.state.draft) this.userEdited = true;
    this.state.draft = text;
    if (id) {
      const existing = this.store.library.manuscripts.find(item => item.id === id);
      try {
        this.store.updateManuscriptText(id, text, { userEdited: this.userEdited });
        this.state.library = this.store.library;
        this.remoteRevision = this.store.remoteRevision;
        if (existing && text !== existing.text) {
          this.learner.scheduleManuscriptEdit({
            manuscriptId: id,
            baseText: existing.text,
            editedText: text,
            transcript: existing.original !== existing.text ? existing.original : undefined,
            group: 'global',
          });
        }
      } catch {
        this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
      }
    }
    this.changed();
  }

  deleteManuscript(id: string) {
    if (busy(this.state.stage)) return;
    if (this.checkRemoteSyncConflict()) return;
    this.learner.cancelManuscriptEdit(id);
    try {
      this.store.deleteManuscript(id);
      this.state.library = this.store.library;
      this.remoteRevision = this.store.remoteRevision;
      if (this.state.selectedID === id) {
        this.state.selectedID = null;
        this.state.draft = '';
        this.state.original = '';
        this.state.asrResults = [];
        this.userEdited = false;
      }
    } catch {
      this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
    }
    this.changed();
  }

  saveTerm(value: { id?: string; term: string; group?: TermGroup; hint?: string; aliases?: string[] }) {
    if (busy(this.state.stage)) return;
    if (this.checkRemoteSyncConflict()) throw new Error('文稿或词库已在后台同步更新，请重试刚才的操作。');
    const term = value.term.trim();
    if (!term) throw new Error('请填写词语。');
    if (value.group !== undefined && !isTermGroup(value.group)) throw new Error('词条范围无效。');
    const previous = this.store.library.lexicon;
    const existing = previous.find(item => item.id === value.id);
    const group = value.group ?? existing?.group ?? 'global';
    const key = termKey(term);
    const others = previous.filter(item => item.id !== value.id && termGroup(item.group) === group);
    if (others.some(item => termKey(item.term) === key)) throw new Error('这个范围已有同名词条。');
    const stats = existing && termKey(existing.term) === key && termGroup(existing.group) === group
      ? existing : { createdAt: Date.now() };
    const entry: Term = {
      ...stats,
      id: existing?.id ?? randomUUID(),
      term,
      hint: existing?.hint ?? '',
      aliases: existing?.aliases ?? [],
      group,
    };
    try {
      this.store.upsertTerm(entry);
      this.state.library = this.store.library;
      this.remoteRevision = this.store.remoteRevision;
    } catch {
      this.changed();
      throw new Error('词条未保存，请重试。');
    }
    this.changed();
  }

  removeTerm(id: string) {
    if (busy(this.state.stage)) return;
    if (this.checkRemoteSyncConflict()) return;
    try {
      this.store.deleteTerms([id]);
      this.state.library = this.store.library;
      this.remoteRevision = this.store.remoteRevision;
    } catch {
      this.state.notice = '文稿或设置未保存，请检查存储空间后重试；当前正文仍可复制。';
    }
    this.changed();
  }

  undoLearnedTerms() {
    this.learner.undo();
  }

  async shutdown() {
    this.shuttingDown = true;
    this.learner.disarm();
    this.learner.cancelManuscriptEdit();
    this.learner.clear();
    clearTimeout(this.dismiss);
    clearInterval(this.clock);
    await this.cancel();
    this.native.stop();
    this.store.close();
  }
}
