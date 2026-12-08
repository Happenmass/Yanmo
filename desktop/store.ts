import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { termGroup, termKey } from './hotwords';
import {
  AcpmSettings,
  cocoaNow,
  DailyUsage,
  isTermGroup,
  Library,
  LLMPurpose,
  Manuscript,
  ManuscriptAttachments,
  manuscriptDate,
  McpSettings,
  Settings,
  Term,
  TermGroup,
  validateSettings,
} from './shared';
import {
  SYNC_SCHEMA_SQL,
  SyncMetadataStore,
  type StoreSyncConfig,
  type SyncEntryRow,
  type SyncHubCursorRow,
  type SyncPrunedRow,
} from './store-sync';
import {
  STATISTICS_SQL,
  STATISTICS_START,
  UsageAnalyticsStore,
  type AppInputEvent,
} from './store-usage';
import { computeLexiconRecordKey, type SyncCollection } from './sync-crypto';
import { HlcClock } from './sync-hlc';

const SCHEMA_VERSION = 6;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS manuscripts (
  id TEXT PRIMARY KEY,
  date REAL NOT NULL,
  occurred_at TEXT NOT NULL,
  audio_opus BLOB,
  seconds REAL NOT NULL,
  application TEXT NOT NULL,
  app_key TEXT,
  app_category TEXT,
  original TEXT NOT NULL,
  asr_results TEXT NOT NULL,
  text TEXT NOT NULL,
  polished INTEGER NOT NULL,
  user_edited INTEGER NOT NULL DEFAULT 0,
  delivery_note TEXT,
  audio_warning TEXT
);
CREATE TABLE IF NOT EXISTS lexicon (
  id TEXT PRIMARY KEY,
  term TEXT NOT NULL,
  hint TEXT NOT NULL,
  aliases TEXT NOT NULL,
  position INTEGER NOT NULL,
  app_group TEXT,
  match_count INTEGER NOT NULL DEFAULT 0,
  last_matched_at INTEGER,
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export type { AppInputEvent, StoreSyncConfig, SyncEntryRow, SyncHubCursorRow, SyncPrunedRow };

export interface ManuscriptMedia {
  id: string;
  audioData?: Uint8Array;
  screenshotImage?: Uint8Array;
}

export interface RemoteSyncTxContext {
  db: DatabaseSync;
  hlc: HlcClock;
  nowMs: number;
  getSyncEntry(collection: SyncCollection, recordKey: string): SyncEntryRow | undefined;
  upsertSyncEntry(entry: SyncEntryRow): void;
  getPrunedManuscript(manuscriptId: string): SyncPrunedRow | undefined;
  clearPrunedManuscript(manuscriptId: string): void;
  upsertRemoteManuscript(item: Manuscript, deleted: boolean): void;
  upsertRemoteLexiconTerm(entry: Term, deleted: boolean, matchId?: string): string;
  markHubAcked(hubInstanceId: string, collection: SyncCollection, recordKey: string, versionHlc: string): void;
  setHubCursor(hubInstanceId: string, seq: number, syncedAtMs: number): void;
}

function validateManuscript(item: Manuscript): void {
  if (
    !item
    || typeof item.id !== 'string'
    || !Number.isFinite(item.date)
    || !Number.isFinite(item.seconds)
    || item.seconds < 0
    || typeof item.text !== 'string'
    || typeof item.original !== 'string'
    || typeof item.application !== 'string'
    || (item.appKey !== undefined && typeof item.appKey !== 'string')
    || (item.appCategory !== undefined && typeof item.appCategory !== 'string')
    || typeof item.polished !== 'boolean'
    || (item.hasAudio !== undefined && typeof item.hasAudio !== 'boolean')
    || (item.audioWarning !== undefined && typeof item.audioWarning !== 'string')
  ) {
    throw new Error('文稿库中存在无效内容。');
  }
  if (item.recordingEndedAtMs !== undefined && (!Number.isSafeInteger(item.recordingEndedAtMs) || item.recordingEndedAtMs <= 0)) {
    throw new Error('录音结束时间无效。');
  }
  if (
    item.asrResults !== undefined
    && (
      !Array.isArray(item.asrResults)
      || item.asrResults.some(result =>
        !result
        || typeof result.engine_name !== 'string'
        || typeof result.transcript !== 'string'
        || (result.language != null && typeof result.language !== 'string'))
    )
  ) {
    throw new Error('文稿的识别对照格式无效。');
  }
}

function validateTerm(item: Term): void {
  if (
    !item
    || typeof item.id !== 'string'
    || typeof item.term !== 'string'
    || (item.hint !== undefined && typeof item.hint !== 'string')
    || (item.aliases !== undefined && (!Array.isArray(item.aliases) || item.aliases.some(alias => typeof alias !== 'string')))
    || (item.group !== undefined && !isTermGroup(item.group))
    || [item.matchCount, item.lastMatchedAt, item.createdAt].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))
  ) {
    throw new Error('词库格式无效。');
  }
}

export function parseLibrary(value: unknown): Library {
  const library = value as Library;
  if (!library || !Array.isArray(library.manuscripts) || !Array.isArray(library.lexicon)) throw new Error('文稿库格式无效。');
  const ids = new Set<string>();
  for (const item of library.manuscripts) {
    validateManuscript(item);
    if (ids.has(item.id)) throw new Error('文稿库中存在无效内容。');
    ids.add(item.id);
  }
  ids.clear();
  for (const item of library.lexicon) {
    validateTerm(item);
    if (ids.has(item.id)) throw new Error('词库格式无效。');
    ids.add(item.id);
  }
  return library;
}

export class LibraryStore {
  readonly dbPath: string;
  error = '';
  library: Library = { manuscripts: [], lexicon: [] };
  settings: Settings;
  readonly usage: UsageAnalyticsStore;
  readonly sync: SyncMetadataStore;
  private readonly defaults: Settings;
  private db?: DatabaseSync;
  private savedManuscripts = new Map<string, string>();
  private savedLexicon = new Map<string, string>();
  private savedLexiconContent = new Map<string, string>();
  private savedLexiconEntries = new Map<string, Term>();
  private savedSettings = '';
  private audioIds = new Set<string>();
  private pendingPrunedIds = new Set<string>();
  private _libraryVersion = 0;
  private _remoteRevision = 0;
  onRemoteLibraryChanged?: () => void;
  onLocalPersisted?: () => void;

