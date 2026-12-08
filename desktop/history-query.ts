import type { DatabaseSync } from 'node:sqlite';
import { termKey } from './hotwords';
import {
  APP_CATEGORIES,
  APP_CATEGORY_KEYS,
  characterCount,
  cocoaToMs,
  inferAppCategoryFromKey,
  localDayDate,
  localDayKey,
  ManuscriptAttachments,
  msToCocoa,
  normalizeAppKey,
  RenderedScreenshot,
  ScreenshotCrop,
  ScreenshotDetail,
  Settings,
  shiftLocalDay,
} from './shared';
import { STATISTICS_START } from './store-usage';

const MAX_OVERVIEW_DAYS = 31;
const MAX_LEXICON_EXPANSION = 8;
const ALL_KNOWN_CATEGORY_KEYS = Object.values(APP_CATEGORY_KEYS).flat();

export type HistoryQueryErrorCode =
  | 'STORE_UNAVAILABLE'
  | 'INVALID_PARAMS'
  | 'NOT_FOUND'
  | 'APP_EXCLUDED'
  | 'SCREENSHOT_ACCESS_DISABLED'
  | 'NO_SCREENSHOT'
  | 'REMOTE_BLOB_UNAVAILABLE'
  | 'IMAGE_RENDER_FAILED';

export class HistoryQueryError extends Error {
  constructor(readonly code: HistoryQueryErrorCode, message: string) {
    super(message);
    this.name = 'HistoryQueryError';
  }
}

export interface HistoryQueryDeps {
  getDb: () => DatabaseSync | undefined;
  getSettings: () => Settings;
  getSyncInfo: () => { enabled: boolean; knownHubsCount: number; lastSyncAtMs?: number };
  getLibraryVersion?: () => number;
  fetchRemoteAttachments?: (id: string) => Promise<ManuscriptAttachments>;
  renderScreenshot: (raw: Uint8Array, opts: { detail: ScreenshotDetail; crop?: ScreenshotCrop }) => Promise<RenderedScreenshot>;
  now?: () => Date;
}

interface SummaryRow {
  id: string;
  date: number;
  seconds: number;
  application: string;
  app_key: string | null;
  app_category: string | null;
  text: string;
  asr_results: string;
  polished: number;
  user_edited: number;
  has_audio: number;
  screenshot_cached: number;
  remote_blob_available: number;
  source_device: string | null;
}

interface DetailRow extends SummaryRow {
  original: string;
  delivery_note: string | null;
  audio_warning: string | null;
  screenshot_blob_meta: string | null;
}

const SYNC_JOIN = `LEFT JOIN sync_entries se ON se.collection = 'manuscript' AND se.record_key = m.id AND se.deleted = 0`;
const HAS_SHOT_EXPR = `(length(m.screenshot_image) > 0 OR json_extract(se.meta_json, '$.screenshotBlob.blob_id') IS NOT NULL)`;
const SUMMARY_COLS = `
  m.id, m.date, m.seconds, m.application, m.app_key, m.app_category,
  m.text, m.asr_results, m.polished, m.user_edited,
  CASE WHEN length(m.audio_opus) > 0 THEN 1 ELSE 0 END AS has_audio,
  CASE WHEN length(m.screenshot_image) > 0 THEN 1 ELSE 0 END AS screenshot_cached,
  CASE WHEN json_extract(se.meta_json, '$.screenshotBlob.blob_id') IS NOT NULL THEN 1 ELSE 0 END AS remote_blob_available,
  json_extract(se.meta_json, '$.sourceDeviceId') AS source_device
`;
const DETAIL_COLS = `${SUMMARY_COLS}, m.original, m.delivery_note, m.audio_warning, json_extract(se.meta_json, '$.screenshotBlob') AS screenshot_blob_meta`;
const OVERVIEW_COLS = `
  m.id, m.date, m.seconds, m.application, m.app_key, m.app_category, m.text,
  ${HAS_SHOT_EXPR} AS has_screenshot,
  json_extract(se.meta_json, '$.sourceDeviceId') AS source_device
`;

/** Formats a Unix millisecond timestamp as an ISO-8601 string in the local timezone. */
export function formatLocalIso(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const tz = `${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${tz}`;
}

/** Escapes user search text into a double-quoted FTS5 trigram literal. */
export const escapeFtsTrigramQuery = (term: string): string => `"${term.replace(/"/g, '""')}"`;
const escapeLike = (term: string): string => term.replace(/[\\%_]/g, ch => `\\${ch}`);

function safeLocalDayDate(day: string): Date {
  try {
    return localDayDate(day);
  } catch (error) {
    throw new HistoryQueryError('INVALID_PARAMS', (error as Error).message);
  }
}

