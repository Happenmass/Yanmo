import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { termGroup, termKey } from './hotwords';
import type { Library, Manuscript, Term } from './shared';
import { computeBlobId, computeLexiconRecordKey, type SyncCollection } from './sync-crypto';
import { HlcClock } from './sync-hlc';

export const SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS sync_hub_cursors (
  hub_instance_id TEXT PRIMARY KEY,
  last_pulled_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_pulled_seq >= 0),
  last_sync_at_ms INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS sync_entries (
  collection TEXT NOT NULL CHECK(collection IN ('lexicon', 'manuscript')),
  record_key TEXT NOT NULL,
  local_id TEXT,
  version_hlc TEXT NOT NULL,
  origin_device_id TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0, 1)),
  deleted_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (collection, record_key)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_sync_entries_local ON sync_entries (collection, local_id);
CREATE TABLE IF NOT EXISTS sync_hub_acked (
  hub_instance_id TEXT NOT NULL,
  collection TEXT NOT NULL CHECK(collection IN ('lexicon', 'manuscript')),
  record_key TEXT NOT NULL,
  acked_hlc TEXT NOT NULL,
  PRIMARY KEY (hub_instance_id, collection, record_key)
) STRICT;
CREATE TABLE IF NOT EXISTS sync_pruned (
  manuscript_id TEXT PRIMARY KEY,
  pruned_at_ms INTEGER NOT NULL,
  pruned_version_hlc TEXT
) STRICT;
`;

export interface StoreSyncConfig {
  deviceId: string;
  vaultId: string;
  keyMacKey: Buffer;
  nowFn?: () => number;
}

export interface SyncEntryRow {
  collection: SyncCollection;
  recordKey: string;
  localId: string | null;
  versionHlc: string;
  originDeviceId: string;
  deleted: boolean;
  deletedAtMs: number | null;
  updatedAtMs: number;
  meta: Record<string, unknown>;
}

export interface SyncHubCursorRow {
  hubInstanceId: string;
  lastPulledSeq: number;
  lastSyncAtMs: number | null;
}

export interface SyncPrunedRow {
  manuscriptId: string;
  prunedAtMs: number;
  prunedVersionHlc: string | null;
}

export interface SyncMediaAttachments {
  audioData?: Uint8Array;
  screenshotImage?: Uint8Array;
}

/** Manages SQLite sync metadata, HLC persistence, tombstones, and blob refs on the shared DB. */
export class SyncMetadataStore {
  syncConfig: StoreSyncConfig | null = null;
  hlcClock: HlcClock | null = null;

  constructor(private readonly requireDb: () => DatabaseSync) {}

  get isConfigured(): boolean {
    return Boolean(this.syncConfig && this.hlcClock);
  }

  nowSyncMs(): number {
    return Math.floor(this.syncConfig?.nowFn ? this.syncConfig.nowFn() : Date.now());
  }

  lexiconIdentityKey(entry: Pick<Term, 'term' | 'group'>): string {
    const normalized = termKey(entry.term);
    return normalized ? `${termGroup(entry.group)}:${normalized}` : '';
  }

  lexiconIntentChanged(prev: Term | undefined, next: Term): boolean {
    if (!prev) return true;
    return prev.term !== next.term
      || (prev.hint ?? '') !== (next.hint ?? '')
      || (prev.group ?? null) !== (next.group ?? null)
      || JSON.stringify(prev.aliases ?? []) !== JSON.stringify(next.aliases ?? []);
  }

  readSyncEntryRow(db: DatabaseSync, collection: SyncCollection, recordKey: string): SyncEntryRow | undefined {
    const row = db.prepare(`
      SELECT collection, record_key, local_id, version_hlc, origin_device_id, deleted, deleted_at_ms, updated_at_ms, meta_json
      FROM sync_entries WHERE collection = ? AND record_key = ?
    `).get(collection, recordKey);
    if (!row) return undefined;
    let meta: Record<string, unknown> = {};
    try { meta = JSON.parse(String(row.meta_json || '{}')) as Record<string, unknown>; } catch { meta = {}; }
    return {
      collection: row.collection as SyncCollection,
      recordKey: String(row.record_key),
      localId: row.local_id === null ? null : String(row.local_id),
      versionHlc: String(row.version_hlc),
      originDeviceId: String(row.origin_device_id),
      deleted: Number(row.deleted) === 1,
      deletedAtMs: row.deleted_at_ms === null ? null : Number(row.deleted_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      meta,
    };
  }

  writeSyncEntryRow(db: DatabaseSync, entry: SyncEntryRow): void {
    db.prepare(`
      INSERT INTO sync_entries (collection, record_key, local_id, version_hlc, origin_device_id, deleted, deleted_at_ms, updated_at_ms, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(collection, record_key) DO UPDATE SET
        local_id=excluded.local_id,
        version_hlc=excluded.version_hlc,
        origin_device_id=excluded.origin_device_id,
        deleted=excluded.deleted,
        deleted_at_ms=excluded.deleted_at_ms,
        updated_at_ms=excluded.updated_at_ms,
        meta_json=excluded.meta_json
    `).run(
      entry.collection,
      entry.recordKey,
      entry.localId,
      entry.versionHlc,
      entry.originDeviceId,
      entry.deleted ? 1 : 0,
      entry.deletedAtMs,
      entry.updatedAtMs,
      JSON.stringify(entry.meta || {}),
    );
  }

  saveHlcState(db: DatabaseSync, clock: HlcClock): void {
    const snap = clock.snapshot();
    const upsert = db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    upsert.run('hlc_last_ms', String(snap.lastMs));
    upsert.run('hlc_counter', String(snap.counter));
  }

  detectAudioFormat(bytes: Uint8Array): string {
    if (bytes.byteLength >= 4) {
      if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac';
      if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'ogg';
      if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'wav';
    }
    return 'bin';
  }

  detectImageFormat(bytes: Uint8Array): string {
    if (bytes.byteLength >= 12 && Buffer.from(bytes.subarray(4, 12)).toString('ascii') === 'ftypavif') return 'avif';
    if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpeg';
    if (bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
    return 'bin';
  }

  buildBlobRef(keyMacKey: Buffer, bytes: Uint8Array, format: string) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      blob_id: computeBlobId(keyMacKey, sha256),
      format,
      size_bytes: bytes.byteLength,
    };
  }

  recordManuscriptUpsert(db: DatabaseSync, item: Manuscript, media?: SyncMediaAttachments, nowMs = this.nowSyncMs()): void {
    const config = this.syncConfig;
    const clock = this.hlcClock;
    if (!config || !clock) return;
    const existing = this.readSyncEntryRow(db, 'manuscript', item.id);
    const meta: Record<string, unknown> = { ...(existing?.meta ?? {}) };
    if (!meta.sourceDeviceId) meta.sourceDeviceId = config.deviceId;
    if (media?.audioData?.byteLength) {
      meta.audioBlob = this.buildBlobRef(config.keyMacKey, media.audioData, this.detectAudioFormat(media.audioData));
    }
    if (media?.screenshotImage?.byteLength) {
      meta.screenshotBlob = this.buildBlobRef(config.keyMacKey, media.screenshotImage, this.detectImageFormat(media.screenshotImage));
    }
    this.writeSyncEntryRow(db, {
      collection: 'manuscript',
      recordKey: item.id,
      localId: item.id,
      versionHlc: clock.tick(),
      originDeviceId: config.deviceId,
      deleted: false,
      deletedAtMs: null,
      updatedAtMs: nowMs,
      meta,
    });
    db.prepare('DELETE FROM sync_pruned WHERE manuscript_id = ?').run(item.id);
  }

  recordManuscriptDelete(db: DatabaseSync, id: string, nowMs = this.nowSyncMs()): void {
    const config = this.syncConfig;
    const clock = this.hlcClock;
    if (!config || !clock) return;
    const existing = this.readSyncEntryRow(db, 'manuscript', id);
    this.writeSyncEntryRow(db, {
      collection: 'manuscript',
      recordKey: id,
      localId: id,
      versionHlc: clock.tick(),
      originDeviceId: config.deviceId,
      deleted: true,
      deletedAtMs: nowMs,
      updatedAtMs: nowMs,
      meta: existing?.meta ?? {},
    });
  }

  recordManuscriptPrune(db: DatabaseSync, id: string, nowMs = this.nowSyncMs()): void {
    if (!this.syncConfig || !this.hlcClock) return;
    const existing = this.readSyncEntryRow(db, 'manuscript', id);
    // Retention pruning is strictly local; never propagate a global deletion tombstone.
    db.prepare('INSERT OR REPLACE INTO sync_pruned (manuscript_id, pruned_at_ms, pruned_version_hlc) VALUES (?, ?, ?)')
      .run(id, nowMs, existing?.versionHlc ?? null);
    db.prepare("DELETE FROM sync_entries WHERE collection = 'manuscript' AND record_key = ?").run(id);
    db.prepare("DELETE FROM sync_hub_acked WHERE collection = 'manuscript' AND record_key = ?").run(id);
  }

  recordTermUpsert(
    db: DatabaseSync,
    entry: Term,
    index: number,
    oldEntry: Term | undefined,
    activeTermKeys: Set<string>,
    nowMs = this.nowSyncMs(),
  ): void {
    const config = this.syncConfig;
    const clock = this.hlcClock;
    if (!config || !clock) return;
    const oldIdKey = oldEntry ? this.lexiconIdentityKey(oldEntry) : '';
    const newIdKey = this.lexiconIdentityKey(entry);
    if (oldEntry && oldIdKey && newIdKey && oldIdKey !== newIdKey && !activeTermKeys.has(oldIdKey)) {
      const oldRk = computeLexiconRecordKey(config.keyMacKey, oldEntry.term, oldEntry.group);
      const oldMeta = this.readSyncEntryRow(db, 'lexicon', oldRk)?.meta ?? {};
      this.writeSyncEntryRow(db, {
        collection: 'lexicon',
        recordKey: oldRk,
        localId: null,
        versionHlc: clock.tick(),
        originDeviceId: config.deviceId,
        deleted: true,
        deletedAtMs: nowMs,
        updatedAtMs: nowMs,
        meta: oldMeta,
      });
    }
    if (!newIdKey) return;

    const rk = computeLexiconRecordKey(config.keyMacKey, entry.term, entry.group);
    const existing = this.readSyncEntryRow(db, 'lexicon', rk);
    const isRenameOrRevive = !oldEntry || oldIdKey !== newIdKey || Boolean(existing?.deleted);
    const meta: Record<string, unknown> = existing?.deleted
      ? (existing.meta.unknownFields ? { unknownFields: existing.meta.unknownFields } : {})
      : { ...(existing?.meta ?? {}) };
    const deviceCounts = isRenameOrRevive
      ? (entry.matchCount ? { [config.deviceId]: entry.matchCount } : {})
      : { ...(meta.deviceCounts as Record<string, number> | undefined) };
    if (!isRenameOrRevive && oldEntry) {
      const prevKnownTotal = oldEntry.matchCount ?? 0;
      const currentTotal = entry.matchCount ?? 0;
      const delta = currentTotal - prevKnownTotal;
      if (delta !== 0) {
        deviceCounts[config.deviceId] = Math.max(0, (deviceCounts[config.deviceId] ?? 0) + delta);
      }
    }
    meta.deviceCounts = deviceCounts;

    const removedSet = isRenameOrRevive
      ? new Set<string>()
      : new Set<string>(Array.isArray(meta.removedAliases) ? meta.removedAliases.map(String) : []);
    const currentAliases = new Set((entry.aliases ?? []).map(a => termKey(a)).filter(Boolean));
    if (!isRenameOrRevive && oldEntry) {
      for (const prevAlias of oldEntry.aliases ?? []) {
        const ak = termKey(prevAlias);
        if (ak && !currentAliases.has(ak)) removedSet.add(ak);
      }
    }
    for (const ak of currentAliases) removedSet.delete(ak);
    meta.removedAliases = [...removedSet].sort();
    meta.positionHint = index;

    const versionHlc = clock.tick();
    const intentChanged = isRenameOrRevive || !existing?.meta.intentHlc || this.lexiconIntentChanged(oldEntry, entry);
    meta.intentHlc = intentChanged ? versionHlc : existing!.meta.intentHlc;

    this.writeSyncEntryRow(db, {
      collection: 'lexicon',
      recordKey: rk,
      localId: entry.id,
      versionHlc,
      originDeviceId: config.deviceId,
      deleted: false,
      deletedAtMs: null,
      updatedAtMs: nowMs,
      meta,
    });
  }

  recordTermDelete(db: DatabaseSync, oldEntry: Term, activeTermKeys: Set<string>, nowMs = this.nowSyncMs()): void {
    const config = this.syncConfig;
    const clock = this.hlcClock;
    if (!config || !clock) return;
    const oldIdKey = this.lexiconIdentityKey(oldEntry);
    if (!oldIdKey || activeTermKeys.has(oldIdKey)) return;
    const oldRk = computeLexiconRecordKey(config.keyMacKey, oldEntry.term, oldEntry.group);
    const existing = this.readSyncEntryRow(db, 'lexicon', oldRk);
    this.writeSyncEntryRow(db, {
      collection: 'lexicon',
      recordKey: oldRk,
      localId: null,
      versionHlc: clock.tick(),
      originDeviceId: config.deviceId,
      deleted: true,
      deletedAtMs: nowMs,
      updatedAtMs: nowMs,
      meta: existing?.meta ?? {},
    });
  }

  configureSync(config: StoreSyncConfig | null, library: Library): void {
    this.syncConfig = config;
    if (!config) {
      this.hlcClock = null;
      return;
    }
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const storedVaultRow = db.prepare("SELECT value FROM sync_state WHERE key = 'vault_id'").get();
      const storedVaultId = storedVaultRow ? String(storedVaultRow.value) : '';
      if (storedVaultId && storedVaultId !== config.vaultId) {
        db.exec('DELETE FROM sync_entries');
        db.exec('DELETE FROM sync_hub_cursors');
        db.exec('DELETE FROM sync_hub_acked');
        db.exec('DELETE FROM sync_pruned');
        db.exec("DELETE FROM sync_state WHERE key IN ('hlc_last_ms', 'hlc_counter')");
      }
      db.prepare("INSERT INTO sync_state (key, value) VALUES ('vault_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(config.vaultId);

      const lastMsRow = db.prepare("SELECT value FROM sync_state WHERE key = 'hlc_last_ms'").get();
      const counterRow = db.prepare("SELECT value FROM sync_state WHERE key = 'hlc_counter'").get();
      const clock = new HlcClock(
        config.deviceId,
        {
          lastMs: lastMsRow ? Number(lastMsRow.value) : 0,
          counter: counterRow ? Number(counterRow.value) : 0,
        },
        config.nowFn,
      );
      this.hlcClock = clock;
      const nowMs = this.nowSyncMs();

      for (const item of library.manuscripts) {
        if (!this.readSyncEntryRow(db, 'manuscript', item.id)) {
          const att = db.prepare('SELECT audio_opus, screenshot_image FROM manuscripts WHERE id = ?').get(item.id);
          const meta: Record<string, unknown> = { sourceDeviceId: config.deviceId };
          if (att?.audio_opus instanceof Uint8Array && att.audio_opus.byteLength) {
            meta.audioBlob = this.buildBlobRef(config.keyMacKey, att.audio_opus, this.detectAudioFormat(att.audio_opus));
          }
          if (att?.screenshot_image instanceof Uint8Array && att.screenshot_image.byteLength) {
            meta.screenshotBlob = this.buildBlobRef(config.keyMacKey, att.screenshot_image, this.detectImageFormat(att.screenshot_image));
          }
          this.writeSyncEntryRow(db, {
            collection: 'manuscript',
            recordKey: item.id,
            localId: item.id,
            versionHlc: clock.tick(),
            originDeviceId: config.deviceId,
            deleted: false,
            deletedAtMs: null,
            updatedAtMs: nowMs,
            meta,
          });
        }
      }

      library.lexicon.forEach((entry, index) => {
        if (!termKey(entry.term)) return;
        const rk = computeLexiconRecordKey(config.keyMacKey, entry.term, entry.group);
        if (!this.readSyncEntryRow(db, 'lexicon', rk)) {
          const versionHlc = clock.tick();
          this.writeSyncEntryRow(db, {
            collection: 'lexicon',
            recordKey: rk,
            localId: entry.id,
            versionHlc,
            originDeviceId: config.deviceId,
            deleted: false,
            deletedAtMs: null,
            updatedAtMs: nowMs,
            meta: {
              intentHlc: versionHlc,
              deviceCounts: entry.matchCount ? { [config.deviceId]: entry.matchCount } : {},
              removedAliases: [],
              positionHint: index,
            },
          });
        }
      });

      this.saveHlcState(db, clock);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  resetSyncMetadata(): void {
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM sync_entries');
      db.exec('DELETE FROM sync_hub_cursors');
      db.exec('DELETE FROM sync_hub_acked');
      db.exec('DELETE FROM sync_pruned');
      db.exec('DELETE FROM sync_state');
      db.exec('COMMIT');
      this.syncConfig = null;
      this.hlcClock = null;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  getHubCursor(hubInstanceId: string): SyncHubCursorRow {
    const row = this.requireDb()
      .prepare('SELECT hub_instance_id, last_pulled_seq, last_sync_at_ms FROM sync_hub_cursors WHERE hub_instance_id = ?')
      .get(hubInstanceId);
    if (!row) return { hubInstanceId, lastPulledSeq: 0, lastSyncAtMs: null };
    return {
      hubInstanceId: String(row.hub_instance_id),
      lastPulledSeq: Number(row.last_pulled_seq),
      lastSyncAtMs: row.last_sync_at_ms === null ? null : Number(row.last_sync_at_ms),
    };
  }

  listHubCursors(): SyncHubCursorRow[] {
    return this.requireDb()
      .prepare('SELECT hub_instance_id, last_pulled_seq, last_sync_at_ms FROM sync_hub_cursors')
      .all()
      .map(row => ({
        hubInstanceId: String(row.hub_instance_id),
        lastPulledSeq: Number(row.last_pulled_seq),
        lastSyncAtMs: row.last_sync_at_ms === null ? null : Number(row.last_sync_at_ms),
      }));
  }

  getSyncEntry(collection: SyncCollection, recordKey: string): SyncEntryRow | undefined {
    return this.readSyncEntryRow(this.requireDb(), collection, recordKey);
  }

  updateManuscriptBlobRefs(
    id: string,
    refs: { audioBlob?: Record<string, unknown> | null; screenshotBlob?: Record<string, unknown> | null },
  ): void {
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.readSyncEntryRow(db, 'manuscript', id);
      if (existing) {
        const meta: Record<string, unknown> = { ...existing.meta };
        const prevAudio = JSON.stringify(existing.meta.audioBlob ?? null);
        const prevShot = JSON.stringify(existing.meta.screenshotBlob ?? null);
        if (refs.audioBlob !== undefined) meta.audioBlob = refs.audioBlob;
        if (refs.screenshotBlob !== undefined) meta.screenshotBlob = refs.screenshotBlob;
        const nextAudio = JSON.stringify(meta.audioBlob ?? null);
        const nextShot = JSON.stringify(meta.screenshotBlob ?? null);
        if (prevAudio !== nextAudio || prevShot !== nextShot) {
          const clock = this.hlcClock;
          this.writeSyncEntryRow(db, {
            ...existing,
            versionHlc: clock ? clock.tick() : existing.versionHlc,
            originDeviceId: this.syncConfig?.deviceId ?? existing.originDeviceId,
            updatedAtMs: this.nowSyncMs(),
            meta,
          });
          if (clock) this.saveHlcState(db, clock);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  getPendingSyncEntries(hubInstanceId: string, limit = 200): SyncEntryRow[] {
    const rows = this.requireDb().prepare(`
      SELECT e.collection, e.record_key, e.local_id, e.version_hlc, e.origin_device_id, e.deleted, e.deleted_at_ms, e.updated_at_ms, e.meta_json
      FROM sync_entries e
      LEFT JOIN sync_hub_acked a
        ON a.hub_instance_id = ? AND a.collection = e.collection AND a.record_key = e.record_key
      WHERE a.acked_hlc IS NULL OR a.acked_hlc < e.version_hlc
      ORDER BY e.version_hlc ASC
      LIMIT ?
    `).all(hubInstanceId, Math.max(1, Math.min(500, Math.floor(limit))));
    return rows.map(row => {
      let meta: Record<string, unknown> = {};
      try { meta = JSON.parse(String(row.meta_json || '{}')) as Record<string, unknown>; } catch { meta = {}; }
      return {
        collection: row.collection as SyncCollection,
        recordKey: String(row.record_key),
        localId: row.local_id === null ? null : String(row.local_id),
        versionHlc: String(row.version_hlc),
        originDeviceId: String(row.origin_device_id),
        deleted: Number(row.deleted) === 1,
        deletedAtMs: row.deleted_at_ms === null ? null : Number(row.deleted_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
        meta,
      };
    });
  }

  markHubAckedInTx(db: DatabaseSync, hubInstanceId: string, collection: SyncCollection, recordKey: string, versionHlc: string): void {
    db.prepare(`
      INSERT INTO sync_hub_acked (hub_instance_id, collection, record_key, acked_hlc)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(hub_instance_id, collection, record_key) DO UPDATE SET
        acked_hlc = CASE WHEN excluded.acked_hlc > sync_hub_acked.acked_hlc THEN excluded.acked_hlc ELSE sync_hub_acked.acked_hlc END
    `).run(hubInstanceId, collection, recordKey, versionHlc);
  }

  markHubAcked(hubInstanceId: string, acks: { collection: SyncCollection; recordKey: string; versionHlc: string }[]): void {
    if (!acks.length) return;
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of acks) {
        this.markHubAckedInTx(db, hubInstanceId, item.collection, item.recordKey, item.versionHlc);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  setHubCursorInTx(db: DatabaseSync, hubInstanceId: string, seq: number, syncedAtMs: number): void {
    db.prepare(`
      INSERT INTO sync_hub_cursors (hub_instance_id, last_pulled_seq, last_sync_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(hub_instance_id) DO UPDATE SET
        last_pulled_seq = excluded.last_pulled_seq,
        last_sync_at_ms = excluded.last_sync_at_ms
    `).run(hubInstanceId, Math.max(0, Math.floor(seq)), syncedAtMs);
  }

  setHubCursor(hubInstanceId: string, seq: number, syncedAtMs: number): void {
    this.setHubCursorInTx(this.requireDb(), hubInstanceId, seq, syncedAtMs);
  }

  gcExpiredTombstones(maxAgeMs = 90 * 86_400 * 1000, nowMs = this.nowSyncMs()): number {
    const db = this.requireDb();
    const cutoff = nowMs - maxAgeMs;
    db.exec('BEGIN IMMEDIATE');
    try {
      const expired = db.prepare('SELECT collection, record_key FROM sync_entries WHERE deleted = 1 AND deleted_at_ms IS NOT NULL AND deleted_at_ms < ?').all(cutoff);
      const delEntry = db.prepare('DELETE FROM sync_entries WHERE collection = ? AND record_key = ?');
      const delAck = db.prepare('DELETE FROM sync_hub_acked WHERE collection = ? AND record_key = ?');
      for (const row of expired) {
        delEntry.run(row.collection, row.record_key);
        delAck.run(row.collection, row.record_key);
      }
      db.exec('COMMIT');
      return expired.length;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }
}
