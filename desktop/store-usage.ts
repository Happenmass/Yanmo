import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DailyUsage, LLMPurpose, localDayDate, shiftLocalDay } from './shared';

export const STATISTICS_START = 'statistics_started_at_ms';

export const STATISTICS_SQL = `
CREATE TABLE llm_usage_events (
  call_id TEXT NOT NULL PRIMARY KEY,
  started_at_ms INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('polish', 'hotword_extract', 'translate')),
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'response', 'request_error')),
  input_tokens INTEGER CHECK(input_tokens >= 0),
  output_tokens INTEGER CHECK(output_tokens >= 0),
  total_tokens INTEGER CHECK(total_tokens >= 0)
) STRICT;
CREATE INDEX llm_usage_events_time ON llm_usage_events (started_at_ms);
CREATE TABLE app_input_events (
  event_id TEXT NOT NULL PRIMARY KEY,
  occurred_at_ms INTEGER NOT NULL,
  app_key TEXT NOT NULL,
  app_name TEXT NOT NULL,
  character_count INTEGER NOT NULL CHECK(character_count > 0),
  delivery_status TEXT NOT NULL CHECK(delivery_status IN ('confirmed', 'unverified'))
) STRICT;
CREATE INDEX app_input_events_time ON app_input_events (occurred_at_ms);
`;

export interface AppInputEvent {
  eventId: string;
  occurredAtMs: number;
  appKey: string;
  appName: string;
  characters: number;
  confirmed: boolean;
}

/** Handles local LLM usage and per-app input statistics inside the shared SQLite database. */
export class UsageAnalyticsStore {
  constructor(private readonly getDb: () => DatabaseSync | undefined) {}

  recordAppInput(event: AppInputEvent): void {
    const db = this.getDb();
    if (!db) throw new Error('本机统计暂不可用。');
    // An early dispatch event survives cancellation. A later verification can
    // upgrade it without changing the target, timestamp or character count.
    db.prepare(`
      INSERT INTO app_input_events VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO UPDATE SET delivery_status = 'confirmed'
      WHERE excluded.delivery_status = 'confirmed' AND delivery_status = 'unverified'
    `).run(event.eventId, event.occurredAtMs, event.appKey, event.appName, event.characters, event.confirmed ? 'confirmed' : 'unverified');
  }

  startLlmCall(purpose: LLMPurpose, model: string): string | undefined {
    const db = this.getDb();
    if (!db) return undefined;
    const callId = randomUUID();
    try {
      db.prepare(`
        INSERT INTO llm_usage_events (call_id, started_at_ms, purpose, model, status)
        VALUES (?, ?, ?, ?, 'pending')
      `).run(callId, Date.now(), purpose, model);
      return callId;
    } catch {
      return undefined;
    }
  }

  finishLlmCall(callId: string | undefined, status: 'response' | 'request_error', usage?: Record<string, unknown>): void {
    const db = this.getDb();
    if (!callId || !db) return;
    const count = (value: unknown): number | null =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const inputTokens = count(usage?.prompt_tokens);
    const outputTokens = count(usage?.completion_tokens);
    let total = count(usage?.total_tokens);
    if (total === null && inputTokens !== null && outputTokens !== null) {
      const sum = inputTokens + outputTokens;
      total = Number.isSafeInteger(sum) ? sum : null;
    }
    try {
      db.prepare(`
        UPDATE llm_usage_events SET status = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?
        WHERE call_id = ?
      `).run(status, inputTokens, outputTokens, total, callId);
    } catch { /* Usage tracking never interrupts text generation. */ }
  }

  dailyUsage(day: string): DailyUsage {
    const db = this.getDb();
    if (!db) throw new Error('本机统计暂不可用。');
    const start = localDayDate(day).getTime();
    const end = localDayDate(shiftLocalDay(day, 1)).getTime();
    const previous = localDayDate(shiftLocalDay(day, -1)).getTime();
    const activated = Number(db.prepare('SELECT value FROM settings WHERE key = ?').get(STATISTICS_START)?.value);
    if (!Number.isSafeInteger(activated) || activated < 1) throw new Error('本机统计的启用日期不可用。');
    const coverage = activated >= end ? 'unrecorded' : activated > start ? 'partial' : 'recorded';
    const apps = db.prepare(`
      SELECT app_key, max(app_name) AS app_name, sum(character_count) AS sent,
        sum(CASE WHEN delivery_status = 'confirmed' THEN character_count ELSE 0 END) AS confirmed
      FROM app_input_events WHERE occurred_at_ms >= ? AND occurred_at_ms < ?
      GROUP BY app_key ORDER BY sent DESC, app_key
    `).all(start, end).map(row => {
      const sent = Number(row.sent);
      const confirmed = Number(row.confirmed);
      return { appKey: String(row.app_key), name: String(row.app_name), sent, confirmed, unverified: sent - confirmed };
    });
    const previousSent = activated <= previous && end <= Date.now()
      ? Number(db.prepare('SELECT coalesce(sum(character_count), 0) AS sent FROM app_input_events WHERE occurred_at_ms >= ? AND occurred_at_ms < ?').get(previous, start)!.sent)
      : null;
    const byPurpose: DailyUsage['llm']['byPurpose'] = { polish: 0, hotword_extract: 0, translate: 0 };
    let unknown = 0;
    let total = 0;
    let measured = 0;
    for (const row of db.prepare(`
      SELECT purpose, sum(total_tokens) AS total, count(total_tokens) AS measured, count(*) AS calls
      FROM llm_usage_events WHERE started_at_ms >= ? AND started_at_ms < ? GROUP BY purpose
    `).all(start, end)) {
      byPurpose[row.purpose as LLMPurpose] = row.total === null ? null : Number(row.total);
      unknown += Number(row.calls) - Number(row.measured);
      total += Number(row.total ?? 0);
      measured += Number(row.measured);
    }
    return {
      coverage,
      apps,
      sent: apps.reduce((sum, item) => sum + item.sent, 0),
      previousSent,
      llm: { byPurpose, unknown, total: unknown > 0 && measured === 0 ? null : total },
    };
  }
}