function parseBoundary(raw: string, bound: 'start' | 'end', now: Date, dayGranularityOnly = false): number {
  const value = raw.trim();
  const today = localDayKey(now);
  if (value === 'today') return safeLocalDayDate(bound === 'start' ? today : shiftLocalDay(today, 1)).getTime();
  if (value === 'yesterday') return safeLocalDayDate(bound === 'start' ? shiftLocalDay(today, -1) : today).getTime();
  if (value === 'last_24h') return bound === 'start' ? now.getTime() - 86_400_000 : now.getTime();
  if (value === 'last_7d') return safeLocalDayDate(bound === 'start' ? shiftLocalDay(today, -6) : shiftLocalDay(today, 1)).getTime();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return safeLocalDayDate(bound === 'start' ? value : shiftLocalDay(value, 1)).getTime();
  }
  if (dayGranularityOnly) {
    throw new HistoryQueryError('INVALID_PARAMS', `概览日期仅支持 today / yesterday / last_24h / last_7d / YYYY-MM-DD: ${raw}`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new HistoryQueryError('INVALID_PARAMS', `无效的时间边界: ${raw}`);
  // Inclusive upper bound for ISO timestamps: cover the whole second when fractional ms are omitted.
  if (bound === 'end') return parsed + (/\.\d+/.test(value) ? 1 : 1000);
  return parsed;
}

/** Resolves flexible relative/ISO/day bounds into Unix ms & Cocoa epoch intervals. */
export function resolveTimeRange(
  params: { date?: string; start_date?: string; end_date?: string; from?: string; to?: string },
  now: Date,
  options: { defaultToToday?: boolean; dayGranularityOnly?: boolean } = {},
): { startMs?: number; endMs?: number; startCocoa?: number; endCocoa?: number } {
  const dayOnly = Boolean(options.dayGranularityOnly);
  let startMs: number | undefined;
  let endMs: number | undefined;

  if (params.date !== undefined) {
    if (params.start_date !== undefined || params.end_date !== undefined || params.from !== undefined || params.to !== undefined) {
      throw new HistoryQueryError('INVALID_PARAMS', 'date 不能与 start_date/end_date/from/to 同时使用。');
    }
    startMs = parseBoundary(params.date, 'start', now, dayOnly);
    endMs = parseBoundary(params.date, 'end', now, dayOnly);
  } else if (params.start_date !== undefined || params.end_date !== undefined) {
    startMs = parseBoundary(params.start_date ?? params.end_date!, 'start', now, dayOnly);
    endMs = parseBoundary(params.end_date ?? params.start_date!, 'end', now, dayOnly);
  } else if (params.from !== undefined || params.to !== undefined) {
    if (params.from !== undefined) startMs = parseBoundary(params.from, 'start', now, dayOnly);
    if (params.to !== undefined) endMs = parseBoundary(params.to, 'end', now, dayOnly);
  } else if (options.defaultToToday) {
    const today = localDayKey(now);
    startMs = safeLocalDayDate(today).getTime();
    endMs = safeLocalDayDate(shiftLocalDay(today, 1)).getTime();
  }

  if (startMs !== undefined && endMs !== undefined && startMs > endMs) {
    throw new HistoryQueryError('INVALID_PARAMS', '起始时间不能晚于结束时间。');
  }
  return {
    startMs,
    endMs,
    startCocoa: startMs === undefined ? undefined : msToCocoa(startMs),
    endCocoa: endMs === undefined ? undefined : msToCocoa(endMs),
  };
}

function buildExclusionSql(excluded: readonly string[], keyExpr: string, nameExpr: string): { sql: string; params: string[] } {
  if (!excluded.length) return { sql: '', params: [] };
  const placeholders = excluded.map(() => '?').join(', ');
  return {
    sql: `(trim(lower(coalesce(${keyExpr}, ''))) NOT IN (${placeholders}) AND trim(lower(coalesce(${nameExpr}, ''))) NOT IN (${placeholders}))`,
    params: [...excluded, ...excluded],
  };
}

function isExcludedApp(excluded: readonly string[], appKey?: string | null, appName?: string | null): boolean {
  if (!excluded.length) return false;
  const k = (appKey ?? '').trim().toLowerCase();
  const n = (appName ?? '').trim().toLowerCase();
  return (k !== '' && excluded.includes(k)) || (n !== '' && excluded.includes(n));
}

function buildCategorySql(category?: string): { sql: string; params: string[] } {
  if (!category?.trim()) return { sql: '', params: [] };
  const cat = category.trim().toLowerCase();
  if (!(APP_CATEGORIES as readonly string[]).includes(cat)) {
    throw new HistoryQueryError('INVALID_PARAMS', `不支持的应用分类: ${category}`);
  }
  if (cat === 'general') {
    if (!ALL_KNOWN_CATEGORY_KEYS.length) return { sql: "(m.app_category = 'general' OR m.app_category IS NULL)", params: [] };
    const ph = ALL_KNOWN_CATEGORY_KEYS.map(() => '?').join(', ');
    return {
      sql: `(lower(m.app_category) = 'general' OR (m.app_category IS NULL AND lower(coalesce(m.app_key, '')) NOT IN (${ph})))`,
      params: [...ALL_KNOWN_CATEGORY_KEYS],
    };
  }
  const keys = APP_CATEGORY_KEYS[cat] ?? [];
  if (!keys.length) return { sql: 'lower(m.app_category) = ?', params: [cat] };
  const ph = keys.map(() => '?').join(', ');
  return {
    sql: `(lower(m.app_category) = ? OR (m.app_category IS NULL AND lower(coalesce(m.app_key, '')) IN (${ph})))`,
    params: [cat, ...keys],
  };
}

function parseAsr(raw: string) {
  try {
    const parsed = JSON.parse(raw || '[]');
    if (Array.isArray(parsed)) return parsed as Array<{ engine_name: string; transcript: string; language?: string | null; language_source?: string }>;
  } catch { /* Ignore malformed ASR JSON. */ }
  return [];
}

function truncateText(text: string, maxChars: number): { preview: string; truncated: boolean } {
  const chars = [...text];
  return chars.length <= maxChars ? { preview: text, truncated: false } : { preview: chars.slice(0, maxChars).join('') + '…', truncated: true };
}

function toSummary(row: SummaryRow, maxTextChars: number) {
  const asr = parseAsr(row.asr_results);
  const appKey = normalizeAppKey(row.app_key) ?? null;
  const appCategory = row.app_category ?? inferAppCategoryFromKey(appKey ?? undefined) ?? null;
  const { preview, truncated } = truncateText(row.text, maxTextChars);
  const cached = Number(row.screenshot_cached) === 1;
  const remote = Number(row.remote_blob_available) === 1;
  return {
    id: row.id,
    occurred_at_local: formatLocalIso(cocoaToMs(Number(row.date))),
    application: row.application,
    app_key: appKey,
    app_category: appCategory,
    source_device: row.source_device ?? null,
    seconds: Number(row.seconds),
    char_count: characterCount(row.text),
    text_preview: preview,
    truncated,
    polished: Number(row.polished) === 1,
    user_edited: Number(row.user_edited) === 1,
    languages: [...new Set(asr.map(r => (typeof r?.language === 'string' ? r.language : '')).filter(Boolean))],
    has_audio: Number(row.has_audio) === 1,
    has_screenshot: cached || remote,
    screenshot_cached: cached,
    remote_blob_available: remote,
  };
}

function buildSnippet(text: string, terms: readonly string[]): string {
  if (!text) return '';
  const codePoints = [...text];
  const cpTerms = terms.map(t => t.toLowerCase());
  const lowerChars = codePoints.map(ch => ch.toLowerCase()).join('');
  let charPos = -1;
  let matchLen = 0;
  for (const tl of cpTerms) {
    const idx = lowerChars.indexOf(tl);
    if (idx !== -1) {
      const cpIdx = [...lowerChars.slice(0, idx)].length;
      if (charPos === -1 || cpIdx < charPos) {
        charPos = cpIdx;
        matchLen = [...tl].length;
      }
    }
  }
  if (charPos === -1) return truncateText(text, 180).preview;
  const start = Math.max(0, charPos - 60);
  const end = Math.min(codePoints.length, charPos + matchLen + 100);
  return `${start > 0 ? '…' : ''}${codePoints.slice(start, end).join('')}${end < codePoints.length ? '…' : ''}`;
}

/** Clusters chronologically ordered overview rows into continuous app/time work sessions. */
export function clusterSessions(
  rowsAsc: ReadonlyArray<{
    id: string;
    date: number;
    application: string;
    app_key: string | null;
    app_category: string | null;
    source_device: string | null;
    text: string;
    has_screenshot: number;
  }>,
  gapMinutes = 10,
) {
  if (!rowsAsc.length) return [];
  const gapMs = Math.max(1, gapMinutes) * 60_000;
  const sessions: Array<{
    start_at_local: string;
    end_at_local: string;
    application: string;
    app_key: string | null;
    app_category: string | null;
    source_device: string | null;
    input_count: number;
    chars: number;
    screenshot_ids: string[];
    preview: string;
  }> = [];
  let bucket: typeof rowsAsc[number][] = [];

  const flush = () => {
    if (!bucket.length) return;
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    const firstKey = normalizeAppKey(first.app_key) ?? null;
    const texts = bucket.map(r => r.text.trim()).filter(Boolean);
    const previewRaw = texts.length <= 2 ? texts.join(' / ') : `${texts[0]} … ${texts[texts.length - 1]}`;
    sessions.push({
      start_at_local: formatLocalIso(cocoaToMs(first.date)),
      end_at_local: formatLocalIso(cocoaToMs(last.date)),
      application: first.application,
      app_key: firstKey,
      app_category: first.app_category ?? inferAppCategoryFromKey(firstKey ?? undefined) ?? null,
      source_device: first.source_device ?? null,
      input_count: bucket.length,
      chars: bucket.reduce((sum, r) => sum + characterCount(r.text), 0),
      screenshot_ids: bucket.filter(r => Number(r.has_screenshot) === 1).map(r => r.id),
      preview: truncateText(previewRaw, 220).preview,
    });
    bucket = [];
  };

  for (const row of rowsAsc) {
    const prev = bucket[bucket.length - 1];
    const prevKey = prev ? normalizeAppKey(prev.app_key) : undefined;
    const rowKey = normalizeAppKey(row.app_key);
    const sameApp = prev && (
      prevKey && rowKey
        ? prevKey === rowKey
        : prev.application.trim().toLowerCase() === row.application.trim().toLowerCase()
    );
    const withinGap = prev && (cocoaToMs(row.date) - cocoaToMs(prev.date)) <= gapMs;
    if (!prev || (sameApp && withinGap)) bucket.push(row);
    else { flush(); bucket.push(row); }
  }
  flush();
  return sessions;
}

function decodeCursor(cursor?: string): { d: number; i: string } | undefined {
  if (cursor === undefined) return undefined;
  if (!cursor) throw new HistoryQueryError('INVALID_PARAMS', '分页游标 cursor 无效。');
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { d?: unknown; i?: unknown };
    if (typeof parsed.d === 'number' && Number.isFinite(parsed.d) && typeof parsed.i === 'string' && parsed.i) {
      return { d: parsed.d, i: parsed.i };
    }
  } catch { /* Invalid cursor. */ }
  throw new HistoryQueryError('INVALID_PARAMS', '分页游标 cursor 无效。');
}

