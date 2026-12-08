import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HistoryQueryError, HistoryQueryService } from '../history-query';
import { defaultSettings, localDayDate, localDayKey, Manuscript, Settings, shiftLocalDay } from '../shared';
import { LibraryStore } from '../store';

const COCOA_EPOCH_OFFSET_SEC = 978307200;
const toCocoa = (ms: number) => ms / 1000 - COCOA_EPOCH_OFFSET_SEC;

function fixture(nowDate = new Date('2026-12-08T14:00:00+08:00')) {
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-history-query-'));
  const store = new LibraryStore(dir, defaultSettings());
  let settings: Settings = {
    ...defaultSettings(),
    mcp: { enabled: true, allowScreenshots: true, excludedApps: ['com.private.vault'] },
  };
  const remoteBlobs = new Map<string, Uint8Array>();
  let renderCalls = 0;

  const query = new HistoryQueryService({
    getDb: () => store.getReadDatabase(),
    getSettings: () => settings,
    getSyncInfo: () => ({ enabled: true, knownHubsCount: 1, lastSyncAtMs: nowDate.getTime() - 60_000 }),
    fetchRemoteAttachments: async id => {
      const screenshot = remoteBlobs.get(id);
      if (!screenshot) throw new Error('missing remote blob');
      return { screenshot };
    },
    renderScreenshot: async (raw, opts) => {
      renderCalls += 1;
      return {
        dataBase64: Buffer.from(`rendered:${opts.detail}:${raw.length}`).toString('base64'),
        mimeType: opts.detail === 'full' ? 'image/png' : 'image/jpeg',
        originalWidth: 1920,
        originalHeight: 1080,
        width: opts.detail === 'thumbnail' ? 640 : opts.detail === 'standard' ? 1280 : 1920,
        height: opts.detail === 'thumbnail' ? 360 : opts.detail === 'standard' ? 720 : 1080,
      };
    },
    now: () => nowDate,
  });

  return {
    store,
    query,
    remoteBlobs,
    getRenderCalls: () => renderCalls,
    setSettings(next: Settings) { settings = next; },
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('getStatus 与 getActivityOverview 正确统计、聚合会话并严格过滤黑名单应用', () => {
  const now = new Date('2026-12-08T15:30:00');
  const f = fixture(now);
  try {
    const today = localDayKey(now);
    const todayStart = localDayDate(today).getTime();
    const yesterdayStart = localDayDate(shiftLocalDay(today, -1)).getTime();

    const add = (m: Partial<Manuscript> & { id: string; ms: number }, screenshotImage?: Buffer) => {
      f.store.upsertManuscript({
        id: m.id,
        date: toCocoa(m.ms),
        original: m.original ?? m.text ?? '',
        text: m.text ?? '',
        seconds: m.seconds ?? 3,
        application: m.application ?? '微信',
        appKey: m.appKey,
        appCategory: m.appCategory,
        polished: true,
        userEdited: m.userEdited,
        recordingEndedAtMs: screenshotImage ? m.ms : undefined,
        asrResults: m.asrResults ?? [{ engine_name: 'qwen3-asr-1.7b', transcript: m.text ?? '', language: 'zh' }],
      }, screenshotImage ? { id: m.id, screenshotImage } : undefined);
    };

    // Today: WeChat cluster 1 (2 items within 3 mins), Codex cluster 2 (1 item), Excluded app (must be hidden)
    add({ id: 'm1', ms: todayStart + 9 * 3600_000, text: '上午讨论 MCP 工具架构', application: '微信', appKey: 'com.tencent.xinWeChat', appCategory: 'messaging' });
    add({ id: 'm2', ms: todayStart + 9 * 3600_000 + 180_000, text: '补充：截图要支持裁剪', application: '微信', appKey: 'com.tencent.xinWeChat', appCategory: 'messaging' }, Buffer.from('avif-1'));
    add({ id: 'm3', ms: todayStart + 11 * 3600_000, text: '修复 C++ 编译报错', application: 'Codex', appKey: 'com.openai.codex', appCategory: 'ai_tools', userEdited: true });
    add({ id: 'secret', ms: todayStart + 12 * 3600_000, text: '密码是 123456', application: 'PrivateVault', appKey: 'com.private.vault' }, Buffer.from('secret-shot'));
    // Yesterday item
    add({ id: 'y1', ms: yesterdayStart + 10 * 3600_000, text: '昨天的旧记录', application: 'Obsidian', appKey: 'md.obsidian', appCategory: 'document' });

    // Record usage events including excluded app + extra unstored chars for history_gap check
    f.store.recordAppInput({ eventId: 'e1', occurredAtMs: todayStart + 9 * 3600_000, appKey: 'com.tencent.xinWeChat', appName: '微信', characters: 50, confirmed: true });
    f.store.recordAppInput({ eventId: 'e2', occurredAtMs: todayStart + 12 * 3600_000, appKey: 'com.private.vault', appName: 'PrivateVault', characters: 999, confirmed: true });

    f.store.upsertTerm({ id: 't1', term: '言墨', aliases: ['Yanmo'], group: 'global', matchCount: 5, lastMatchedAt: todayStart + 9 * 3600_000 });

    const status = f.query.getStatus();
    assert.equal(status.local_today, today);
    assert.equal(status.excluded_apps_count, 1);
    assert.equal(status.manuscripts.total, 4); // excluded secret hidden
    assert.equal(status.manuscripts.today_count, 3);
    assert.equal(status.manuscripts.with_screenshot, 1);

    const overview = f.query.getActivityOverview({ date: 'today' });
    assert.equal(overview.summary.manuscript_count, 3);
    assert.equal(overview.summary.usage_sent_chars, 50); // excluded app's 999 omitted
    assert.equal(overview.summary.history_gap_detected, true);
    assert.equal(overview.sessions?.length, 2);
    assert.equal(overview.sessions?.[0].input_count, 2);
    assert.deepEqual(overview.sessions?.[0].screenshot_ids, ['m2']);
    assert.equal(overview.sessions?.[1].application, 'Codex');
    assert.equal(overview.active_terms[0].term, '言墨');
  } finally { f.close(); }
});

test('listInputs 与 searchInputs 支持游标分页、词库别名扩展、短词回退与特殊字符防注入', () => {
  const now = new Date('2026-12-08T15:30:00');
  const f = fixture(now);
  try {
    const baseMs = localDayDate(localDayKey(now)).getTime() + 10 * 3600_000;
    const items: Manuscript[] = [
      { id: 'a1', date: toCocoa(baseMs), original: '语音原话', text: '今天重构 Yanmo 的查询层', seconds: 2, application: 'Codex', appKey: 'com.openai.codex', appCategory: 'ai_tools', polished: true },
      { id: 'a2', date: toCocoa(baseMs + 10_000), original: '原话有 言墨', text: '测试 C++ 和 *通配符* 检索', seconds: 2, application: 'Codex', appKey: 'com.openai.codex', appCategory: 'ai_tools', polished: true },
      { id: 'a3', date: toCocoa(baseMs + 20_000), original: '短词测试', text: '下午买猫粮', seconds: 2, application: '微信', appKey: 'com.tencent.xinWeChat', appCategory: 'messaging', polished: true },
      { id: 'a4', date: toCocoa(baseMs + 30_000), original: '隐私', text: 'Yanmo secret note', seconds: 2, application: 'PrivateVault', appKey: 'com.private.vault', polished: true },
    ];
    for (const item of items) f.store.upsertManuscript(item);
    f.store.upsertTerm({ id: 't-yanmo', term: '言墨', aliases: ['Yanmo'], group: 'global' });

    // Keyset pagination
    const page1 = f.query.listInputs({ limit: 2, order: 'desc' });
    assert.equal(page1.total_matched, 3);
    assert.deepEqual(page1.items.map(i => i.id), ['a3', 'a2']);
    assert.ok(page1.next_cursor);
    const page2 = f.query.listInputs({ limit: 2, order: 'desc', cursor: page1.next_cursor! });
    assert.deepEqual(page2.items.map(i => i.id), ['a1']);
    assert.equal(page2.next_cursor, null);

    // Search with lexicon expansion ("言墨" -> expands to "Yanmo", matches a1, excludes a4)
    const searchAlias = f.query.searchInputs({ query: '言墨' });
    assert.ok(searchAlias.expanded_terms.includes('Yanmo'));
    assert.deepEqual(searchAlias.items.map(i => i.id), ['a1']);

    // Scope including original hits a2 too
    const searchOrig = f.query.searchInputs({ query: '言墨', scope: ['text', 'original'] });
    assert.deepEqual(new Set(searchOrig.items.map(i => i.id)), new Set(['a1', 'a2']));

    // FTS5 special characters (C++, *, -) must not throw syntax errors
    const specialSearch = f.query.searchInputs({ query: 'C++' });
    assert.deepEqual(specialSearch.items.map(i => i.id), ['a2']);

    // Short 2-char Chinese query (<3 chars) uses LIKE fallback
    const shortSearch = f.query.searchInputs({ query: '猫粮' });
    assert.deepEqual(shortSearch.items.map(i => i.id), ['a3']);

    // Multi-word whitespace query combines independent alias expansion with AND semantics
    const multiSearch = f.query.searchInputs({ query: '言墨 查询层' });
    assert.ok(multiSearch.expanded_terms.includes('Yanmo'));
    assert.deepEqual(multiSearch.items.map(i => i.id), ['a1']);
  } finally { f.close(); }
});

test('getInputDetail 还原邻居上下文，getScreenshot 校验证据权限、黑名单与远端拉取', async () => {
  const now = new Date('2026-12-08T15:30:00');
  const f = fixture(now);
  try {
    const baseMs = localDayDate(localDayKey(now)).getTime() + 10 * 3600_000;
    f.store.upsertManuscript({ id: 'c1', date: toCocoa(baseMs), original: '一', text: '第一句', seconds: 1, application: '微信', polished: true });
    f.store.upsertManuscript({ id: 'c2', date: toCocoa(baseMs + 5_000), original: '隐', text: '排除句', seconds: 1, application: 'PrivateVault', appKey: 'com.private.vault', polished: true });
    f.store.upsertManuscript({ id: 'c3', date: toCocoa(baseMs + 10_000), original: '二', text: '第二句，看这个报错', seconds: 1, application: '微信', polished: true, recordingEndedAtMs: baseMs + 10_000 }, { id: 'c3', screenshotImage: Buffer.from('local-avif') });
    f.store.upsertManuscript({ id: 'c4', date: toCocoa(baseMs + 15_000), original: '三', text: '第三句', seconds: 1, application: '微信', polished: true });
    f.store.upsertManuscript({ id: 'remote1', date: toCocoa(baseMs + 20_000), original: '四', text: '手机端截屏文稿', seconds: 1, application: '飞书', polished: true });

    // Inject remote screenshot blob metadata in sync_entries (simulating Android synced row without local blob)
    const db = f.store.getReadDatabase()!;
    db.prepare(`
      INSERT INTO sync_entries (collection, record_key, local_id, version_hlc, origin_device_id, deleted, deleted_at_ms, updated_at_ms, meta_json)
      VALUES ('manuscript', 'remote1', 'remote1', 'hlc-1', 'android-dev', 0, NULL, ?, ?)
    `).run(baseMs + 20_000, JSON.stringify({
      sourceDeviceId: 'android-dev',
      screenshotBlob: { blob_id: 'blob-123', format: 'jpeg', size_bytes: 12 },
    }));
    f.remoteBlobs.set('remote1', Buffer.from('remote-jpeg'));

    // Detail with neighbor window (must skip excluded c2!)
    const detail = f.query.getInputDetail({ ids: ['c3'], context_before: 2, context_after: 1, include_raw_asr: true });
    assert.equal(detail.items.length, 1);
    assert.equal(detail.items[0].original, '二');
    assert.deepEqual(detail.context_before?.map(i => i.id), ['c1']);
    assert.deepEqual(detail.context_after?.map(i => i.id), ['c4']);

    // Excluded single detail throws APP_EXCLUDED
    assert.throws(() => f.query.getInputDetail({ ids: ['c2'] }), (err: unknown) => err instanceof HistoryQueryError && err.code === 'APP_EXCLUDED');

    // Local screenshot render
    const localShot = await f.query.getScreenshot({ manuscript_id: 'c3', detail: 'thumbnail' });
    assert.equal(localShot.metadata.source, 'local_cache');
    assert.equal(localShot.metadata.untrusted_screen_content, true);
    assert.equal(localShot.mimeType, 'image/jpeg');

    // Remote screenshot fetch_remote=false vs true
    await assert.rejects(
      () => f.query.getScreenshot({ manuscript_id: 'remote1', fetch_remote: false }),
      (err: unknown) => err instanceof HistoryQueryError && err.code === 'REMOTE_BLOB_UNAVAILABLE',
    );
    const remoteShot = await f.query.getScreenshot({ manuscript_id: 'remote1', detail: 'full' });
    assert.equal(remoteShot.metadata.source, 'fetched_from_hub');
    assert.equal(remoteShot.mimeType, 'image/png');

    // No screenshot
    await assert.rejects(
      () => f.query.getScreenshot({ manuscript_id: 'c1' }),
      (err: unknown) => err instanceof HistoryQueryError && err.code === 'NO_SCREENSHOT',
    );

    // Screenshot toggle off blocks access
    f.setSettings({ ...defaultSettings(), mcp: { enabled: true, allowScreenshots: false, excludedApps: [] } });
    await assert.rejects(
      () => f.query.getScreenshot({ manuscript_id: 'c3' }),
      (err: unknown) => err instanceof HistoryQueryError && err.code === 'SCREENSHOT_ACCESS_DISABLED',
    );
  } finally { f.close(); }
});

test('P0/P1 回归：pre-v6 旧行黑名单传递过滤、会话端点下钻闭区间、严格日期校验与全量检索', () => {
  const now = new Date('2026-12-08T15:30:00');
  const f = fixture(now);
  try {
    const todayStart = localDayDate(localDayKey(now)).getTime();

    // P0-1: pre-v6 manuscript with appKey=undefined ("PrivateVault") + newer row linking PrivateVault <-> com.private.vault
    f.store.upsertManuscript({
      id: 'legacy-secret',
      date: toCocoa(todayStart + 9 * 3600_000 + 456),
      original: '旧版隐私',
      text: '旧版 PrivateVault 密码',
      seconds: 2,
      application: 'PrivateVault',
      polished: true,
    });
    f.store.upsertManuscript({
      id: 'new-secret',
      date: toCocoa(todayStart + 9 * 3600_000 + 10_000),
      original: '新版隐私',
      text: '新版 PrivateVault 密码',
      seconds: 2,
      application: 'PrivateVault',
      appKey: 'com.private.vault',
      polished: true,
    });

    // Legacy WeChat row + v6 WeChat row should merge in listKnownApps, and synthetic name: must strip to null
    f.store.upsertManuscript({
      id: 'wx-legacy',
      date: toCocoa(todayStart + 10 * 3600_000 + 250),
      original: '旧微信',
      text: '早上喝咖啡',
      seconds: 2,
      application: '微信',
      polished: true,
    });
    f.store.upsertManuscript({
      id: 'wx-v6',
      date: toCocoa(todayStart + 10 * 3600_000 + 30_789),
      original: '新微信',
      text: '中午吃午饭',
      seconds: 2,
      application: '微信',
      appKey: 'com.tencent.xinWeChat',
      appCategory: 'messaging',
      polished: true,
    });
    f.store.upsertManuscript({
      id: 'synth-only',
      date: toCocoa(todayStart + 11 * 3600_000 + 612),
      original: '单条会话',
      text: '单独一条在 Codex',
      seconds: 2,
      application: 'Codex',
      appKey: 'name:Codex',
      appCategory: 'ai_tools',
      polished: true,
    });

    // Legacy row is hidden by bundle ID blacklist via name/appKey closure
    const listAll = f.query.listInputs({ limit: 20 });
    assert.deepEqual(listAll.items.map(i => i.id), ['synth-only', 'wx-v6', 'wx-legacy']);
    assert.equal(listAll.items.find(i => i.id === 'synth-only')?.app_key, null);

    const apps = f.query.listKnownApps();
    const wechatEntry = apps.filter(a => a.application === '微信');
    assert.equal(wechatEntry.length, 1);
    assert.equal(wechatEntry[0].count, 2);

    // P0-2: Drilling down session start_at_local..end_at_local includes .250-.789ms items (both multi & 1-input)
    const overview = f.query.getActivityOverview({ date: 'today' });
    const wxSession = overview.sessions!.find(s => s.application === '微信')!;
    const codexSession = overview.sessions!.find(s => s.application === 'Codex')!;
    assert.equal(codexSession.start_at_local, codexSession.end_at_local);
    const wxDrill = f.query.listInputs({ from: wxSession.start_at_local, to: wxSession.end_at_local, order: 'asc' });
    assert.deepEqual(wxDrill.items.map(i => i.id), ['wx-legacy', 'wx-v6']);
    const codexDrill = f.query.listInputs({ from: codexSession.start_at_local, to: codexSession.end_at_local });
    assert.deepEqual(codexDrill.items.map(i => i.id), ['synth-only']);

    // Invalid date & ISO timestamp rejection in getActivityOverview
    assert.throws(() => f.query.getActivityOverview({ date: '2026-02-30' }), (e: unknown) => e instanceof HistoryQueryError && e.code === 'INVALID_PARAMS');
    assert.throws(() => f.query.getActivityOverview({ date: '2026-12-08T10:00:00+08:00' }), (e: unknown) => e instanceof HistoryQueryError && e.code === 'INVALID_PARAMS');

    // P1-1/P1-2: >205 rows short-word search + sort=oldest + exact token alias lookup (no AI->detail expansion)
    for (let i = 0; i < 205; i++) {
      f.store.upsertManuscript({
        id: `bulk-${String(i).padStart(3, '0')}`,
        date: toCocoa(todayStart + 12 * 3600_000 + i * 1000),
        original: `批量 ${i}`,
        text: `第 ${i} 袋猫粮到了`,
        seconds: 1,
        application: '微信',
        appKey: 'com.tencent.xinWeChat',
        appCategory: 'messaging',
        polished: true,
      });
    }
    const oldestCats = f.query.searchInputs({ query: '猫粮', sort: 'oldest', limit: 20 });
    assert.equal(oldestCats.total_matched, 205);
    assert.equal(oldestCats.items[0].id, 'bulk-000');

    // SQL category filter
    const aiOnly = f.query.listInputs({ category: 'ai_tools', limit: 10 });
    assert.deepEqual(aiOnly.items.map(i => i.id), ['synth-only']);

    // Exact lexicon lookup: "AI" must NOT expand "detail"
    f.store.upsertTerm({ id: 't-ai', term: 'AI', aliases: ['Artificial Intelligence'], group: 'global' });
    const detailSearch = f.query.searchInputs({ query: 'detail' });
    assert.deepEqual(detailSearch.expanded_terms, ['detail']);
  } finally { f.close(); }
});
