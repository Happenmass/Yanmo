import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LibraryStore } from '../store';
import { cocoaNow, defaultSettings, localDayDate, localDayKey, Manuscript, shiftLocalDay } from '../shared';

const manuscript = (id = 'synthetic'): Manuscript => ({ id, date: cocoaNow(), original: '合成原文', text: '新正文', seconds: 2, application: '测试', polished: true });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'yanmo-store-regression-'));
  return { directory, close() { rmSync(directory, { recursive: true, force: true }); } };
}

function restorePreStatisticsSchema(db: DatabaseSync, version: 0 | 2) {
  db.exec(`DROP TRIGGER IF EXISTS manuscripts_fts_ai; DROP TRIGGER IF EXISTS manuscripts_fts_ad; DROP TRIGGER IF EXISTS manuscripts_fts_au;
    DROP TABLE IF EXISTS manuscripts_fts; DROP INDEX IF EXISTS idx_manuscripts_date; DROP INDEX IF EXISTS idx_manuscripts_app_date;
    DROP TABLE IF EXISTS sync_state; DROP TABLE IF EXISTS sync_hub_cursors; DROP TABLE IF EXISTS sync_entries; DROP TABLE IF EXISTS sync_hub_acked; DROP TABLE IF EXISTS sync_pruned;
    DROP TABLE llm_usage_events; DROP TABLE app_input_events; DELETE FROM settings WHERE key='statistics_started_at_ms';
    ALTER TABLE manuscripts DROP COLUMN app_key; ALTER TABLE manuscripts DROP COLUMN app_category;
    ALTER TABLE manuscripts DROP COLUMN recording_ended_at_ms; ALTER TABLE manuscripts DROP COLUMN screenshot_image; PRAGMA user_version=${version};`);
}

test('数据库提交后，陈旧或损坏的旧 JSON 不再回退正文与设置', () => {
  const f = fixture();
  try {
    const store = new LibraryStore(f.directory, defaultSettings());
    store.library.manuscripts.push(manuscript());
    store.settings.voiceTarget = 'ja'; store.persist(); store.close();
    writeFileSync(join(f.directory, 'library.json'), JSON.stringify({ manuscripts: [{ ...manuscript(), text: '旧正文' }], lexicon: [] }));
    writeFileSync(join(f.directory, 'settings.json'), 'broken');
    const reopened = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.equal(reopened.error, '');
      assert.equal(reopened.library.manuscripts[0].text, '新正文');
      assert.equal(reopened.settings.voiceTarget, 'ja');
      reopened.persist();
    } finally { reopened.close(); }
  } finally { f.close(); }
});

test('首次迁移失败可重试；成功后备份 JSON，空库也不会再次导入旧历史', () => {
  const f = fixture();
  try {
    const source = join(f.directory, 'library.json');
    writeFileSync(source, 'broken');
    const broken = new LibraryStore(f.directory, defaultSettings());
    assert.ok(broken.error); assert.throws(() => broken.persist()); broken.close();
    assert.equal(readFileSync(source, 'utf8'), 'broken');
    const original = JSON.stringify({ manuscripts: [manuscript()], lexicon: [] });
    writeFileSync(source, original);
    const store = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.equal(store.error, '');
      assert.equal(store.library.manuscripts.length, 1);
      assert.equal(readFileSync(source + '.migrated-backup', 'utf8'), original);
      assert.equal(existsSync(source), false);
      store.library.manuscripts = []; store.persist();
    } finally { store.close(); }
    writeFileSync(source, original);
    const empty = new LibraryStore(f.directory, defaultSettings());
    try { assert.equal(empty.library.manuscripts.length, 0); } finally { empty.close(); }
  } finally { f.close(); }
});