function decodeOffsetCursor(cursor?: string): number {
  if (cursor === undefined) return 0;
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8').trim();
  if (!/^\d+$/.test(decoded)) throw new HistoryQueryError('INVALID_PARAMS', '分页游标 cursor 无效。');
  const offset = Number(decoded);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HistoryQueryError('INVALID_PARAMS', '分页游标 cursor 无效。');
  return offset;
}

/** Deep domain service encapsulating all read-only Yanmo history queries, privacy exclusion, and screenshot rendering. */
export class HistoryQueryService {
  private knownAppsCache?: { key: string; atMs: number; apps: Array<{ appKey?: string; application: string; count: number }> };

  constructor(private readonly deps: HistoryQueryDeps) {}

  private requireDb(): DatabaseSync {
    const db = this.deps.getDb();
    if (!db) throw new HistoryQueryError('STORE_UNAVAILABLE', '言墨本地数据库当前不可用。');
    return db;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** Expands configured exclusions across known (app_key <-> application) pairs so legacy NULL-key & cross-device rows stay hidden. */
  private resolveExclusionSet(db: DatabaseSync): { configuredCount: number; expanded: string[] } {
    const raw = this.deps.getSettings().mcp.excludedApps;
    const base = [...new Set(raw.map(s => s.trim().toLowerCase()).filter(Boolean))];
    if (!base.length) return { configuredCount: 0, expanded: [] };

    const set = new Set<string>(base);
    const pairs = [
      ...(db.prepare('SELECT DISTINCT app_key, application AS app_name FROM manuscripts').all() as Array<{ app_key: string | null; app_name: string }>),
      ...(db.prepare('SELECT DISTINCT app_key, app_name FROM app_input_events').all() as Array<{ app_key: string | null; app_name: string }>),
    ].map(p => ({
      rawKey: p.app_key ? String(p.app_key).trim().toLowerCase() : '',
      cleanKey: normalizeAppKey(p.app_key)?.toLowerCase() ?? '',
      name: String(p.app_name || '').trim().toLowerCase(),
    }));

    for (let pass = 0; pass < 2; pass++) {
      let changed = false;
      for (const p of pairs) {
        const hit = (p.rawKey && set.has(p.rawKey)) || (p.cleanKey && set.has(p.cleanKey)) || (p.name && set.has(p.name));
        if (!hit) continue;
        for (const v of [p.rawKey, p.cleanKey, p.name, p.name ? `name:${p.name}` : '']) {
          if (v && !set.has(v)) { set.add(v); changed = true; }
        }
      }
      if (!changed) break;
    }
    return { configuredCount: base.length, expanded: [...set] };
  }

  private buildWhere(
    opts: { startCocoa?: number; endCocoa?: number; app?: string; category?: string; source_device?: string; has_screenshot?: boolean; user_edited_only?: boolean },
    excluded: readonly string[],
  ): { whereSql: string; clauses: string[]; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    const excl = buildExclusionSql(excluded, 'm.app_key', 'm.application');
    if (excl.sql) { clauses.push(excl.sql); params.push(...excl.params); }
    if (opts.startCocoa !== undefined) { clauses.push('m.date >= ?'); params.push(opts.startCocoa); }
    if (opts.endCocoa !== undefined) { clauses.push('m.date < ?'); params.push(opts.endCocoa); }
    if (opts.app?.trim()) {
      const target = opts.app.trim().toLowerCase();
      clauses.push("(lower(coalesce(m.app_key, '')) = ? OR lower(m.application) LIKE ? ESCAPE '\\')");
      params.push(target, `%${escapeLike(target)}%`);
    }
    const catSql = buildCategorySql(opts.category);
    if (catSql.sql) { clauses.push(catSql.sql); params.push(...catSql.params); }
    if (opts.source_device?.trim()) {
      clauses.push("json_extract(se.meta_json, '$.sourceDeviceId') = ?");
      params.push(opts.source_device.trim());
    }
    if (opts.has_screenshot === true) clauses.push(HAS_SHOT_EXPR);
    else if (opts.has_screenshot === false) clauses.push(`NOT ${HAS_SHOT_EXPR}`);
    if (opts.user_edited_only) clauses.push('m.user_edited = 1');

    return { whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', clauses, params };
  }

  getStatus() {
    const db = this.requireDb();
    const settings = this.deps.getSettings();
    const { configuredCount, expanded } = this.resolveExclusionSet(db);
    const now = this.now();
    const today = localDayKey(now);
    const todayStart = msToCocoa(safeLocalDayDate(today).getTime());
    const todayEnd = msToCocoa(safeLocalDayDate(shiftLocalDay(today, 1)).getTime());

    const excl = buildExclusionSql(expanded, 'm.app_key', 'm.application');
    const agg = db.prepare(`
      SELECT count(*) AS total,
        sum(CASE WHEN m.date >= ? AND m.date < ? THEN 1 ELSE 0 END) AS today_count,
        min(m.date) AS earliest_date, max(m.date) AS latest_date,
        sum(CASE WHEN ${HAS_SHOT_EXPR} THEN 1 ELSE 0 END) AS with_screenshot
      FROM manuscripts m ${SYNC_JOIN}
      ${excl.sql ? `WHERE ${excl.sql}` : ''}
    `).get(todayStart, todayEnd, ...excl.params) as Record<string, unknown>;

    const statsRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(STATISTICS_START) as { value?: unknown } | undefined;
    const statsMs = statsRow?.value ? Number(statsRow.value) : null;
    const syncInfo = this.deps.getSyncInfo();

    return {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local',
      local_today: today,
      keep_history: settings.keepHistory,
      save_screenshot: settings.saveRecordingScreenshot,
      retention_days: settings.retention,
      screenshot_access_enabled: settings.mcp.allowScreenshots,
      excluded_apps_count: configuredCount,
      manuscripts: {
        total: Number(agg.total ?? 0),
        today_count: Number(agg.today_count ?? 0),
        earliest_at_local: agg.earliest_date == null ? null : formatLocalIso(cocoaToMs(Number(agg.earliest_date))),
        latest_at_local: agg.latest_date == null ? null : formatLocalIso(cocoaToMs(Number(agg.latest_date))),
        with_screenshot: Number(agg.with_screenshot ?? 0),
      },
      usage_stats_since_local: statsMs && Number.isFinite(statsMs) ? formatLocalIso(statsMs) : null,
      sync: {
        enabled: syncInfo.enabled,
        known_hubs_count: syncInfo.knownHubsCount,
        last_sync_at_local: syncInfo.lastSyncAtMs ? formatLocalIso(syncInfo.lastSyncAtMs) : null,
      },
      capabilities: { fts: true, screenshot_ocr: false, remote_blob_fetch: Boolean(this.deps.fetchRemoteAttachments) },
    };
  }

  getActivityOverview(params: { date?: string; start_date?: string; end_date?: string; include_sessions?: boolean; session_gap_minutes?: number } = {}) {
    const db = this.requireDb();
    const range = resolveTimeRange(params, this.now(), { defaultToToday: true, dayGranularityOnly: true });
    if ((range.endMs! - range.startMs!) > MAX_OVERVIEW_DAYS * 86_400_000 + 3_600_000) {
      throw new HistoryQueryError('INVALID_PARAMS', `概览区间最多支持 ${MAX_OVERVIEW_DAYS} 天。`);
    }

    const { expanded } = this.resolveExclusionSet(db);
    const { whereSql, params: sqlParams } = this.buildWhere({ startCocoa: range.startCocoa, endCocoa: range.endCocoa }, expanded);
    const rows = db.prepare(`SELECT ${OVERVIEW_COLS} FROM manuscripts m ${SYNC_JOIN} ${whereSql} ORDER BY m.date ASC, m.id ASC`)
      .all(...sqlParams) as unknown as Array<{
        id: string; date: number; seconds: number; application: string; app_key: string | null;
        app_category: string | null; text: string; has_screenshot: number; source_device: string | null;
      }>;

    const usageExcl = buildExclusionSql(expanded, 'app_key', 'app_name');
    const usageRows = db.prepare(`
      SELECT app_key, max(app_name) AS app_name, sum(character_count) AS sent_chars
      FROM app_input_events
      WHERE occurred_at_ms >= ? AND occurred_at_ms < ? ${usageExcl.sql ? `AND ${usageExcl.sql}` : ''}
      GROUP BY app_key
    `).all(range.startMs!, range.endMs!, ...usageExcl.params) as Array<{ app_key: string; app_name: string; sent_chars: number }>;

    const byApp = new Map<string, {
      application: string; app_key: string | null; app_category: string | null;
      manuscript_count: number; manuscript_chars: number; usage_sent_chars: number;
      screenshot_count: number; first_at_local: string | null; last_at_local: string | null;
    }>();
    const byDevice: Record<string, number> = {};
    let totalChars = 0;
    let totalSeconds = 0;
    let totalShots = 0;

    for (const r of rows) {
      const chars = characterCount(r.text);
      const appKey = normalizeAppKey(r.app_key) ?? null;
      const appCat = r.app_category ?? inferAppCategoryFromKey(appKey ?? undefined) ?? null;
      const atLocal = formatLocalIso(cocoaToMs(r.date));
      const hasShot = Number(r.has_screenshot) === 1;
      totalChars += chars;
      totalSeconds += Number(r.seconds);
      if (hasShot) totalShots += 1;
      const dev = r.source_device || 'local';
      byDevice[dev] = (byDevice[dev] ?? 0) + 1;

      const mapKey = (appKey || `name:${r.application}`).toLowerCase();
      const prev = byApp.get(mapKey);
      if (prev) {
        prev.manuscript_count += 1;
        prev.manuscript_chars += chars;
        if (hasShot) prev.screenshot_count += 1;
        prev.last_at_local = atLocal;
      } else {
        byApp.set(mapKey, {
          application: r.application, app_key: appKey, app_category: appCat,
          manuscript_count: 1, manuscript_chars: chars, usage_sent_chars: 0,
          screenshot_count: hasShot ? 1 : 0, first_at_local: atLocal, last_at_local: atLocal,
        });
      }
    }

    let totalUsageChars = 0;
    for (const u of usageRows) {
      const sent = Number(u.sent_chars ?? 0);
      totalUsageChars += sent;
      const cleanKey = normalizeAppKey(u.app_key) ?? null;
      const mapKey = (cleanKey || `name:${u.app_name}`).toLowerCase();
      const prev = byApp.get(mapKey);
      if (prev) prev.usage_sent_chars += sent;
      else {
        byApp.set(mapKey, {
          application: u.app_name, app_key: cleanKey, app_category: inferAppCategoryFromKey(cleanKey ?? undefined) ?? null,
          manuscript_count: 0, manuscript_chars: 0, usage_sent_chars: sent,
          screenshot_count: 0, first_at_local: null, last_at_local: null,
        });
      }
    }

    const activeTerms = db.prepare(`
      SELECT term, app_group, match_count, last_matched_at FROM lexicon
      WHERE last_matched_at >= ? AND last_matched_at < ?
      ORDER BY last_matched_at DESC, match_count DESC LIMIT 30
    `).all(range.startMs!, range.endMs!).map(r => ({
      term: String(r.term),
      group: r.app_group ? String(r.app_group) : 'global',
      match_count: Number(r.match_count ?? 0),
      last_matched_at_local: formatLocalIso(Number(r.last_matched_at)),
    }));

    return {
      range: { start_local: formatLocalIso(range.startMs!), end_local: formatLocalIso(range.endMs!) },
      summary: {
        manuscript_count: rows.length,
        manuscript_chars: totalChars,
        usage_sent_chars: totalUsageChars,
        history_gap_detected: totalUsageChars > totalChars,
        total_audio_seconds: Math.round(totalSeconds * 10) / 10,
        screenshot_count: totalShots,
        by_device: byDevice,
      },
      by_app: [...byApp.values()].sort((a, b) => (b.manuscript_chars + b.usage_sent_chars) - (a.manuscript_chars + a.usage_sent_chars)),
      ...(params.include_sessions !== false ? { sessions: clusterSessions(rows, Math.min(120, Math.max(1, Number(params.session_gap_minutes ?? 10)))) } : {}),
      active_terms: activeTerms,
    };
  }

  listInputs(params: {
    from?: string; to?: string; app?: string; category?: string; source_device?: string;
    has_screenshot?: boolean; user_edited_only?: boolean; order?: 'asc' | 'desc';
    limit?: number; cursor?: string; max_text_chars?: number;
  } = {}) {
    const db = this.requireDb();
    const range = resolveTimeRange(params, this.now());
    const order = params.order === 'asc' ? 'asc' : 'desc';
    const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 30)));
    const maxTextChars = Math.min(4000, Math.max(0, Math.floor(params.max_text_chars ?? 240)));
    const cursor = decodeCursor(params.cursor);
    const { expanded } = this.resolveExclusionSet(db);