  get libraryVersion() {
    return this._libraryVersion;
  }

  get remoteRevision() {
    return this._remoteRevision;
  }

  constructor(readonly directory: string, defaults: Settings) {
    this.dbPath = join(directory, 'yanmo.db');
    this.defaults = structuredClone(defaults);
    this.settings = structuredClone(defaults);
    this.usage = new UsageAnalyticsStore(() => (this.error ? undefined : this.db));
    this.sync = new SyncMetadataStore(() => {
      if (this.error) throw new Error(this.error);
      return this.openDatabase();
    });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      const db = this.openDatabase();
      const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
      const populated = Number(db.prepare('SELECT (SELECT count(*) FROM settings) + (SELECT count(*) FROM manuscripts) + (SELECT count(*) FROM lexicon) AS n').get()!.n) > 0;
      // A populated v0 database came from the unreleased SQLite prototype. It is
      // already authoritative: stale JSON must never overwrite committed rows.
      if (version === 0) {
        if (populated) this.readDatabase(defaults, false, false);
        else this.readLegacy(defaults);
        this.writeDatabase(undefined, true);
      } else {
        if (version < SCHEMA_VERSION) {
          db.exec('BEGIN IMMEDIATE');
          try {
            this.migrateSchema(db, version);
            this.readDatabase(defaults);
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        } else this.readDatabase(defaults);
        this.remember();
      }
      // This cleanup is outside the migration transaction. An interrupted rename
      // is harmless: user_version was committed with the data, so JSON is ignored.
      for (const name of ['library.json', 'settings.json']) {
        const path = join(directory, name);
        if (existsSync(path) && !existsSync(path + '.migrated-backup')) {
          try { renameSync(path, path + '.migrated-backup'); }
          catch { /* Original remains a backup; the database stays authoritative. */ }
        }
      }
    } catch {
      this.close();
      this.error = '本机数据读取或迁移失败，原文件已保留，已暂停覆盖保存。请检查言墨数据目录。';
    }
  }

  private migrateSavedSettings(defaults: Settings, raw: Record<string, unknown>): Settings {
    const { llmModel: _oldLlm, asrModel: oldAsr, senseVoiceModel: _oldSv, modelSource: _oldSource, acpm: savedAcpm, mcp: savedMcp, ...rest } = raw;
    const acpm: AcpmSettings = savedAcpm && typeof savedAcpm === 'object' && !Array.isArray(savedAcpm)
      ? { ...defaults.acpm, ...(savedAcpm as Partial<AcpmSettings>) }
      : { ...defaults.acpm };
    if (!savedAcpm && typeof oldAsr === 'string' && oldAsr.toLowerCase().includes('0.6b')) {
      acpm.asrModel = 'qwen3-asr-0.6b';
    }
    const mcpRaw = savedMcp && typeof savedMcp === 'object' && !Array.isArray(savedMcp)
      ? (savedMcp as Partial<McpSettings>)
      : undefined;
    const excludedApps = Array.isArray(mcpRaw?.excludedApps)
      ? [...new Set(
        mcpRaw.excludedApps
          .filter((item): item is string => typeof item === 'string')
          .map(item => item.trim())
          .filter(item => item.length > 0 && item.length <= 200),
      )].slice(0, 200)
      : defaults.mcp.excludedApps;
    const mcp: McpSettings = {
      enabled: typeof mcpRaw?.enabled === 'boolean' ? mcpRaw.enabled : defaults.mcp.enabled,
      allowScreenshots: typeof mcpRaw?.allowScreenshots === 'boolean' ? mcpRaw.allowScreenshots : defaults.mcp.allowScreenshots,
      excludedApps,
    };
    return { ...defaults, ...rest, acpm, mcp } as Settings;
  }

  private readLegacy(defaults: Settings) {
    const settingsPath = join(this.directory, 'settings.json');
    const libraryPath = join(this.directory, 'library.json');
    if (existsSync(settingsPath)) {
      this.settings = this.migrateSavedSettings(defaults, JSON.parse(readFileSync(settingsPath, 'utf8')));
    } else {
      this.settings = { ...defaults, onboarded: false };
    }
    if (existsSync(libraryPath)) {
      this.library = parseLibrary(JSON.parse(readFileSync(libraryPath, 'utf8')));
    }
    validateSettings(this.settings);
  }

  private readDatabase(defaults: Settings, hasRecordingContext = true, hasAppMetadata = true) {
    const db = this.openDatabase();
    const saved: Record<string, unknown> = {};
    for (const row of db.prepare('SELECT key, value FROM settings WHERE key != ?').all(STATISTICS_START)) saved[String(row.key)] = JSON.parse(String(row.value));
    this.settings = this.migrateSavedSettings(defaults, saved);
    validateSettings(this.settings);
    const endedAt = hasRecordingContext ? 'recording_ended_at_ms' : 'NULL AS recording_ended_at_ms';
    const appMeta = hasAppMetadata ? 'app_key, app_category' : 'NULL AS app_key, NULL AS app_category';
    const rows = db.prepare(`SELECT id, date, length(audio_opus) > 0 AS has_audio, seconds, application, ${appMeta}, original, asr_results, text, polished, user_edited, delivery_note, audio_warning, ${endedAt} FROM manuscripts ORDER BY date DESC`).all();
    this.library = parseLibrary({
      manuscripts: rows.map(row => ({
        id: row.id, date: row.date, original: row.original, text: row.text,
        seconds: row.seconds, application: row.application, polished: row.polished === 1,
        asrResults: JSON.parse(String(row.asr_results)),
        ...(row.app_key ? { appKey: String(row.app_key) } : {}),
        ...(row.app_category ? { appCategory: String(row.app_category) } : {}),
        ...(row.user_edited === 1 ? { userEdited: true } : {}),
        ...(row.delivery_note ? { deliveryNote: row.delivery_note } : {}),
        ...(row.audio_warning ? { audioWarning: row.audio_warning } : {}),
        ...(row.has_audio ? { hasAudio: true } : {}),
        ...(row.recording_ended_at_ms !== null ? { recordingEndedAtMs: row.recording_ended_at_ms } : {}),
      })),
      lexicon: db.prepare('SELECT * FROM lexicon ORDER BY position').all().map(row => ({
        id: row.id, term: row.term, hint: row.hint, aliases: JSON.parse(String(row.aliases)),
        ...(row.app_group !== null ? { group: row.app_group as TermGroup } : {}),
        ...(row.match_count ? { matchCount: row.match_count } : {}),
        ...(row.last_matched_at !== null ? { lastMatchedAt: row.last_matched_at } : {}),
        ...(row.created_at !== null ? { createdAt: row.created_at } : {}),
      })),
    });
    this.audioIds = new Set(this.library.manuscripts.filter(item => item.hasAudio).map(item => item.id));
  }