test('文稿、音频与设置任一步失败整笔回滚，重试后一起提交', () => {
  const f = fixture();
  const store = new LibraryStore(f.directory, defaultSettings());
  const db = new DatabaseSync(store.dbPath);
  try {
    store.library.manuscripts.push(manuscript('existing')); store.persist();
    db.exec("CREATE TRIGGER fail_settings BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    const item = manuscript('new');
    const audio = { id: item.id, audioData: Buffer.from('OggS-synthetic') };
    store.library.manuscripts[0].text = '修改'; store.library.manuscripts.push(item);
    store.settings.voiceTarget = 'ja';
    assert.throws(() => store.persist(audio), /synthetic failure/);
    assert.equal(db.prepare('SELECT id FROM manuscripts WHERE id = ?').get(item.id), undefined);
    assert.equal(db.prepare('SELECT text FROM manuscripts WHERE id = ?').get('existing')?.text, '新正文');
    assert.equal(store.library.manuscripts[1].hasAudio, undefined);
    db.exec('DROP TRIGGER fail_settings');
    store.persist(audio);
    assert.deepEqual(store.getAudio(item.id), audio.audioData);
    assert.equal(store.library.manuscripts[1].hasAudio, true);
    // Editing text must preserve audio and must not rewrite unrelated rows/tables.
    db.exec("CREATE TRIGGER reject_unrelated BEFORE UPDATE ON manuscripts WHEN old.id = 'existing' BEGIN SELECT RAISE(ABORT, 'unrelated write'); END");
    db.exec("CREATE TRIGGER reject_settings BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'unrelated settings'); END");
    item.text = '只修改这一条'; store.persist();
    assert.deepEqual(store.getAudio(item.id), audio.audioData);
  } finally { db.close(); store.close(); f.close(); }
});


test('迁移事务中断不留下半份数据或完成标记，修复后可再次迁移', () => {
  const f = fixture();
  try {
    const initial = new LibraryStore(f.directory, defaultSettings()); initial.close();
    const db = new DatabaseSync(join(f.directory, 'yanmo.db'));
    restorePreStatisticsSchema(db, 0);
    db.exec("DELETE FROM settings; CREATE TRIGGER fail_migration BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END");
    const source = join(f.directory, 'library.json');
    writeFileSync(source, JSON.stringify({ manuscripts: [manuscript()], lexicon: [] }));
    const failed = new LibraryStore(f.directory, defaultSettings());
    assert.ok(failed.error); failed.close();
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM manuscripts').get()!.n, 0);
    assert.equal(existsSync(source), true);
    db.exec('DROP TRIGGER fail_migration'); db.close();
    const retry = new LibraryStore(f.directory, defaultSettings());
    try { assert.equal(retry.error, ''); assert.equal(retry.library.manuscripts.length, 1); } finally { retry.close(); }
  } finally { f.close(); }
});

test('未发布的 v0 数据库也优先于 JSON，音频随升级保留', () => {
  const f = fixture();
  try {
    const initial = new LibraryStore(f.directory, defaultSettings());
    initial.library.manuscripts.push(manuscript());
    const audio = Buffer.from('OggS-fixture');
    initial.persist({ id: 'synthetic', audioData: audio }); initial.close();
    const db = new DatabaseSync(join(f.directory, 'yanmo.db')); restorePreStatisticsSchema(db, 0); db.close();
    writeFileSync(join(f.directory, 'library.json'), JSON.stringify({ manuscripts: [], lexicon: [] }));
    const upgraded = new LibraryStore(f.directory, defaultSettings());
    try { assert.equal(upgraded.library.manuscripts.length, 1); assert.deepEqual(upgraded.getAudio('synthetic'), audio); } finally { upgraded.close(); }
  } finally { f.close(); }
});

test('v1 词条升级后沿用全局，写入一次命中只更新该词条且重开仍保留', () => {
  const f = fixture();
  try {
    const path = join(f.directory, 'yanmo.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE lexicon (id TEXT PRIMARY KEY, term TEXT NOT NULL, hint TEXT NOT NULL, aliases TEXT NOT NULL, position INTEGER NOT NULL);
      INSERT INTO lexicon VALUES ('old', '旧词条', '备注', '["别名"]', 0), ('other', '另一条', '', '[]', 1);
      PRAGMA user_version=1;`);
    old.close();
    const store = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.equal(store.error, '');
      assert.deepEqual(store.library.lexicon[0], { id: 'old', term: '旧词条', hint: '备注', aliases: ['别名'] });
      const db = new DatabaseSync(path);
      try {
        assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 6);
        db.exec("CREATE TRIGGER reject_unrelated BEFORE UPDATE ON lexicon WHEN old.id = 'other' BEGIN SELECT RAISE(ABORT, 'unrelated term'); END");
        db.exec("CREATE TRIGGER reject_delete BEFORE DELETE ON lexicon BEGIN SELECT RAISE(ABORT, 'term was rewritten'); END");
        Object.assign(store.library.lexicon[0], { group: 'ai_tools', matchCount: 2, lastMatchedAt: 1200, createdAt: 800 });
        store.persist();
      } finally { db.close(); }
    } finally { store.close(); }
    const reopened = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.deepEqual(reopened.library.lexicon[0], { id: 'old', term: '旧词条', hint: '备注', aliases: ['别名'], group: 'ai_tools', matchCount: 2, lastMatchedAt: 1200, createdAt: 800 });
      assert.equal(reopened.library.lexicon[1].group, undefined);
    } finally { reopened.close(); }
  } finally { f.close(); }
});

test('v2 升级保留文稿和词库，按日查询只合计已知用量及该日发送，统计独立于文稿清理', () => {
  const f = fixture();
  try {
    const initial = new LibraryStore(f.directory, defaultSettings());
    initial.library.manuscripts.push({ ...manuscript(), date: cocoaNow() - 2 * 86400 });
    initial.library.lexicon.push({ id: 'term', term: '合成词', hint: '', group: 'ai_tools', matchCount: 3 });
    initial.settings.voiceTarget = 'ja';
    initial.persist({ id: 'synthetic', audioData: Buffer.from('OggS-fixture') });
    initial.close();
    const path = join(f.directory, 'yanmo.db');
    const db = new DatabaseSync(path);
    restorePreStatisticsSchema(db, 2);
    const store = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.equal(store.error, '');
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 6);
      assert.deepEqual(store.getAudio('synthetic'), Buffer.from('OggS-fixture'));
      assert.equal(store.library.lexicon[0].matchCount, 3);
      assert.equal(store.settings.voiceTarget, 'ja');
      const today = localDayKey(new Date());
      const yesterday = shiftLocalDay(today, -1);
      assert.equal(store.dailyUsage(yesterday).coverage, 'unrecorded');
      const start = localDayDate(yesterday).getTime();
      const end = localDayDate(today).getTime();
      db.prepare("UPDATE settings SET value=? WHERE key='statistics_started_at_ms'").run(String(localDayDate(shiftLocalDay(yesterday, -1)).getTime()));
      const send = (eventId: string, appKey: string, characters: number, occurredAtMs: number, confirmed = false) =>
        store.recordAppInput({ eventId, appKey, appName: appKey, characters, occurredAtMs, confirmed });
      send('yesterday', 'notes', 2, start - 1);
      send('first', 'notes', 5, start);
      send('first', 'notes', 5, end, true); // confirmation must preserve the date of dispatch
      send('second', 'notes', 3, end - 1);
      send('third', 'safari', 4, start + 1);
      send('today', 'notes', 100, end);
      db.prepare("INSERT INTO llm_usage_events VALUES ('known', ?, 'polish', 'fixture', 'response', 10, 5, 15), ('unknown', ?, 'translate', 'fixture', 'request_error', NULL, NULL, NULL)").run(start, start);
      store.settings.keepHistory = false;
      store.settings.retention = 1;
      store.prune();
      store.persist();
      assert.equal(store.library.manuscripts.length, 0);
      assert.deepEqual(store.dailyUsage(yesterday), {
        coverage: 'recorded', sent: 12, previousSent: 2,
        apps: [
          { appKey: 'notes', name: 'notes', sent: 8, confirmed: 5, unverified: 3 },
          { appKey: 'safari', name: 'safari', sent: 4, confirmed: 0, unverified: 4 },
        ],
        llm: { total: 15, unknown: 1, byPurpose: { polish: 15, hotword_extract: 0, translate: null } },
      });
    } finally { db.close(); store.close(); }
    const reopened = new LibraryStore(f.directory, defaultSettings());
    try { assert.equal(reopened.dailyUsage(localDayKey(new Date())).sent, 100); }
    finally { reopened.close(); }
  } finally { f.close(); }
});

test('v3 升级保留历史录音和统计，从新文稿开始保存录音结束时间及可选截屏', () => {
  const f = fixture();
  try {
    const audioData = Buffer.from('OggS-synthetic');
    const screenshotImage = Buffer.from('synthetic screenshot');
    const initial = new LibraryStore(f.directory, defaultSettings());
    initial.library.manuscripts.push(manuscript('old'));
    initial.persist({ id: 'old', audioData });
    initial.recordAppInput({ eventId: 'old', occurredAtMs: Date.now(), appKey: 'editor', appName: '编辑器', characters: 3, confirmed: true });
    initial.close();
    const db = new DatabaseSync(initial.dbPath);
    try {
      const oldTime = db.prepare("SELECT occurred_at FROM manuscripts WHERE id='old'").get()?.occurred_at;
      const statisticsStart = db.prepare("SELECT value FROM settings WHERE key='statistics_started_at_ms'").get()?.value;
      db.exec(`ALTER TABLE manuscripts DROP COLUMN recording_ended_at_ms; ALTER TABLE manuscripts DROP COLUMN screenshot_image;
        DELETE FROM settings WHERE key='saveRecordingScreenshot'; PRAGMA user_version=3;`);
      const store = new LibraryStore(f.directory, defaultSettings());
      const ended = Date.now() - 500;
      try {
        assert.equal(store.error, '');
        assert.equal(store.settings.saveRecordingScreenshot, false);
        assert.deepEqual(store.getAudio('old'), audioData);
        const old = db.prepare("SELECT occurred_at, recording_ended_at_ms, screenshot_image FROM manuscripts WHERE id='old'").get()!;
        assert.equal(old.occurred_at, oldTime);
        assert.equal(old.recording_ended_at_ms, null);
        assert.equal(old.screenshot_image, null);
        assert.equal(db.prepare("SELECT value FROM settings WHERE key='statistics_started_at_ms'").get()?.value, statisticsStart);
        assert.equal(db.prepare("SELECT character_count FROM app_input_events WHERE event_id='old'").get()?.character_count, 3);
        store.settings.saveRecordingScreenshot = true;
        store.library.manuscripts.push({ ...manuscript('live'), recordingEndedAtMs: ended });
        store.persist({ id: 'live', audioData, screenshotImage });
      } finally { store.close(); }
      const reopened = new LibraryStore(f.directory, defaultSettings());
      try {
        const live = reopened.library.manuscripts.find(item => item.id === 'live')!;
        assert.equal(live.recordingEndedAtMs, ended);
        assert.equal(reopened.settings.saveRecordingScreenshot, true);
        reopened.settings.saveRecordingScreenshot = false;
        live.text = '编辑后';
        reopened.persist();
        const row = db.prepare("SELECT recording_ended_at_ms, screenshot_image FROM manuscripts WHERE id='live'").get()!;
        assert.equal(row.recording_ended_at_ms, ended);
        assert.deepEqual(Buffer.from(row.screenshot_image as Uint8Array), screenshotImage);
        reopened.library.manuscripts = reopened.library.manuscripts.filter(item => item.id !== live.id);
        reopened.persist();
        assert.equal(db.prepare("SELECT screenshot_image FROM manuscripts WHERE id='live'").get(), undefined);
      } finally { reopened.close(); }
    } finally { db.close(); }
  } finally { f.close(); }
});

test('旧版模型设置迁移到 acpm 且 startLlmCall/finishLlmCall 直接写入用量表', () => {
  const f = fixture();
  try {
    const { acpm: _acpm, ...legacySettings } = defaultSettings();
    writeFileSync(join(f.directory, 'settings.json'), JSON.stringify({
      ...legacySettings,
      asrModel: 'mlx-community/Qwen3-ASR-0.6B-8bit',
      senseVoiceModel: 'mlx-community/SenseVoiceSmall',
      modelSource: 'huggingface',
      llmModel: 'old-llm',
      mcp: {
        enabled: true,
        allowScreenshots: false,
        excludedApps: ['com.valid.app', 'x'.repeat(201), '  '],
      },
    }));
    const store = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.equal(store.error, '');
      assert.deepEqual(store.settings.mcp.excludedApps, ['com.valid.app']);
      assert.equal(store.settings.mcp.enabled, true);
      assert.equal(store.settings.mcp.allowScreenshots, false);
      assert.equal(store.settings.acpm.asrModel, 'qwen3-asr-0.6b');
      assert.equal(store.settings.acpm.textModel, 'yanmo-correct-4b-cot');
      assert.equal('asrModel' in store.settings, false);
      assert.equal('senseVoiceModel' in store.settings, false);
      assert.equal('modelSource' in store.settings, false);
      assert.equal('llmModel' in store.settings, false);

      const okCall = store.startLlmCall('polish', 'yanmo-correct-4b-cot');
      assert.ok(okCall);
      store.finishLlmCall(okCall, 'response', { prompt_tokens: 18, completion_tokens: 7 });

      const errCall = store.startLlmCall('translate', 'yanmo-correct-4b-cot');
      store.finishLlmCall(errCall, 'request_error');

      const usage = store.dailyUsage(localDayKey(new Date()));
      assert.equal(usage.llm.total, 25);
      assert.equal(usage.llm.unknown, 1);
      assert.equal(usage.llm.byPurpose.polish, 25);
      assert.equal(usage.llm.byPurpose.translate, null);
    } finally { store.close(); }
  } finally { f.close(); }
});

test('v4 升级到 v5 保留文稿、录音、截屏、词库、设置与统计并创建同步元数据表', () => {
  const f = fixture();
  try {
    const audioData = Buffer.from('fLaC-v4-audio');
    const screenshotImage = Buffer.from('v4-screenshot');
    const initial = new LibraryStore(f.directory, defaultSettings());
    initial.library.manuscripts.push({ ...manuscript('v4-item'), recordingEndedAtMs: 1795584800000 });
    initial.library.lexicon.push({ id: 'v4-term', term: '言墨', hint: '产品名', aliases: ['Yanmo'], group: 'global', matchCount: 4 });
    initial.settings.voiceTarget = 'en';
    initial.persist({ id: 'v4-item', audioData, screenshotImage });
    initial.close();

    const db = new DatabaseSync(join(f.directory, 'yanmo.db'));
    try {
      db.exec(`DROP TABLE sync_state; DROP TABLE sync_hub_cursors; DROP TABLE sync_entries; DROP TABLE sync_hub_acked; DROP TABLE sync_pruned; PRAGMA user_version=4;`);
    } finally { db.close(); }

    const upgraded = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.equal(upgraded.error, '');
      assert.equal(upgraded.library.manuscripts.length, 1);
      assert.equal(upgraded.library.lexicon[0].term, '言墨');
      assert.equal(upgraded.settings.voiceTarget, 'en');
      assert.deepEqual(upgraded.getAudio('v4-item'), audioData);
      assert.deepEqual(Buffer.from(upgraded.getAttachments('v4-item').screenshot!), screenshotImage);

      const checkDb = new DatabaseSync(upgraded.dbPath);
      try {
        assert.equal(checkDb.prepare('PRAGMA user_version').get()?.user_version, 6);
        const tables = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => String(r.name));
        for (const expected of ['sync_state', 'sync_hub_cursors', 'sync_entries', 'sync_hub_acked', 'sync_pruned']) {
          assert.ok(tables.includes(expected), `missing table ${expected}`);
        }
      } finally { checkDb.close(); }
    } finally { upgraded.close(); }
  } finally { f.close(); }
});

test('实体级原子写支持文稿/词条增量更新与 retention 清理不产生同步墓碑', () => {
  const f = fixture();
  const store = new LibraryStore(f.directory, defaultSettings());
  try {
    const expiredItem: Manuscript = { ...manuscript('expired'), date: cocoaNow() - 5 * 86400 };
    const freshItem = manuscript('fresh');
    store.upsertManuscript(expiredItem);
    store.upsertManuscript(freshItem, { id: freshItem.id, audioData: Buffer.from('fLaC-atom') });
    assert.equal(store.library.manuscripts.length, 2);
    assert.equal(store.library.manuscripts[0].hasAudio, true);

    store.updateManuscriptText(freshItem.id, '已原子编辑', { userEdited: true, deliveryNote: '已发送' });
    assert.equal(store.library.manuscripts[0].text, '已原子编辑');
    assert.deepEqual(store.getAudio(freshItem.id), Buffer.from('fLaC-atom'));

    const t1 = store.upsertTerm({ id: 't1', term: '言墨', group: 'global' });
    store.addTerms([{ id: 't2', term: 'AcpmRuntime', group: 'ai_tools' }, { id: 'dup', term: '言墨', group: 'global' }]);
    assert.deepEqual(store.library.lexicon.map(t => t.term), ['言墨', 'AcpmRuntime']);

    const { prunedIds } = store.updateSettings({ ...defaultSettings(), retention: 1 });
    assert.deepEqual(prunedIds, ['expired']);
    assert.deepEqual(store.library.manuscripts.map(m => m.id), ['fresh']);

    store.deleteTerms([t1.id]);
    assert.deepEqual(store.library.lexicon.map(t => t.term), ['AcpmRuntime']);
    assert.equal(store.deleteManuscript(freshItem.id), true);
    assert.equal(store.library.manuscripts.length, 0);
  } finally { store.close(); f.close(); }
});

test('v5 升级到 v6 补齐应用元信息列与 FTS5 trigram 触发器并自动同步增删改', () => {
  const f = fixture();
  try {
    const initial = new LibraryStore(f.directory, defaultSettings());
    initial.upsertManuscript({ ...manuscript('v5-old'), text: '今天讨论 Yanmo MCP 设计', application: '微信' });
    initial.close();

    const db = new DatabaseSync(initial.dbPath);
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS manuscripts_fts_ai;
        DROP TRIGGER IF EXISTS manuscripts_fts_ad;
        DROP TRIGGER IF EXISTS manuscripts_fts_au;
        DROP TABLE IF EXISTS manuscripts_fts;
        DROP INDEX IF EXISTS idx_manuscripts_date;
        DROP INDEX IF EXISTS idx_manuscripts_app_date;
        ALTER TABLE manuscripts DROP COLUMN app_key;
        ALTER TABLE manuscripts DROP COLUMN app_category;
        PRAGMA user_version=5;
      `);
    } finally { db.close(); }

    const upgraded = new LibraryStore(f.directory, defaultSettings());
    try {
      assert.equal(upgraded.error, '');
      const readDb = upgraded.getReadDatabase()!;
      assert.equal(readDb.prepare('PRAGMA user_version').get()?.user_version, 6);
      assert.equal(
        readDb.prepare('SELECT count(*) AS n FROM manuscripts_fts WHERE manuscripts_fts MATCH ?').get('"Yanmo"')?.n,
        1,
      );

      upgraded.upsertManuscript({
        ...manuscript('v6-new'),
        text: '下午测试 AcpmRuntime 截图转码',
        application: 'Codex',
        appKey: 'com.openai.codex',
        appCategory: 'ai_tools',
      });
      assert.equal(upgraded.library.manuscripts[0].appKey, 'com.openai.codex');
      assert.equal(upgraded.library.manuscripts[0].appCategory, 'ai_tools');
      assert.equal(
        readDb.prepare('SELECT count(*) AS n FROM manuscripts_fts WHERE manuscripts_fts MATCH ?').get('"AcpmRuntime"')?.n,
        1,
      );

      upgraded.updateManuscriptText('v6-new', '下午改测 ScreenshotRenderer 缩放');
      assert.equal(
        readDb.prepare('SELECT count(*) AS n FROM manuscripts_fts WHERE manuscripts_fts MATCH ?').get('"AcpmRuntime"')?.n,
        0,
      );
      assert.equal(
        readDb.prepare('SELECT count(*) AS n FROM manuscripts_fts WHERE manuscripts_fts MATCH ?').get('"ScreenshotRenderer"')?.n,
        1,
      );

      upgraded.deleteManuscript('v6-new');
      assert.equal(
        readDb.prepare('SELECT count(*) AS n FROM manuscripts_fts WHERE manuscripts_fts MATCH ?').get('"ScreenshotRenderer"')?.n,
        0,
      );
    } finally { upgraded.close(); }
  } finally { f.close(); }
});