    const base = this.buildWhere({
      startCocoa: range.startCocoa, endCocoa: range.endCocoa,
      app: params.app, category: params.category, source_device: params.source_device,
      has_screenshot: params.has_screenshot, user_edited_only: params.user_edited_only,
    }, expanded);

    const totalMatched = Number((db.prepare(`SELECT count(*) AS n FROM manuscripts m ${SYNC_JOIN} ${base.whereSql}`).get(...base.params) as { n: number }).n);

    const pageClauses = [...base.clauses];
    const pageParams = [...base.params];
    if (cursor) {
      const op = order === 'asc' ? '>' : '<';
      pageClauses.push(`(m.date ${op} ? OR (m.date = ? AND m.id ${op} ?))`);
      pageParams.push(cursor.d, cursor.d, cursor.i);
    }
    const dir = order === 'asc' ? 'ASC' : 'DESC';
    const pageWhere = pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT ${SUMMARY_COLS} FROM manuscripts m ${SYNC_JOIN} ${pageWhere} ORDER BY m.date ${dir}, m.id ${dir} LIMIT ?`)
      .all(...pageParams, limit + 1) as unknown as SummaryRow[];

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      total_matched: totalMatched,
      items: page.map(r => toSummary(r, maxTextChars)),
      next_cursor: hasMore && last ? Buffer.from(JSON.stringify({ d: last.date, i: last.id }), 'utf8').toString('base64url') : null,
    };
  }

  searchInputs(params: {
    query: string; scope?: Array<'text' | 'original'>; expand_lexicon_aliases?: boolean;
    from?: string; to?: string; app?: string; category?: string; has_screenshot?: boolean;
    sort?: 'relevance' | 'newest' | 'oldest'; limit?: number; cursor?: string;
  }) {
    const queryText = params.query.trim();
    if (!queryText) throw new HistoryQueryError('INVALID_PARAMS', '搜索关键词 query 不能为空。');

    const db = this.requireDb();
    const range = resolveTimeRange(params, this.now());
    const scope = params.scope?.length ? [...new Set(params.scope)] : (['text'] as Array<'text' | 'original'>);
    if (scope.some(s => s !== 'text' && s !== 'original')) {
      throw new HistoryQueryError('INVALID_PARAMS', 'scope 仅支持 text 与 original。');
    }
    const sort = params.sort ?? 'relevance';
    const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));
    const offset = decodeOffsetCursor(params.cursor);

    const tokens = queryText.split(/\s+/).filter(Boolean);
    const tokenGroups = this.expandTokenGroups(db, tokens, params.expand_lexicon_aliases !== false);
    const allExpanded = [...new Set(tokenGroups.flat())];

    const { expanded } = this.resolveExclusionSet(db);
    const base = this.buildWhere({
      startCocoa: range.startCocoa, endCocoa: range.endCocoa,
      app: params.app, category: params.category, has_screenshot: params.has_screenshot,
    }, expanded);

    const searchClauses = [...base.clauses];
    const searchParams = [...base.params];
    const colExpr = scope.length === 2 ? '{text original}' : `{${scope[0]}}`;

    for (const group of tokenGroups) {
      if (group.every(t => [...t].length >= 3)) {
        const expr = `${colExpr} : (${group.map(escapeFtsTrigramQuery).join(' OR ')})`;
        searchClauses.push('m.rowid IN (SELECT rowid FROM manuscripts_fts WHERE manuscripts_fts MATCH ?)');
        searchParams.push(expr);
      } else {
        const orParts: string[] = [];
        for (const t of group) {
          const likeArg = `%${escapeLike(t.toLowerCase())}%`;
          for (const col of scope) {
            orParts.push(`lower(m.${col}) LIKE ? ESCAPE '\\'`);
            searchParams.push(likeArg);
          }
        }
        searchClauses.push(`(${orParts.join(' OR ')})`);
      }
    }

    const whereSql = searchClauses.length ? `WHERE ${searchClauses.join(' AND ')}` : '';
    const extraCols = scope.includes('original') ? `${SUMMARY_COLS}, m.original` : `${SUMMARY_COLS}, '' AS original`;

    let totalMatched: number;
    let pageRows: Array<SummaryRow & { original: string }>;

    if (sort === 'newest' || sort === 'oldest') {
      totalMatched = Number((db.prepare(`SELECT count(*) AS n FROM manuscripts m ${SYNC_JOIN} ${whereSql}`).get(...searchParams) as { n: number }).n);
      const dir = sort === 'oldest' ? 'ASC' : 'DESC';
      pageRows = db.prepare(`SELECT ${extraCols} FROM manuscripts m ${SYNC_JOIN} ${whereSql} ORDER BY m.date ${dir}, m.id ${dir} LIMIT ? OFFSET ?`)
        .all(...searchParams, limit, offset) as unknown as Array<SummaryRow & { original: string }>;
    } else {
      const candidates = db.prepare(`SELECT ${extraCols} FROM manuscripts m ${SYNC_JOIN} ${whereSql}`)
        .all(...searchParams) as unknown as Array<SummaryRow & { original: string }>;
      totalMatched = candidates.length;
      const fullLower = queryText.toLowerCase();
      const scored = candidates.map(row => {
        const tl = row.text.toLowerCase();
        const ol = row.original.toLowerCase();
        let score = (scope.includes('text') && tl.includes(fullLower)) || (scope.includes('original') && ol.includes(fullLower)) ? 3.0 : 0;
        for (const group of tokenGroups) {
          const primaryLower = group[0].toLowerCase();
          if ((scope.includes('text') && tl.includes(primaryLower)) || (scope.includes('original') && ol.includes(primaryLower))) score += 2.0;
          else score += 1.0;
        }
        return { row, score };
      });
      scored.sort((a, b) => b.score - a.score || b.row.date - a.row.date || b.row.id.localeCompare(a.row.id));
      pageRows = scored.slice(offset, offset + limit).map(s => s.row);
    }

    return {
      query: queryText,
      expanded_terms: allExpanded,
      total_matched: totalMatched,
      items: pageRows.map(row => {
        const tl = row.text.toLowerCase();
        const ol = row.original.toLowerCase();
        const matchedIn: Array<'text' | 'original'> = [];
        if (scope.includes('text') && allExpanded.some(t => tl.includes(t.toLowerCase()))) matchedIn.push('text');
        if (scope.includes('original') && allExpanded.some(t => ol.includes(t.toLowerCase()))) matchedIn.push('original');
        const summary = toSummary(row, 0);
        return {
          id: summary.id,
          occurred_at_local: summary.occurred_at_local,
          application: summary.application,
          app_key: summary.app_key,
          app_category: summary.app_category,
          source_device: summary.source_device,
          matched_in: matchedIn,
          snippet: buildSnippet(matchedIn.includes('text') || !matchedIn.length ? row.text : row.original, allExpanded),
          char_count: summary.char_count,
          user_edited: summary.user_edited,
          has_screenshot: summary.has_screenshot,
          screenshot_cached: summary.screenshot_cached,
          remote_blob_available: summary.remote_blob_available,
        };
      }),
      next_cursor: offset + pageRows.length < totalMatched ? Buffer.from(String(offset + pageRows.length), 'utf8').toString('base64url') : null,
    };
  }

  getInputDetail(params: { ids: string[]; context_before?: number; context_after?: number; same_app_only?: boolean; include_raw_asr?: boolean }) {
    const cleanIds = [...new Set(params.ids.map(id => id.trim()).filter(Boolean))];
    if (!cleanIds.length || cleanIds.length > 10) throw new HistoryQueryError('INVALID_PARAMS', 'ids 须为 1–10 个非空文稿 ID。');

    const db = this.requireDb();
    const { expanded } = this.resolveExclusionSet(db);
    const ph = cleanIds.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT ${DETAIL_COLS} FROM manuscripts m ${SYNC_JOIN} WHERE m.id IN (${ph})`).all(...cleanIds) as unknown as DetailRow[];
    const byId = new Map(rows.map(r => [r.id, r]));

    if (cleanIds.length === 1) {
      const single = byId.get(cleanIds[0]);
      if (!single) throw new HistoryQueryError('NOT_FOUND', `未找到文稿 ${cleanIds[0]}。`);
      if (isExcludedApp(expanded, single.app_key, single.application)) {
        throw new HistoryQueryError('APP_EXCLUDED', '该应用已被用户列入排除名单，不可访问。');
      }
    }

    const visible = cleanIds
      .map(id => byId.get(id))
      .filter((r): r is DetailRow => Boolean(r) && !isExcludedApp(expanded, r!.app_key, r!.application));

    const includeRaw = params.include_raw_asr === true;
    const items = visible.map(row => {
      const summary = toSummary(row, Number.MAX_SAFE_INTEGER);
      let shotMeta: { format?: string; size_bytes?: number } | null = null;
      if (row.screenshot_blob_meta) {
        try { shotMeta = JSON.parse(row.screenshot_blob_meta); } catch { /* Ignore malformed meta. */ }
      }
      return {
        id: summary.id,
        occurred_at_local: summary.occurred_at_local,
        application: summary.application,
        app_key: summary.app_key,
        app_category: summary.app_category,
        source_device: summary.source_device,
        seconds: summary.seconds,
        char_count: summary.char_count,
        text: row.text,
        polished: summary.polished,
        user_edited: summary.user_edited,
        delivery_note: row.delivery_note,
        audio_warning: row.audio_warning,
        languages: summary.languages,
        ...(includeRaw ? { original: row.original, asr_results: parseAsr(row.asr_results) } : {}),
        audio: { available: summary.has_audio, seconds: summary.seconds },
        screenshot: {
          available: summary.has_screenshot,
          cached_locally: summary.screenshot_cached,
          remote_blob_available: summary.remote_blob_available,
          ...(shotMeta ? { format: shotMeta.format ?? null, size_bytes: shotMeta.size_bytes ?? null } : {}),
        },
      };
    });

    let contextBefore: ReturnType<typeof toSummary>[] | undefined;
    let contextAfter: ReturnType<typeof toSummary>[] | undefined;
    const nBefore = Math.min(10, Math.max(0, Math.floor(params.context_before ?? 0)));
    const nAfter = Math.min(10, Math.max(0, Math.floor(params.context_after ?? 0)));

    if (cleanIds.length === 1 && items.length === 1 && (nBefore > 0 || nAfter > 0)) {
      const target = visible[0];
      const extraClauses: string[] = [];
      const extraParams: Array<string | number> = [];
      const excl = buildExclusionSql(expanded, 'm.app_key', 'm.application');
      if (excl.sql) { extraClauses.push(excl.sql); extraParams.push(...excl.params); }
      if (params.same_app_only) {
        const cleanKey = normalizeAppKey(target.app_key);
        extraClauses.push(cleanKey ? 'lower(m.app_key) = ?' : 'lower(m.application) = ?');
        extraParams.push((cleanKey || target.application).toLowerCase());
      }
      const extraSql = extraClauses.length ? `AND ${extraClauses.join(' AND ')}` : '';
      if (nBefore > 0) {
        const before = db.prepare(`SELECT ${SUMMARY_COLS} FROM manuscripts m ${SYNC_JOIN} WHERE (m.date < ? OR (m.date = ? AND m.id < ?)) ${extraSql} ORDER BY m.date DESC, m.id DESC LIMIT ?`)
          .all(target.date, target.date, target.id, ...extraParams, nBefore) as unknown as SummaryRow[];
        contextBefore = before.reverse().map(r => toSummary(r, 400));
      }
      if (nAfter > 0) {
        const after = db.prepare(`SELECT ${SUMMARY_COLS} FROM manuscripts m ${SYNC_JOIN} WHERE (m.date > ? OR (m.date = ? AND m.id > ?)) ${extraSql} ORDER BY m.date ASC, m.id ASC LIMIT ?`)
          .all(target.date, target.date, target.id, ...extraParams, nAfter) as unknown as SummaryRow[];
        contextAfter = after.map(r => toSummary(r, 400));
      }
    }

    return {
      items,
      ...(contextBefore !== undefined ? { context_before: contextBefore } : {}),
      ...(contextAfter !== undefined ? { context_after: contextAfter } : {}),
    };
  }

  async getScreenshot(params: { manuscript_id: string; detail?: ScreenshotDetail; crop?: ScreenshotCrop; fetch_remote?: boolean }) {
    const settings = this.deps.getSettings();
    if (!settings.mcp.allowScreenshots) {
      throw new HistoryQueryError('SCREENSHOT_ACCESS_DISABLED', '用户尚未开启「允许 MCP 返回录音截屏图片」，请在言墨「设置 → Agent 接入」中启用。');
    }
    const id = params.manuscript_id.trim();
    if (!id) throw new HistoryQueryError('INVALID_PARAMS', 'manuscript_id 不能为空。');

    const db = this.requireDb();
    const row = db.prepare(`
      SELECT m.id, m.date, m.application, m.app_key, m.text, m.screenshot_image,
             json_extract(se.meta_json, '$.screenshotBlob.blob_id') AS remote_blob_id
      FROM manuscripts m ${SYNC_JOIN} WHERE m.id = ?
    `).get(id) as {
      id: string; date: number; application: string; app_key: string | null;
      text: string; screenshot_image: Uint8Array | null; remote_blob_id: string | null;
    } | undefined;

    if (!row) throw new HistoryQueryError('NOT_FOUND', `未找到文稿 ${id}。`);
    const { expanded } = this.resolveExclusionSet(db);
    if (isExcludedApp(expanded, row.app_key, row.application)) {
      throw new HistoryQueryError('APP_EXCLUDED', '该应用已被用户列入排除名单，不可读取截屏。');
    }

    let rawImage = row.screenshot_image instanceof Uint8Array && row.screenshot_image.byteLength > 0 ? row.screenshot_image : undefined;
    let source: 'local_cache' | 'fetched_from_hub' = 'local_cache';

    if (!rawImage) {
      if (!row.remote_blob_id) throw new HistoryQueryError('NO_SCREENSHOT', '该文稿没有关联的录音截屏。');
      if (params.fetch_remote === false || !this.deps.fetchRemoteAttachments) {
        throw new HistoryQueryError('REMOTE_BLOB_UNAVAILABLE', '截屏仅存在于已同步的远端节点，当前未允许或无法拉取。');
      }
      try {
        const fetched = await this.deps.fetchRemoteAttachments(id);
        if (fetched.screenshot?.byteLength) { rawImage = fetched.screenshot; source = 'fetched_from_hub'; }
      } catch {
        throw new HistoryQueryError('REMOTE_BLOB_UNAVAILABLE', '未能从局域网同步节点拉取截屏，请确认同步节点在线。');
      }
      if (!rawImage) throw new HistoryQueryError('REMOTE_BLOB_UNAVAILABLE', '同步节点中暂未缓存该截屏密文。');
    }

    const detail = params.detail ?? 'standard';
    let rendered: RenderedScreenshot;
    try {
      rendered = await this.deps.renderScreenshot(rawImage, { detail, crop: params.crop });
    } catch (error) {
      throw new HistoryQueryError('IMAGE_RENDER_FAILED', `截屏解码或缩放失败: ${(error as Error).message}`);
    }

    return {
      metadata: {
        manuscript_id: row.id,
        occurred_at_local: formatLocalIso(cocoaToMs(Number(row.date))),
        application: row.application,
        text_preview: truncateText(row.text, 160).preview,
        detail,
        original_dimensions: { width: rendered.originalWidth, height: rendered.originalHeight },
        returned_dimensions: { width: rendered.width, height: rendered.height },
        mime_type: rendered.mimeType,
        source,
        untrusted_screen_content: true,
      },
      mimeType: rendered.mimeType,
      dataBase64: rendered.dataBase64,
    };
  }

  getLexicon(params: { group?: string; query?: string; sort?: 'recent_matched' | 'most_matched' | 'newest'; limit?: number } = {}) {
    const db = this.requireDb();
    const limit = Math.min(200, Math.max(1, Math.floor(params.limit ?? 50)));
    const sort = params.sort ?? 'recent_matched';
    const clauses: string[] = [];
    const sqlParams: Array<string | number> = [];

    if (params.group?.trim()) {
      const grp = params.group.trim();
      if (grp === 'global') clauses.push("(app_group IS NULL OR app_group = 'global')");
      else { clauses.push('app_group = ?'); sqlParams.push(grp); }
    }
    if (params.query?.trim()) {
      const q = `%${escapeLike(params.query.trim().toLowerCase())}%`;
      clauses.push("(lower(term) LIKE ? ESCAPE '\\' OR lower(hint) LIKE ? ESCAPE '\\' OR lower(aliases) LIKE ? ESCAPE '\\')");
      sqlParams.push(q, q, q);
    }

    const orderSql = sort === 'most_matched'
      ? 'match_count DESC, coalesce(last_matched_at, 0) DESC, position ASC'
      : sort === 'newest'
        ? 'coalesce(created_at, 0) DESC, position ASC'
        : 'coalesce(last_matched_at, 0) DESC, match_count DESC, position ASC';
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT term, hint, aliases, app_group, match_count, last_matched_at, created_at FROM lexicon ${whereSql} ORDER BY ${orderSql} LIMIT ?`)
      .all(...sqlParams, limit) as Array<Record<string, unknown>>;

    return {
      terms: rows.map(row => {
        let aliases: string[] = [];
        try {
          const parsed = JSON.parse(String(row.aliases || '[]'));
          if (Array.isArray(parsed)) aliases = parsed.map(String);
        } catch { /* Ignore malformed aliases. */ }
        return {
          term: String(row.term),
          hint: String(row.hint ?? ''),
          aliases,
          group: row.app_group ? String(row.app_group) : 'global',
          match_count: Number(row.match_count ?? 0),
          last_matched_at_local: row.last_matched_at == null ? null : formatLocalIso(Number(row.last_matched_at)),
          created_at_local: row.created_at == null ? null : formatLocalIso(Number(row.created_at)),
        };
      }),
    };
  }

  /** Lists merged unique known applications across manuscripts and usage events for Preferences exclusion UI. */
  listKnownApps(): Array<{ appKey?: string; application: string; count: number }> {
    const db = this.requireDb();
    const libVer = this.deps.getLibraryVersion?.();
    const cacheKey = `${libVer ?? 'static'}`;
    const nowMs = Date.now();
    if (this.knownAppsCache && this.knownAppsCache.key === cacheKey && (libVer !== undefined || nowMs - this.knownAppsCache.atMs < 5000)) {
      return this.knownAppsCache.apps;
    }

    const byName = new Map<string, { appKey?: string; application: string; count: number }>();
    const addEntry = (rawAppKey: string | null, rawName: string, cnt: number) => {
      const application = rawName.trim();
      if (!application) return;
      const appKey = normalizeAppKey(rawAppKey);
      const nameKey = application.toLowerCase();
      const prev = byName.get(nameKey);
      if (prev) {
        prev.count += cnt;
        if (!prev.appKey && appKey) prev.appKey = appKey;
      } else {
        byName.set(nameKey, { ...(appKey ? { appKey } : {}), application, count: cnt });
      }
    };

    for (const row of db.prepare('SELECT application, app_key, count(*) AS cnt FROM manuscripts GROUP BY application, app_key').all() as Array<Record<string, unknown>>) {
      addEntry(row.app_key ? String(row.app_key) : null, String(row.application || ''), Number(row.cnt ?? 0));
    }
    for (const row of db.prepare('SELECT app_key, max(app_name) AS app_name, count(*) AS cnt FROM app_input_events GROUP BY app_key').all() as Array<Record<string, unknown>>) {
      addEntry(row.app_key ? String(row.app_key) : null, String(row.app_name || ''), Number(row.cnt ?? 0));
    }

    const apps = [...byName.values()].sort((a, b) => b.count - a.count || a.application.localeCompare(b.application));
    this.knownAppsCache = { key: cacheKey, atMs: nowMs, apps };
    return apps;
  }

  private expandTokenGroups(db: DatabaseSync, tokens: string[], expand: boolean): string[][] {
    if (!expand) return tokens.map(t => [t]);
    const lexiconGroups = (db.prepare('SELECT term, aliases FROM lexicon').all() as Array<{ term: string; aliases: string }>)
      .map(row => {
        const term = String(row.term || '').trim();
        let aliases: string[] = [];
        try {
          const parsed = JSON.parse(String(row.aliases || '[]'));
          if (Array.isArray(parsed)) aliases = parsed.map(a => String(a).trim()).filter(Boolean);
        } catch { /* Ignore malformed aliases. */ }
        const items = [term, ...aliases].filter(Boolean);
        return { items, keys: new Set(items.map(termKey).filter(Boolean)) };
      })
      .filter(g => g.items.length > 0);

    return tokens.map(token => {
      const qKey = termKey(token);
      if (!qKey) return [token];
      const seen = new Set<string>([token]);
      const seenKeys = new Set<string>([qKey]);
      for (const lex of lexiconGroups) {
        if (!lex.keys.has(qKey)) continue;
        for (const candidate of lex.items) {
          const ck = termKey(candidate);
          if (ck && !seenKeys.has(ck)) {
            seen.add(candidate);
            seenKeys.add(ck);
            if (seen.size >= MAX_LEXICON_EXPANSION) return [...seen];
          }
        }
      }
      return [...seen];
    });
  }
}