  private openDatabase(): DatabaseSync {
    if (this.db) return this.db;
    const db = this.db = new DatabaseSync(this.dbPath);
    db.exec('PRAGMA busy_timeout = 1000;');
    if (Number(db.prepare('PRAGMA user_version').get()!.user_version) > SCHEMA_VERSION) throw new Error('数据库版本高于当前应用。');
    chmodSync(this.dbPath, 0o600);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec(SCHEMA_SQL);
    const cols = db.prepare('PRAGMA table_info(manuscripts)').all();
    if (!cols.some(col => col.name === 'occurred_at')) db.exec("ALTER TABLE manuscripts ADD COLUMN occurred_at TEXT NOT NULL DEFAULT ''");
    if (!cols.some(col => col.name === 'audio_warning')) db.exec('ALTER TABLE manuscripts ADD COLUMN audio_warning TEXT');
    const lexiconColumns = new Set(db.prepare('PRAGMA table_info(lexicon)').all().map(col => col.name));
    const upgrades = [
      ['app_group', 'TEXT'], ['match_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_matched_at', 'INTEGER'], ['created_at', 'INTEGER'],
    ].filter(([name]) => !lexiconColumns.has(name));
    if (upgrades.length) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [name, type] of upgrades) db.exec(`ALTER TABLE lexicon ADD COLUMN ${name} ${type}`);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    return db;
  }

  private serialized(item: Manuscript) {
    const { hasAudio: _derived, ...metadata } = item;
    return JSON.stringify(metadata);
  }

  private remember() {
    this.savedManuscripts = new Map(this.library.manuscripts.map(item => [item.id, this.serialized(item)]));
    this.savedLexicon = new Map(this.library.lexicon.map((entry, index) => [entry.id, JSON.stringify([index, entry])]));
    this.savedLexiconContent = new Map(this.library.lexicon.map(entry => [entry.id, JSON.stringify(entry)]));
    this.savedLexiconEntries = new Map(this.library.lexicon.map(entry => [entry.id, structuredClone(entry)]));
    this.savedSettings = JSON.stringify(this.settings);
  }

  private rememberManuscript(item: Manuscript, hasNewAudio = false) {
    if (hasNewAudio) this.audioIds.add(item.id);
    if (this.audioIds.has(item.id)) item.hasAudio = true;
    else delete item.hasAudio;
    this.savedManuscripts.set(item.id, this.serialized(item));
  }

  private forgetManuscript(id: string) {
    this.audioIds.delete(id);
    this.savedManuscripts.delete(id);
  }

  private rememberLexicon() {
    this.savedLexicon = new Map(this.library.lexicon.map((entry, index) => [entry.id, JSON.stringify([index, entry])]));
    this.savedLexiconContent = new Map(this.library.lexicon.map(entry => [entry.id, JSON.stringify(entry)]));
    this.savedLexiconEntries = new Map(this.library.lexicon.map(entry => [entry.id, structuredClone(entry)]));
  }

  private rememberTerm(entry: Term, index: number) {
    this.savedLexicon.set(entry.id, JSON.stringify([index, entry]));
    this.savedLexiconContent.set(entry.id, JSON.stringify(entry));
    this.savedLexiconEntries.set(entry.id, structuredClone(entry));
  }

  private activeTermKeys(): Set<string> {
    const keys = new Set<string>();
    for (const entry of this.library.lexicon) {
      const idKey = this.sync.lexiconIdentityKey(entry);
      if (idKey) keys.add(idKey);
    }
    return keys;
  }

  private runTx<T>(fn: (db: DatabaseSync) => T): T {
    if (this.error) throw new Error(this.error);
    const db = this.openDatabase();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      if (this.sync.isConfigured && this.sync.hlcClock) {
        this.sync.saveHlcState(db, this.sync.hlcClock);
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  private upsertManuscriptRow(db: DatabaseSync, item: Manuscript, media?: ManuscriptMedia) {
    const attachments = media?.id === item.id ? media : undefined;
    db.prepare(`
      INSERT INTO manuscripts (id, date, occurred_at, audio_opus, seconds, application, app_key, app_category, original, asr_results, text, polished, user_edited, delivery_note, audio_warning, recording_ended_at_ms, screenshot_image)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        date=excluded.date, occurred_at=excluded.occurred_at,
        audio_opus=COALESCE(excluded.audio_opus, manuscripts.audio_opus),
        seconds=excluded.seconds, application=excluded.application,
        app_key=COALESCE(excluded.app_key, manuscripts.app_key),
        app_category=COALESCE(excluded.app_category, manuscripts.app_category),
        original=excluded.original,
        asr_results=excluded.asr_results, text=excluded.text, polished=excluded.polished,
        user_edited=excluded.user_edited, delivery_note=excluded.delivery_note, audio_warning=excluded.audio_warning,
        recording_ended_at_ms=COALESCE(excluded.recording_ended_at_ms, manuscripts.recording_ended_at_ms),
        screenshot_image=COALESCE(excluded.screenshot_image, manuscripts.screenshot_image)
    `).run(
      item.id,
      item.date,
      manuscriptDate(item.date).toISOString(),
      attachments?.audioData ?? null,
      item.seconds,
      item.application,
      item.appKey ?? null,
      item.appCategory ?? null,
      item.original,
      JSON.stringify(item.asrResults || []),
      item.text,
      item.polished ? 1 : 0,
      item.userEdited ? 1 : 0,
      item.deliveryNote ?? null,
      item.audioWarning ?? null,
      item.recordingEndedAtMs ?? null,
      attachments?.screenshotImage ?? null,
    );
  }

  private upsertTermRow(db: DatabaseSync, entry: Term, position: number) {
    db.prepare(`
      INSERT INTO lexicon (id, term, hint, aliases, position, app_group, match_count, last_matched_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET term=excluded.term, hint=excluded.hint, aliases=excluded.aliases,
        position=excluded.position, app_group=excluded.app_group, match_count=excluded.match_count,
        last_matched_at=excluded.last_matched_at, created_at=excluded.created_at
    `).run(
      entry.id,
      entry.term,
      entry.hint ?? '',
      JSON.stringify(entry.aliases || []),
      position,
      entry.group ?? null,
      entry.matchCount ?? 0,
      entry.lastMatchedAt ?? null,
      entry.createdAt ?? null,
    );
  }

  private writeDatabase(media?: ManuscriptMedia, initialize = false) {
    const db = this.openDatabase();
    if (media && !this.library.manuscripts.some(item => item.id === media.id &&
        (media.audioData?.byteLength || media.screenshotImage?.byteLength) &&
        (!media.screenshotImage?.byteLength || item.recordingEndedAtMs))) throw new Error('录音或截图没有对应的文稿。');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (initialize) this.migrateSchema(db, 0);
      const ids = new Set<string>();
      for (const item of this.library.manuscripts) {
        ids.add(item.id);
        if (this.savedManuscripts.get(item.id) === this.serialized(item) && media?.id !== item.id) continue;
        this.upsertManuscriptRow(db, item, media);
      }
      const remove = db.prepare('DELETE FROM manuscripts WHERE id = ?');
      for (const id of this.savedManuscripts.keys()) if (!ids.has(id)) remove.run(id);

      const termIDs = new Set<string>();
      this.library.lexicon.forEach((entry, index) => {
        termIDs.add(entry.id);
        if (this.savedLexicon.get(entry.id) === JSON.stringify([index, entry])) return;
        this.upsertTermRow(db, entry, index);
      });
      const removeTerm = db.prepare('DELETE FROM lexicon WHERE id = ?');
      for (const id of this.savedLexicon.keys()) if (!termIDs.has(id)) removeTerm.run(id);

      if (this.savedSettings !== JSON.stringify(this.settings)) {
        db.prepare('DELETE FROM settings WHERE key != ?').run(STATISTICS_START);
        const insert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
        for (const [key, value] of Object.entries(this.settings)) insert.run(key, JSON.stringify(value));
      }
      if (!initialize && this.sync.isConfigured) {
        this.recordLocalSyncChanges(db, ids, termIDs, media);
      }
      db.exec('COMMIT');
      this._libraryVersion += 1;
      this.pendingPrunedIds.clear();
      this.audioIds = new Set([...this.audioIds].filter(id => ids.has(id)));
      if (media?.audioData?.byteLength) this.audioIds.add(media.id);
      for (const item of this.library.manuscripts) {
        if (this.audioIds.has(item.id)) item.hasAudio = true;
        else delete item.hasAudio;
      }
      this.remember();
      if (!initialize && this.sync.isConfigured) this.onLocalPersisted?.();
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  /** Atomically inserts/updates one manuscript, optional attachments, optional retention pruning, and matched term counters. */
  upsertManuscript(
    item: Manuscript,
    media?: ManuscriptMedia,
    options?: { bumpMatches?: Set<string>; nowMs?: number },
  ): Manuscript {
    validateManuscript(item);
    if (media && (media.id !== item.id || (!media.audioData?.byteLength && !media.screenshotImage?.byteLength) || (media.screenshotImage?.byteLength && !item.recordingEndedAtMs))) {
      throw new Error('录音或截图没有对应的文稿。');
    }
    const storedItem: Manuscript = structuredClone(item);
    const nowMs = options?.nowMs ?? Date.now();
    const bumpIds = options?.bumpMatches;
    const expiredIds = this.computeExpiredIds([storedItem, ...this.library.manuscripts.filter(m => m.id !== storedItem.id)]);

    const bumpedTerms: { index: number; prev: Term; next: Term }[] = [];
    if (bumpIds?.size) {
      this.library.lexicon.forEach((entry, index) => {
        if (bumpIds.has(entry.id)) {
          bumpedTerms.push({
            index,
            prev: entry,
            next: { ...entry, matchCount: (entry.matchCount ?? 0) + 1, lastMatchedAt: nowMs },
          });
        }
      });
    }

    this.runTx(db => {
      if (!expiredIds.has(storedItem.id)) {
        this.upsertManuscriptRow(db, storedItem, media);
        this.sync.recordManuscriptUpsert(db, storedItem, media);
      }
      const delStmt = db.prepare('DELETE FROM manuscripts WHERE id = ?');
      for (const id of expiredIds) {
        delStmt.run(id);
        this.sync.recordManuscriptPrune(db, id);
      }
      if (bumpedTerms.length) {
        const activeKeys = this.activeTermKeys();
        for (const { index, prev, next } of bumpedTerms) {
          this.upsertTermRow(db, next, index);
          this.sync.recordTermUpsert(db, next, index, prev, activeKeys);
        }
      }
    });

    const nextManuscripts = [storedItem, ...this.library.manuscripts.filter(m => m.id !== storedItem.id)]
      .filter(m => !expiredIds.has(m.id));
    let nextLexicon = this.library.lexicon;
    if (bumpedTerms.length) {
      const byIndex = new Map(bumpedTerms.map(t => [t.index, t.next]));
      nextLexicon = this.library.lexicon.map((entry, idx) => byIndex.get(idx) ?? entry);
    }
    this.library = { manuscripts: nextManuscripts, lexicon: nextLexicon };
    if (!expiredIds.has(storedItem.id)) {
      this.rememberManuscript(storedItem, Boolean(media?.audioData?.byteLength));
    }
    for (const id of expiredIds) this.forgetManuscript(id);
    for (const { index, next } of bumpedTerms) this.rememberTerm(next, index);
    this._libraryVersion += 1;
    if (this.sync.isConfigured) this.onLocalPersisted?.();
    return storedItem;
  }

  /** Atomically updates text/metadata fields on an existing manuscript without touching unrelated rows or attachments. */
  updateManuscriptText(
    id: string,
    text: string,
    patch?: { polished?: boolean; userEdited?: boolean; deliveryNote?: string; application?: string },
  ): Manuscript | undefined {
    if (this.error) throw new Error(this.error);
    const existing = this.library.manuscripts.find(m => m.id === id);
    if (!existing) return undefined;
    const updated: Manuscript = {
      ...existing,
      text,
      ...(patch?.polished !== undefined ? { polished: patch.polished } : {}),
      ...(patch?.userEdited !== undefined ? { userEdited: patch.userEdited } : {}),
      ...(patch?.deliveryNote !== undefined ? { deliveryNote: patch.deliveryNote } : {}),
      ...(patch?.application !== undefined ? { application: patch.application } : {}),
    };
    validateManuscript(updated);
    this.runTx(db => {
      this.upsertManuscriptRow(db, updated);
      this.sync.recordManuscriptUpsert(db, updated);
    });
    this.library = {
      ...this.library,
      manuscripts: this.library.manuscripts.map(m => (m.id === id ? updated : m)),
    };
    this.rememberManuscript(updated);
    this._libraryVersion += 1;
    if (this.sync.isConfigured) this.onLocalPersisted?.();
    return updated;
  }

  /** Atomically deletes a single manuscript and records a sync tombstone if sync is enabled. */
  deleteManuscript(id: string): boolean {
    if (this.error) throw new Error(this.error);
    const exists = this.library.manuscripts.some(m => m.id === id);
    if (!exists) return false;
    this.runTx(db => {
      db.prepare('DELETE FROM manuscripts WHERE id = ?').run(id);
      this.sync.recordManuscriptDelete(db, id);
    });
    this.library = {
      ...this.library,
      manuscripts: this.library.manuscripts.filter(m => m.id !== id),
    };
    this.forgetManuscript(id);
    this._libraryVersion += 1;
    if (this.sync.isConfigured) this.onLocalPersisted?.();
    return true;
  }

  /** Atomically inserts or updates a single lexicon term inside SQLite. */
  upsertTerm(entry: Term): Term {
    const stored: Term = structuredClone(entry);
    validateTerm(stored);
    const prevIdx = this.library.lexicon.findIndex(item => item.id === stored.id);
    const prev = prevIdx >= 0 ? this.library.lexicon[prevIdx] : undefined;
    const index = prevIdx >= 0 ? prevIdx : this.library.lexicon.length;
    const nextLexicon = prevIdx >= 0
      ? this.library.lexicon.map((item, i) => (i === prevIdx ? stored : item))
      : [...this.library.lexicon, stored];
    const activeKeys = new Set<string>();
    for (const t of nextLexicon) {
      const k = this.sync.lexiconIdentityKey(t);
      if (k) activeKeys.add(k);
    }

    this.runTx(db => {
      this.upsertTermRow(db, stored, index);
      this.sync.recordTermUpsert(db, stored, index, prev, activeKeys);
    });
    this.library = { ...this.library, lexicon: nextLexicon };
    this.rememberTerm(stored, index);
    this._libraryVersion += 1;
    if (this.sync.isConfigured) this.onLocalPersisted?.();
    return stored;
  }

  /** Atomically appends newly learned terms without overwriting concurrent remote sync changes. */
  addTerms(entries: Term[]): Term[] {
    if (this.error) throw new Error(this.error);
    if (!entries.length) return [];
    const cloned = entries.map(e => structuredClone(e));
    for (const item of cloned) validateTerm(item);

    const added: Term[] = [];
    this.runTx(db => {
      const existingRows = db.prepare('SELECT id, term, app_group, position FROM lexicon ORDER BY position').all();
      const seenKeys = new Set<string>();
      const seenIds = new Set<string>();
      let nextPos = 0;
      for (const row of existingRows) {
        seenIds.add(String(row.id));
        const key = this.sync.lexiconIdentityKey({
          term: String(row.term),
          group: row.app_group === null ? undefined : (row.app_group as TermGroup),
        });
        if (key) seenKeys.add(key);
        nextPos = Math.max(nextPos, Number(row.position) + 1);
      }
      const activeKeys = new Set(seenKeys);
      for (const item of cloned) {
        const key = this.sync.lexiconIdentityKey(item);
        if (!key || seenKeys.has(key) || seenIds.has(item.id)) continue;
        seenKeys.add(key);
        seenIds.add(item.id);
        activeKeys.add(key);
        const pos = nextPos++;
        this.upsertTermRow(db, item, pos);
        this.sync.recordTermUpsert(db, item, pos, undefined, activeKeys);
        added.push(item);
      }
    });

    if (added.length) {
      this.library = { ...this.library, lexicon: [...this.library.lexicon, ...added] };
      this.rememberLexicon();
      this._libraryVersion += 1;
      if (this.sync.isConfigured) this.onLocalPersisted?.();
    }
    return added;
  }

  /** Atomically deletes lexicon terms by ID without clobbering concurrent remote sync changes. */
  deleteTerms(ids: string[]): void {
    if (this.error) throw new Error(this.error);
    if (!ids.length) return;
    const idSet = new Set(ids);
    const removedEntries = this.library.lexicon.filter(t => idSet.has(t.id));
    if (!removedEntries.length) return;

    const remaining = this.library.lexicon.filter(t => !idSet.has(t.id));
    const remainingKeys = new Set<string>();
    for (const t of remaining) {
      const k = this.sync.lexiconIdentityKey(t);
      if (k) remainingKeys.add(k);
    }

    this.runTx(db => {
      const delStmt = db.prepare('DELETE FROM lexicon WHERE id = ?');
      for (const entry of removedEntries) {
        delStmt.run(entry.id);
        this.sync.recordTermDelete(db, entry, remainingKeys);
      }
    });

    this.library = { ...this.library, lexicon: remaining };
    this.rememberLexicon();
    this._libraryVersion += 1;
    if (this.sync.isConfigured) this.onLocalPersisted?.();
  }

  /** Atomically increments match counts for matched lexicon terms. */
  bumpTermMatches(ids: Set<string>, nowMs = Date.now()): void {
    if (this.error) throw new Error(this.error);
    if (!ids.size) return;
    const bumped: { index: number; prev: Term; next: Term }[] = [];
    this.library.lexicon.forEach((entry, index) => {
      if (ids.has(entry.id)) {
        bumped.push({
          index,
          prev: entry,
          next: { ...entry, matchCount: (entry.matchCount ?? 0) + 1, lastMatchedAt: nowMs },
        });
      }
    });
    if (!bumped.length) return;

    this.runTx(db => {
      const activeKeys = this.activeTermKeys();
      for (const { index, prev, next } of bumped) {
        this.upsertTermRow(db, next, index);
        this.sync.recordTermUpsert(db, next, index, prev, activeKeys);
      }
    });
    const byIndex = new Map(bumped.map(b => [b.index, b.next]));
    this.library = { ...this.library, lexicon: this.library.lexicon.map((entry, idx) => byIndex.get(idx) ?? entry) };
    for (const { index, next } of bumped) this.rememberTerm(next, index);
    this._libraryVersion += 1;
    if (this.sync.isConfigured) this.onLocalPersisted?.();
  }

  /** Atomically persists updated settings and prunes any manuscripts beyond the retention window. */
  updateSettings(next: Settings): { prunedIds: string[] } {
    if (this.error) throw new Error(this.error);
    const cloned = structuredClone(next);
    validateSettings(cloned);
    const expiredIds = this.computeExpiredIds(this.library.manuscripts, cloned.retention);

    this.runTx(db => {
      db.prepare('DELETE FROM settings WHERE key != ?').run(STATISTICS_START);
      const insert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
      for (const [key, value] of Object.entries(cloned)) insert.run(key, JSON.stringify(value));
      if (expiredIds.size) {
        const delStmt = db.prepare('DELETE FROM manuscripts WHERE id = ?');
        for (const id of expiredIds) {
          delStmt.run(id);
          this.sync.recordManuscriptPrune(db, id);
        }
      }
    });

    this.settings = cloned;
    this.savedSettings = JSON.stringify(cloned);
    if (expiredIds.size) {
      this.library = {
        ...this.library,
        manuscripts: this.library.manuscripts.filter(item => !expiredIds.has(item.id)),
      };
      for (const id of expiredIds) this.forgetManuscript(id);
      this._libraryVersion += 1;
      if (this.sync.isConfigured) this.onLocalPersisted?.();
    }
    return { prunedIds: [...expiredIds] };
  }

  /** Compatibility snapshot commit (used by legacy callers/tests that mutate store.library directly). */
  persist(media?: ManuscriptMedia) {
    if (this.error) throw new Error(this.error);
    parseLibrary(this.library);
    validateSettings(this.settings);
    this.writeDatabase(media);
  }

  private computeExpiredIds(manuscripts: Manuscript[], retention = this.settings.retention): Set<string> {
    const expired = new Set<string>();
    if (retention) {
      const cutoff = cocoaNow() - retention * 86400;
      for (const item of manuscripts) {
        if (item.date < cutoff) expired.add(item.id);
      }
    }
    return expired;
  }

  private migrateSchema(db: DatabaseSync, version: number) {
    if (version < 3) {
      db.exec(STATISTICS_SQL);
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(STATISTICS_START, String(Date.now()));
    }
    if (version < 4) {
      db.exec('ALTER TABLE manuscripts ADD COLUMN recording_ended_at_ms INTEGER; ALTER TABLE manuscripts ADD COLUMN screenshot_image BLOB');
    }
    if (version < 5) {
      db.exec(SYNC_SCHEMA_SQL);
    }
    if (version < 6) {
      const cols = new Set(db.prepare('PRAGMA table_info(manuscripts)').all().map(c => String(c.name)));
      if (!cols.has('app_key')) db.exec('ALTER TABLE manuscripts ADD COLUMN app_key TEXT');
      if (!cols.has('app_category')) db.exec('ALTER TABLE manuscripts ADD COLUMN app_category TEXT');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_manuscripts_date ON manuscripts(date DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_manuscripts_app_date ON manuscripts(application, date DESC);
        CREATE VIRTUAL TABLE IF NOT EXISTS manuscripts_fts USING fts5(
          text, original,
          content='manuscripts', content_rowid='rowid',
          tokenize='trigram'
        );
        CREATE TRIGGER IF NOT EXISTS manuscripts_fts_ai AFTER INSERT ON manuscripts BEGIN
          INSERT INTO manuscripts_fts(rowid, text, original)
          VALUES (new.rowid, new.text, new.original);
        END;
        CREATE TRIGGER IF NOT EXISTS manuscripts_fts_ad AFTER DELETE ON manuscripts BEGIN
          INSERT INTO manuscripts_fts(manuscripts_fts, rowid, text, original)
          VALUES ('delete', old.rowid, old.text, old.original);
        END;
        CREATE TRIGGER IF NOT EXISTS manuscripts_fts_au AFTER UPDATE OF text, original ON manuscripts BEGIN
          INSERT INTO manuscripts_fts(manuscripts_fts, rowid, text, original)
          VALUES ('delete', old.rowid, old.text, old.original);
          INSERT INTO manuscripts_fts(rowid, text, original)
          VALUES (new.rowid, new.text, new.original);
        END;
        INSERT INTO manuscripts_fts(manuscripts_fts) VALUES('rebuild');
      `);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  /** Exposes the shared WAL database connection for read-only query services. */
  getReadDatabase(): DatabaseSync | undefined {
    return this.error ? undefined : this.openDatabase();
  }

  recordAppInput(event: AppInputEvent) {
    this.usage.recordAppInput(event);
  }

  startLlmCall(purpose: LLMPurpose, model: string): string | undefined {
    return this.usage.startLlmCall(purpose, model);
  }

  finishLlmCall(callId: string | undefined, status: 'response' | 'request_error', usage?: Record<string, unknown>) {
    this.usage.finishLlmCall(callId, status, usage);
  }

  dailyUsage(day: string): DailyUsage {
    return this.usage.dailyUsage(day);
  }

  getAudio(id: string): Buffer | undefined {
    if (this.error) return undefined;
    const row = this.openDatabase().prepare('SELECT audio_opus FROM manuscripts WHERE id = ?').get(id);
    return row?.audio_opus instanceof Uint8Array && row.audio_opus.byteLength ? Buffer.from(row.audio_opus) : undefined;
  }

  getAttachments(id: string): ManuscriptAttachments {
    if (this.error) return {};
    const row = this.openDatabase().prepare('SELECT audio_opus, screenshot_image FROM manuscripts WHERE id = ?').get(id);
    const attachments: ManuscriptAttachments = {};
    if (row?.audio_opus instanceof Uint8Array && row.audio_opus.byteLength) attachments.audio = row.audio_opus;
    if (row?.screenshot_image instanceof Uint8Array && row.screenshot_image.byteLength) attachments.screenshot = row.screenshot_image;
    return attachments;
  }

  prune(): string[] {
    const expiredIds = this.computeExpiredIds(this.library.manuscripts);
    if (!expiredIds.size) return [];
    const kept: Manuscript[] = [];
    for (const item of this.library.manuscripts) {
      if (!expiredIds.has(item.id)) kept.push(item);
      else this.pendingPrunedIds.add(item.id);
    }
    this.library.manuscripts = kept;
    return [...expiredIds];
  }

  private recordLocalSyncChanges(
    db: DatabaseSync,
    currentManuscriptIds: Set<string>,
    currentTermIds: Set<string>,
    media?: ManuscriptMedia,
  ) {
    if (!this.sync.isConfigured || !this.sync.hlcClock) return;
    const nowMs = this.sync.nowSyncMs();

    for (const item of this.library.manuscripts) {
      if (this.savedManuscripts.get(item.id) === this.serialized(item) && media?.id !== item.id) continue;
      this.sync.recordManuscriptUpsert(db, item, media, nowMs);
    }

    for (const oldId of this.savedManuscripts.keys()) {
      if (currentManuscriptIds.has(oldId)) continue;
      if (this.pendingPrunedIds.has(oldId)) {
        this.sync.recordManuscriptPrune(db, oldId, nowMs);
      } else {
        this.sync.recordManuscriptDelete(db, oldId, nowMs);
      }
    }

    const activeKeys = this.activeTermKeys();
    this.library.lexicon.forEach((entry, index) => {
      if (this.savedLexiconContent.get(entry.id) === JSON.stringify(entry)) return;
      this.sync.recordTermUpsert(db, entry, index, this.savedLexiconEntries.get(entry.id), activeKeys, nowMs);
    });

    for (const [oldId, oldEntry] of this.savedLexiconEntries.entries()) {
      if (currentTermIds.has(oldId)) continue;
      this.sync.recordTermDelete(db, oldEntry, activeKeys, nowMs);
    }

    this.sync.saveHlcState(db, this.sync.hlcClock);
  }

  configureSync(config: StoreSyncConfig | null) {
    this.sync.configureSync(config, this.library);
  }

  resetSyncMetadata() {
    this.sync.resetSyncMetadata();
  }

  getHubCursor(hubInstanceId: string): SyncHubCursorRow {
    return this.sync.getHubCursor(hubInstanceId);
  }

  listHubCursors(): SyncHubCursorRow[] {
    return this.sync.listHubCursors();
  }

  getSyncEntry(collection: SyncCollection, recordKey: string): SyncEntryRow | undefined {
    return this.sync.getSyncEntry(collection, recordKey);
  }

  saveCachedAttachments(id: string, media: { audioData?: Uint8Array; screenshotImage?: Uint8Array }): boolean {
    if (this.error) throw new Error(this.error);
    if (!media.audioData?.byteLength && !media.screenshotImage?.byteLength) return false;
    const db = this.openDatabase();
    db.exec('BEGIN IMMEDIATE');
    try {
      const exists = db.prepare('SELECT id FROM manuscripts WHERE id = ?').get(id);
      if (!exists) {
        db.exec('COMMIT');
        return false;
      }
      db.prepare(`
        UPDATE manuscripts SET
          audio_opus = COALESCE(?, audio_opus),
          screenshot_image = COALESCE(?, screenshot_image)
        WHERE id = ?
      `).run(media.audioData ?? null, media.screenshotImage ?? null, id);
      db.exec('COMMIT');
      if (media.audioData?.byteLength) {
        this.audioIds.add(id);
        const item = this.library.manuscripts.find(m => m.id === id);
        if (item) {
          item.hasAudio = true;
          this.savedManuscripts.set(item.id, this.serialized(item));
        }
      }
      this._libraryVersion += 1;
      return true;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  updateManuscriptBlobRefs(
    id: string,
    refs: { audioBlob?: Record<string, unknown> | null; screenshotBlob?: Record<string, unknown> | null },
  ): void {
    this.sync.updateManuscriptBlobRefs(id, refs);
  }

  getPendingSyncEntries(hubInstanceId: string, limit = 200): SyncEntryRow[] {
    return this.sync.getPendingSyncEntries(hubInstanceId, limit);
  }

  markHubAcked(hubInstanceId: string, acks: { collection: SyncCollection; recordKey: string; versionHlc: string }[]) {
    this.sync.markHubAcked(hubInstanceId, acks);
  }

  setHubCursor(hubInstanceId: string, seq: number, syncedAtMs: number) {
    this.sync.setHubCursor(hubInstanceId, seq, syncedAtMs);
  }

  applyRemoteSyncTransaction(fn: (ctx: RemoteSyncTxContext) => void) {
    if (this.error) throw new Error(this.error);
    if (!this.sync.syncConfig || !this.sync.hlcClock) {
      throw new Error('同步引擎尚未配置本地存储。');
    }
    const db = this.openDatabase();
    const clock = this.sync.hlcClock;
    const nowMs = this.sync.nowSyncMs();
    let libraryChanged = false;

    db.exec('BEGIN IMMEDIATE');
    try {
      const ctx: RemoteSyncTxContext = {
        db,
        hlc: clock,
        nowMs,
        getSyncEntry: (collection, recordKey) => this.sync.readSyncEntryRow(db, collection, recordKey),
        upsertSyncEntry: (entry) => this.sync.writeSyncEntryRow(db, entry),
        getPrunedManuscript: (manuscriptId) => {
          const row = db.prepare('SELECT manuscript_id, pruned_at_ms, pruned_version_hlc FROM sync_pruned WHERE manuscript_id = ?').get(manuscriptId);
          if (!row) return undefined;
          return {
            manuscriptId: String(row.manuscript_id),
            prunedAtMs: Number(row.pruned_at_ms),
            prunedVersionHlc: row.pruned_version_hlc === null ? null : String(row.pruned_version_hlc),
          };
        },
        clearPrunedManuscript: (manuscriptId) => {
          db.prepare('DELETE FROM sync_pruned WHERE manuscript_id = ?').run(manuscriptId);
        },
        upsertRemoteManuscript: (item, deleted) => {
          libraryChanged = true;
          if (deleted) {
            db.prepare('DELETE FROM manuscripts WHERE id = ?').run(item.id);
            return;
          }
          validateManuscript(item);
          db.prepare(`
            INSERT INTO manuscripts (id, date, occurred_at, audio_opus, seconds, application, app_key, app_category, original, asr_results, text, polished, user_edited, delivery_note, audio_warning, recording_ended_at_ms, screenshot_image)
            VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
            ON CONFLICT(id) DO UPDATE SET
              date=excluded.date,
              occurred_at=excluded.occurred_at,
              seconds=excluded.seconds,
              application=excluded.application,
              app_key=COALESCE(excluded.app_key, manuscripts.app_key),
              app_category=COALESCE(excluded.app_category, manuscripts.app_category),
              original=excluded.original,
              asr_results=excluded.asr_results,
              text=excluded.text,
              polished=excluded.polished,
              user_edited=excluded.user_edited,
              delivery_note=excluded.delivery_note,
              audio_warning=excluded.audio_warning,
              recording_ended_at_ms=COALESCE(excluded.recording_ended_at_ms, manuscripts.recording_ended_at_ms)
          `).run(
            item.id,
            item.date,
            manuscriptDate(item.date).toISOString(),
            item.seconds,
            item.application,
            item.appKey ?? null,
            item.appCategory ?? null,
            item.original,
            JSON.stringify(item.asrResults || []),
            item.text,
            item.polished ? 1 : 0,
            item.userEdited ? 1 : 0,
            item.deliveryNote ?? null,
            item.audioWarning ?? null,
            item.recordingEndedAtMs ?? null,
          );
        },
        upsertRemoteLexiconTerm: (entry, deleted, matchId) => {
          libraryChanged = true;
          let targetId = matchId ?? entry.id;
          if (deleted) {
            db.prepare('DELETE FROM lexicon WHERE id = ?').run(targetId);
            return targetId;
          }
          let existingRow = db.prepare('SELECT position FROM lexicon WHERE id = ?').get(targetId);
          if (!matchId && existingRow) {
            targetId = randomUUID();
            existingRow = undefined;
          }
          validateTerm({ ...entry, id: targetId });
          const nextPosition = existingRow
            ? Number(existingRow.position)
            : Number(db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM lexicon').get()!.pos);
          db.prepare(`
            INSERT INTO lexicon (id, term, hint, aliases, position, app_group, match_count, last_matched_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              term=excluded.term,
              hint=excluded.hint,
              aliases=excluded.aliases,
              app_group=excluded.app_group,
              match_count=excluded.match_count,
              last_matched_at=excluded.last_matched_at,
              created_at=excluded.created_at
          `).run(
            targetId,
            entry.term,
            entry.hint ?? '',
            JSON.stringify(entry.aliases || []),
            nextPosition,
            entry.group ?? null,
            entry.matchCount ?? 0,
            entry.lastMatchedAt ?? null,
            entry.createdAt ?? null,
          );
          return targetId;
        },
        markHubAcked: (hubInstanceId, collection, recordKey, versionHlc) => {
          this.sync.markHubAckedInTx(db, hubInstanceId, collection, recordKey, versionHlc);
        },
        setHubCursor: (hubInstanceId, seq, syncedAtMs) => {
          this.sync.setHubCursorInTx(db, hubInstanceId, seq, syncedAtMs);
        },
      };

      fn(ctx);
      this.sync.saveHlcState(db, clock);
      db.exec('COMMIT');

      if (libraryChanged) {
        this.readDatabase(this.defaults);
        this.remember();
        this._libraryVersion += 1;
        this._remoteRevision += 1;
        this.onRemoteLibraryChanged?.();
      }
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  gcExpiredTombstones(maxAgeMs = 90 * 86_400 * 1000, nowMs = this.sync.nowSyncMs()): number {
    return this.sync.gcExpiredTombstones(maxAgeMs, nowMs);
  }

  close() {
    if (this.db) {
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      this.db.close();
      this.db = undefined;
    }
  }
}
