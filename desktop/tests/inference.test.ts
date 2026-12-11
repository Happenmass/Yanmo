import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InferenceService, InferenceTaskPayload } from '../inference';
import { LibraryStore } from '../store';
import {
  AUTO_STYLE,
  defaultSettings,
  DOC_POLISH_INSTRUCTION,
  IM_POLISH_INSTRUCTION,
  TaskEvent,
} from '../shared';

const promptsDir = resolve(__dirname, '../../engine');

function baseRequest(overrides: Partial<InferenceTaskPayload> = {}): InferenceTaskPayload {
  return {
    task_id: 'task-1',
    operation: 'dictation',
    text: '',
    target_language: 'en',
    asr_results: [],
    polish: true,
    style: '自然整理',
    archive_audio: false,
    acpm: defaultSettings().acpm,
    acpmToken: '',
    acpmTextReady: true,
    acpmVadReady: true,
    online: {},
    context: { application: '备忘录', category: 'document', lexicon: [], before: '', after: '' },
    ...overrides,
  };
}

test('InferenceService 调度 AcpmRuntime VAD / ASR / LLM、记录用量与归档警告，且诊断不含敏感正文', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-infer-'));
  const acpmDir = join(dir, 'acpm');
  const diagDir = join(dir, 'diag');
  const dbDir = join(dir, 'db');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(acpmDir);
  mkdirSync(dbDir);
  const store = new LibraryStore(dbDir, defaultSettings());

  let vadSegments = [{ start_ms: 0, end_ms: 1200 }];
  let vadStatus = 200;
  let chatFinish = 'stop';
  let chatContent = '今天下午三点开会';
  const calls: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];

  const acpmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ url: req.url!, headers: req.headers, body });
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [
            { id: 'qwen3-asr-1.7b', capability: 'asr', display_name: 'ASR 1.7B', installed: true, state: 'WARM' },
            { id: 'yanmo-correct-4b-cot', capability: 'llm', display_name: 'Yanmo 4B', installed: false, state: 'STOPPED' },
            { id: 'speech-vad-pyannote', capability: 'vad', display_name: 'VAD', installed: true, state: 'WARM' },
          ],
        }));
        return;
      }
      if (req.url === '/v1/models/prewarm') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      if (req.url === '/v1/audio/vad') {
        res.writeHead(vadStatus, { 'Content-Type': 'application/json' });
        res.end(vadStatus === 200
          ? JSON.stringify({ segments: vadSegments, duration_ms: 1500 })
          : JSON.stringify({ error: { code: 'INFERENCE_FAILED', message: 'vad err', request_id: 'v1', stage: 'VAD', detail: 'ERR', elapsed_ms: 1, retryable: false } }));
        return;
      }
      if (req.url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'SECRET_TRANSCRIPT 今天下午三点开回', language: 'zh', duration_ms: 1500, segments: [] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body);
        const content = parsed.prompt_cache_key === 'yanmo-correction-terms'
          ? '["沈砚","原文已有词"]'
          : parsed.prompt_cache_key === 'yanmo-translate-selection'
            ? parsed.messages[1].content.includes('⟦YANMO_CODE_0⟧')
              ? 'Keep ⟦YANMO_CODE_0⟧ here.'
              : 'Translated text'
            : chatContent;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content, reasoning_content: 'hidden' }, finish_reason: chatFinish }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }));
        return;
      }
      res.writeHead(404).end();
    });
  }).listen(0, '127.0.0.1');

  const onlineServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ url: req.url!, headers: req.headers, body });
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body);
        assert.equal(parsed.model, 'deepseek-chat');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { content: '在线纠错结果' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }));
        return;
      }
      res.writeHead(404).end();
    });
  }).listen(0, '127.0.0.1');

  try {
    await Promise.all([once(acpmServer, 'listening'), once(onlineServer, 'listening')]);
    const acpmPort = (acpmServer.address() as { port: number }).port;
    const onlinePort = (onlineServer.address() as { port: number }).port;
    writeFileSync(join(acpmDir, 'runtime.json'), JSON.stringify({
      version: 1,
      pid: process.pid,
      started_at: '2026-11-23T17:00:00Z',
      http_base_url: `http://127.0.0.1:${acpmPort}`,
      native_ipc_path: join(acpmDir, 'acpmd.sock'),
      token: 'SECRET_ACPM_TOKEN',
      platform: 'darwin-arm64',
      capabilities: ['llm', 'asr', 'tts', 'vad'],
    }));

    let archiveShouldFail = false;
    const service = new InferenceService({
      promptsDir,
      diagnosticsDir: diagDir,
      usage: store,
      acpmDataDir: acpmDir,
      archiveAudio: async () => {
        if (archiveShouldFail) throw new Error('disk full');
        return Buffer.from('fLaC_SYNTHETIC');
      },
    });

    // 1. checkStatus reflects installed states
    const status = await service.checkStatus(defaultSettings(), { online: {}, acpmToken: '' });
    assert.equal(status.connected, true);
    assert.equal(status.asrReady, true);
    assert.equal(status.textReady, false);
    assert.equal(status.vadReady, true);

    // 2. Full dictation with AcpmRuntime ASR + LLM + FLAC archive
    const events: TaskEvent[] = [];
    await service.run(
      baseRequest({ archive_audio: true }),
      Buffer.from('RIFF_WAV_AUDIO'),
      event => events.push(event),
    );
    assert.deepEqual(events.filter(e => e.event !== 'audio').map(e => e.event), ['stage', 'transcript', 'stage', 'result']);
    const audioIdx = events.findIndex(e => e.event === 'audio');
    const transcriptIdx = events.findIndex(e => e.event === 'transcript');
    const resultIdx = events.findIndex(e => e.event === 'result');
    assert.ok(audioIdx > transcriptIdx && audioIdx < resultIdx);
    assert.equal(events[transcriptIdx].asr_results?.[0].language, 'Chinese');
    assert.equal(events[audioIdx].audio_data, Buffer.from('fLaC_SYNTHETIC').toString('base64'));
    assert.equal(events[resultIdx].text, '今天下午三点开会');
    assert.equal(events[resultIdx].processed, true);

    // 3. VAD empty segments skips ASR
    vadSegments = [];
    const noSpeech: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'task-vad-empty' }), Buffer.from('RIFF_WAV'), e => noSpeech.push(e));
    assert.equal(noSpeech.at(-1)?.event, 'error');
    assert.match(noSpeech.at(-1)!.message!, /没有识别到语音/);

    // 4. VAD HTTP error gracefully falls back to ASR; archive failure emits warning but delivers result
    vadStatus = 500;
    archiveShouldFail = true;
    const fallbackEvents: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'task-vad-fallback', archive_audio: true }), Buffer.from('RIFF_WAV'), e => fallbackEvents.push(e));
    assert.equal(fallbackEvents.find(e => e.event === 'audio')?.audio_warning, '录音未保存：音频压缩失败，文字处理继续。');
    assert.equal(fallbackEvents.at(-1)?.event, 'result');
    vadStatus = 200;
    vadSegments = [{ start_ms: 0, end_ms: 1200 }];
    archiveShouldFail = false;

    // 5. Verbatim style sets processed=false
    const verbatimEvents: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'task-verbatim', style: '保留原话' }), Buffer.from('RIFF_WAV'), e => verbatimEvents.push(e));
    assert.equal(verbatimEvents.at(-1)?.processed, false);

    // 6. Selection translation protects Markdown code & short-circuits code-only
    const codeOnly: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'task-code-only', operation: 'selectionTranslation', text: '```js\n1\n```' }), undefined, e => codeOnly.push(e));
    assert.equal(codeOnly.at(-1)?.text, '```js\n1\n```');

    const mdTranslate: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'task-md', operation: 'selectionTranslation', text: '保留 `foo()` 在这里。' }), undefined, e => mdTranslate.push(e));
    assert.equal(mdTranslate.at(-1)?.text, 'Keep `foo()` here.');

    // 7. Online text override delivers output and tracks usage
    const deepseekEvents: TaskEvent[] = [];
    await service.run(baseRequest({
      task_id: 'task-ds',
      operation: 'polish',
      text: '原文',
      acpmTextReady: false,
      online: { text: { base_url: `http://127.0.0.1:${onlinePort}/v1`, model: 'deepseek-chat', api_key: 'SECRET_API_KEY' } },
    }), undefined, e => deepseekEvents.push(e));
    assert.equal(deepseekEvents.at(-1)?.text, '在线纠错结果');

    // 8. Truncated finish_reason='length' rejects output
    chatFinish = 'length';
    const truncated: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'task-trunc', operation: 'polish', text: '原文' }), undefined, e => truncated.push(e));
    assert.equal(truncated.at(-1)?.event, 'error');
    assert.match(truncated.at(-1)!.message!, /长度上限/);
    chatFinish = 'stop';

    // 9. Correction terms extraction: short-circuits non-substantive edits & filters terms already verbatim in original
    const skippedCallsBefore = calls.length;
    assert.deepEqual(
      await service.extractCorrectionTerms('明天联系沈砚。', '\u200B明天联系沈砚。\n补充一句', defaultSettings(), { online: {}, acpmToken: '' }),
      [],
    );
    assert.equal(calls.length, skippedCallsBefore);
    const terms = await service.extractCorrectionTerms('原文已有词 联系沈言', '原文已有词 联系沈砚', defaultSettings(), { online: {}, acpmToken: '' });
    assert.deepEqual(terms, ['沈砚']);

    // 10. Abort/cancel emits cancelled
    const abort = new AbortController();
    abort.abort();
    const cancelled: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'task-cancel' }), Buffer.from('RIFF_WAV'), e => cancelled.push(e), abort.signal);
    assert.equal(cancelled.at(-1)?.event, 'cancelled');

    // Verify SQLite usage & content-free diagnostics
    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      const usageCount = Number(db.prepare("SELECT count(*) AS n FROM llm_usage_events WHERE status='response'").get()!.n);
      assert.ok(usageCount >= 4);
    } finally { db.close(); }

    const diagLog = readFileSync(join(diagDir, 'inference.jsonl'), 'utf8');
    assert.ok(diagLog.includes('task_start'));
    assert.ok(!diagLog.includes('SECRET_TRANSCRIPT'));
    assert.ok(!diagLog.includes('SECRET_ACPM_TOKEN'));
    assert.ok(!diagLog.includes('SECRET_API_KEY'));
  } finally {
    store.close();
    acpmServer.close();
    onlineServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('InferenceService 对 api.deepseek.com 注入 thinking 与 reasoning_effort', async () => {
  let capturedBody: Record<string, unknown> | undefined;
  const service = new InferenceService({
    promptsDir,
    fetchImpl: (async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        choices: [{ index: 0, message: { content: '完成' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch,
  });
  const events: TaskEvent[] = [];
  await service.run(baseRequest({
    operation: 'polish',
    text: '待整理',
    acpmTextReady: false,
    online: { text: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', api_key: 'sk' } },
  }), undefined, e => events.push(e));
  assert.equal(events.at(-1)?.text, '完成');
  assert.deepEqual(capturedBody?.thinking, { type: 'enabled' });
  assert.equal(capturedBody?.reasoning_effort, 'low');
});

test('InferenceService.transcribeSegment 拼接前置上下文、执行 Pyannote 空音频门控并避免重复 vad_filter', async () => {
  let vadSegments: { start_ms: number; end_ms: number }[] = [];
  const transcribeCalls: { prompt?: string; vad_filter?: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/audio/vad') {
      res.end(JSON.stringify({ segments: vadSegments, duration_ms: 800 }));
      return;
    }
    if (req.url === '/v1/audio/transcriptions') {
      const promptMatch = bodyText.match(/name="prompt"\r\n\r\n([\s\S]*?)\r\n--/);
      const vadMatch = bodyText.match(/name="vad_filter"\r\n\r\n([\s\S]*?)\r\n--/);
      transcribeCalls.push({ prompt: promptMatch?.[1], vad_filter: vadMatch?.[1] });
      res.end(JSON.stringify({ text: '下一句识别结果', language: 'Chinese' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const service = new InferenceService({ promptsDir });
    const req = baseRequest({
      asr_hotwords: ['言墨'],
      acpm: { ...defaultSettings().acpm, mode: 'remote', remoteBaseURL: baseUrl, vadEnabled: true },
      acpmToken: 'test-token',
      acpmVadReady: true,
      context: { application: '备忘录', category: 'document', lexicon: [], before: '编辑器前缀', after: '' },
    });

    // 1. Empty Pyannote VAD result skips ASR cleanly without throwing
    vadSegments = [];
    const empty = await service.transcribeSegment(req, Buffer.from('RIFF_WAV'), '前一段已识别');
    assert.equal(empty.text, '');
    assert.equal(transcribeCalls.length, 0);

    // 2. Non-empty Pyannote VAD chains context and sends vad_filter=false
    vadSegments = [{ start_ms: 40, end_ms: 720 }];
    const hit = await service.transcribeSegment(req, Buffer.from('RIFF_WAV'), '前一段已识别');
    assert.equal(hit.text, '下一句识别结果');
    assert.equal(hit.language, 'Chinese');
    assert.equal(transcribeCalls.length, 1);
    assert.equal(transcribeCalls[0].vad_filter, 'false');
    assert.match(transcribeCalls[0].prompt!, /Hotwords: 言墨/);
    assert.match(transcribeCalls[0].prompt!, /编辑器前缀前一段已识别/);
  } finally {
    server.close();
  }
});

test('InferenceService 向 ASR 传入热词，润色排除词库，翻译与保留原话传入作用域词名', async () => {
  const asrPrompts: (string | null)[] = [];
  const chatPayloads: Record<string, unknown>[] = [];
  const service = new InferenceService({
    promptsDir,
    fetchImpl: (async (url, init) => {
      const urlString = String(url);
      if (urlString.endsWith('/audio/transcriptions')) {
        const form = init?.body as FormData;
        const prompt = form.get('prompt');
        asrPrompts.push(typeof prompt === 'string' ? prompt : null);
        return new Response(JSON.stringify({ text: '测试言墨识别' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlString.endsWith('/chat/completions')) {
        const parsed = JSON.parse(String(init?.body));
        chatPayloads.push(JSON.parse(String(parsed.messages[1].content)));
        return new Response(JSON.stringify({
          choices: [{ index: 0, message: { content: '测试输出' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${urlString}`);
    }) as typeof fetch,
  });

  const online = {
    asr: { base_url: 'https://api.example.com/v1', model: 'whisper-1', api_key: 'sk' },
    text: { base_url: 'https://api.example.com/v1', model: 'qwen-plus', api_key: 'sk' },
  };
  const contextWithLexicon = {
    application: '备忘录',
    category: 'document',
    lexicon: [{ term: '言墨' }],
    before: '',
    after: '',
  };

  // 1. dictation (polish)
  await service.run(baseRequest({
    task_id: 't-dictation-polish',
    operation: 'dictation',
    style: '自然整理',
    asr_hotwords: ['言墨'],
    acpmTextReady: false,
    online,
    context: contextWithLexicon,
  }), Buffer.from('RIFF_WAV'), () => {});

  // 2. dictation (verbatim)
  await service.run(baseRequest({
    task_id: 't-dictation-verbatim',
    operation: 'dictation',
    style: '保留原话',
    pretranscribed: true,
    text: '原文',
    asr_hotwords: ['言墨'],
    acpmTextReady: false,
    online: { text: online.text },
    context: contextWithLexicon,
  }), undefined, () => {});

  // 3. manual polish
  await service.run(baseRequest({
    task_id: 't-polish',
    operation: 'polish',
    text: '原文',
    asr_hotwords: ['言墨'],
    acpmTextReady: false,
    online: { text: online.text },
    context: contextWithLexicon,
  }), undefined, () => {});

  // 4. voiceTranslation
  await service.run(baseRequest({
    task_id: 't-voice-trans',
    operation: 'voiceTranslation',
    pretranscribed: true,
    text: '你好',
    target_language: 'en',
    asr_hotwords: ['言墨'],
    acpmTextReady: false,
    online: { text: online.text },
    context: contextWithLexicon,
  }), undefined, () => {});

  // 5. selectionTranslation
  await service.run(baseRequest({
    task_id: 't-selection-trans',
    operation: 'selectionTranslation',
    text: '你好',
    target_language: 'en',
    acpmTextReady: false,
    online: { text: online.text },
    context: contextWithLexicon,
  }), undefined, () => {});

  assert.equal(asrPrompts.length, 1);
  assert.match(asrPrompts[0]!, /Hotwords: 言墨/);
  assert.equal(chatPayloads.length, 5);
  assert.equal(Object.hasOwn(chatPayloads[0].AUDIO_CONTEXT as object, 'lexicon'), false);
  assert.deepEqual((chatPayloads[1].CONTEXT as { lexicon: unknown[] }).lexicon, [{ term: '言墨' }]);
  assert.equal(Object.hasOwn(chatPayloads[2].AUDIO_CONTEXT as object, 'lexicon'), false);
  assert.deepEqual((chatPayloads[3].CONTEXT as { lexicon: unknown[] }).lexicon, [{ term: '言墨' }]);
  assert.deepEqual((chatPayloads[4].GLOSSARY), [{ term: '言墨' }]);
});

test('InferenceService 流式 ASR 预览在旧版 404 或在线 ASR 下优雅降级并始终传 language=auto', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-stream-infer-'));
  let return404 = true;
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push({ url: req.url!, body });
      if (return404) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found', request_id: 'r1', stage: 'HTTP_ADMISSION', detail: '404', elapsed_ms: 0, retryable: false } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/v1/audio/transcriptions/stream/start') {
        res.end(JSON.stringify({ session_id: 's-live', model: 'qwen3-asr-1.7b', sample_rate: 16000 }));
      } else if (req.url === '/v1/audio/transcriptions/stream/chunk') {
        res.end(JSON.stringify({ session_id: 's-live', confirmed_text: '早上', provisional_text: '好', language: 'Chinese', decode_ms: 9 }));
      } else if (req.url === '/v1/audio/transcriptions/stream/finish') {
        res.end(JSON.stringify({ session_id: 's-live', text: '早上好用言墨。', language: 'Chinese', decode_ms: 12 }));
      } else {
        res.end(JSON.stringify({ session_id: 's-live', status: 'ok' }));
      }
    });
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const service = new InferenceService({ promptsDir });
    const req = baseRequest({
      acpm: { mode: 'remote', remoteBaseURL: `http://127.0.0.1:${port}`, asrModel: 'qwen3-asr-1.7b', textModel: 'yanmo-correct-4b-cot', vadEnabled: true },
      acpmToken: 'tok',
      online: {},
      context: { application: 'Notes', category: 'document', lexicon: [], before: '会议纪要', after: '' },
      asr_hotwords: ['言墨', 'AcpmRuntime'],
    });

    // Online ASR skips local stream preview & finish
    const onlineReq = baseRequest({ ...req, online: { asr: { base_url: 'https://api.example.com/v1', model: 'whisper-1', api_key: 'k' } } });
    assert.equal(await service.startAsrStream(onlineReq), null);
    assert.equal(await service.finishAsrStream(onlineReq, 's-live'), null);

    // Older AcpmRuntime returning 404 degrades gracefully to null
    assert.equal(await service.startAsrStream(req), null);
    assert.equal(await service.finishAsrStream(req, 's-live'), null);

    // Newer AcpmRuntime succeeds and passes language: 'auto' + Hotwords/before prompt
    return404 = false;
    const started = await service.startAsrStream(req, '');
    assert.deepEqual(started, { sessionId: 's-live', model: 'qwen3-asr-1.7b' });
    const chunk = await service.feedAsrStreamChunk(req, 's-live', 'AAAA');
    assert.deepEqual(chunk, { confirmedText: '早上', provisionalText: '好' });
    await service.resetAsrStream(req, 's-live', '前一段识别正文');
    const finished = await service.finishAsrStream(req, 's-live', { pcm16Base64: 'BBBB', closeAfter: true });
    assert.deepEqual(finished, {
      text: '早上好用言墨。',
      engine: 'qwen3-asr-1.7b',
      language: 'Chinese',
      languageSource: 'detected',
    });
    await service.closeAsrStream(req, 's-live');
    const startReq = requests.filter(r => r.url === '/v1/audio/transcriptions/stream/start').at(-1);
    const resetReq = requests.filter(r => r.url === '/v1/audio/transcriptions/stream/reset').at(-1);
    assert.equal(startReq?.body.language, 'auto');
    assert.match(String(startReq?.body.prompt), /会议纪要/);
    assert.match(String(startReq?.body.prompt), /Hotwords: 言墨, AcpmRuntime/);
    assert.match(String(resetReq?.body.prompt), /前一段识别正文/);
    assert.match(String(resetReq?.body.prompt), /Hotwords: 言墨, AcpmRuntime/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('InferenceService 按应用自动切换默认风格且本地/在线模型共用统一 INSTRUCTION', async () => {
  const sentPayloads: Record<string, unknown>[] = [];
  const service = new InferenceService({
    promptsDir,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      const urlString = String(url);
      if (urlString.endsWith('/chat/completions')) {
        const parsed = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        sentPayloads.push(JSON.parse(parsed.messages[1]!.content) as Record<string, unknown>);
        return new Response(JSON.stringify({
          choices: [{ index: 0, message: { content: '测试输出' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${urlString}`);
    }) as typeof fetch,
  });

  const onlineGeneral = {
    text: { base_url: 'https://api.example.com/v1', model: 'deepseek-chat', api_key: 'sk' },
  };
  const onlineSpecialized = {
    text: { base_url: 'https://api.example.com/v1', model: 'yanmo-correct-4b-cot', api_key: 'sk' },
  };
  const cases = [
    // Both online general models and specialized yanmo-correct models receive the same unified INSTRUCTION
    { style: AUTO_STYLE, category: 'messaging', application: '微信', online: onlineGeneral, expectedInstruction: IM_POLISH_INSTRUCTION },
    { style: AUTO_STYLE, category: 'document', application: 'Notion', online: onlineGeneral, expectedInstruction: DOC_POLISH_INSTRUCTION },
    { style: AUTO_STYLE, category: 'ai_tools', application: 'Antigravity', online: onlineGeneral, expectedInstruction: '' },
    { style: AUTO_STYLE, category: 'general', application: 'Safari', online: onlineGeneral, expectedInstruction: '' },
    { style: '即时消息', category: 'ai_tools', application: 'Antigravity', online: onlineGeneral, expectedInstruction: IM_POLISH_INSTRUCTION },
    { style: '自然整理', category: 'messaging', application: '微信', online: onlineGeneral, expectedInstruction: '' },
    { style: AUTO_STYLE, category: 'messaging', application: '微信', online: onlineSpecialized, expectedInstruction: IM_POLISH_INSTRUCTION },
    { style: AUTO_STYLE, category: 'document', application: 'Notion', online: onlineSpecialized, expectedInstruction: DOC_POLISH_INSTRUCTION },
    { style: AUTO_STYLE, category: 'ai_tools', application: 'Antigravity', online: onlineSpecialized, expectedInstruction: '' },
  ];

  for (const [idx, item] of cases.entries()) {
    await service.run(baseRequest({
      task_id: `t-auto-style-${idx}`,
      operation: 'dictation',
      style: item.style,
      pretranscribed: true,
      text: '其实今天下午测试先按这个方案来。',
      acpmTextReady: false,
      online: item.online,
      context: { application: item.application, category: item.category, lexicon: [], before: '', after: '' },
    }), undefined, () => {});
  }

  assert.equal(sentPayloads.length, cases.length);
  for (const [idx, item] of cases.entries()) {
    assert.equal(sentPayloads[idx]!.INSTRUCTION, item.expectedInstruction);
  }

  // Local AcpmRuntime (yanmo-correct-4b-cot) uses the exact same unified instructions over local HTTP
  const acpmPayloads: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: Array<{ content: string }> };
      acpmPayloads.push(JSON.parse(parsed.messages[1]!.content) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { content: '本地输出' }, finish_reason: 'stop' }],
      }));
    });
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const localService = new InferenceService({ promptsDir });
    const acpm = { ...defaultSettings().acpm, mode: 'remote' as const, remoteBaseURL: `http://127.0.0.1:${port}` };
    for (const [idx, category] of (['messaging', 'document'] as const).entries()) {
      await localService.run(baseRequest({
        task_id: `t-acpm-style-${idx}`,
        operation: 'dictation',
        style: AUTO_STYLE,
        pretranscribed: true,
        text: '测试一下。',
        acpm,
        acpmToken: 'tok',
        acpmTextReady: true,
        online: {},
        context: { application: category === 'messaging' ? '微信' : 'Obsidian', category, lexicon: [], before: '', after: '' },
      }), undefined, () => {});
    }
    assert.equal(acpmPayloads.length, 2);
    assert.equal(acpmPayloads[0]!.INSTRUCTION, IM_POLISH_INSTRUCTION);
    assert.equal(acpmPayloads[1]!.INSTRUCTION, DOC_POLISH_INSTRUCTION);
  } finally {
    server.close();
  }
});

test('InferenceService 并发执行音频归档与文字润色，不等待 FLAC 完成即发起 LLM 请求', async () => {
  let releaseArchive!: () => void;
  let archiveSettled = false;
  let chatCalledBeforeArchive = false;

  const service = new InferenceService({
    promptsDir,
    archiveAudio: async () => {
      await new Promise<void>(resolve => { releaseArchive = resolve; });
      archiveSettled = true;
      return Buffer.from('fLaC_DELAYED');
    },
    fetchImpl: (async (url) => {
      const u = String(url);
      if (u.endsWith('/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '并发测试原文' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.endsWith('/chat/completions')) {
        chatCalledBeforeArchive = !archiveSettled;
        releaseArchive();
        return new Response(JSON.stringify({
          choices: [{ index: 0, message: { content: '并发测试正文' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    }) as typeof fetch,
  });

  const events: TaskEvent[] = [];
  await service.run(
    baseRequest({
      archive_audio: true,
      acpmTextReady: false,
      online: {
        asr: { base_url: 'https://api.example.com/v1', model: 'whisper-1', api_key: 'sk' },
        text: { base_url: 'https://api.example.com/v1', model: 'deepseek-chat', api_key: 'sk' },
      },
    }),
    Buffer.from('RIFF_WAV'),
    e => events.push(e),
  );
  assert.equal(chatCalledBeforeArchive, true);
  assert.equal(events.find(e => e.event === 'audio')?.audio_data, Buffer.from('fLaC_DELAYED').toString('base64'));
  assert.equal(events.at(-1)?.text, '并发测试正文');
});

test('InferenceService prefillPolish 命中后使用 yanmo-polish-live，前缀变化时安全回退 yanmo-polish，且透传 enable_thinking', async () => {
  const seenPrefills: Record<string, unknown>[] = [];
  const seenChatBodies: Record<string, unknown>[] = [];
  const service = new InferenceService({
    promptsDir,
    fetchImpl: (async (url, init) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (u.endsWith('/v1/chat/prefill')) {
        seenPrefills.push(body);
        return new Response(JSON.stringify({
          model: 'yanmo-correct-4b-cot',
          prefix_tokens: 1050,
          kv_cache_hit: true,
          prefill_ms: 82.5,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/v1/chat/completions')) {
        seenChatBodies.push(body);
        return new Response(JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: '润色输出' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1080, completion_tokens: 18, total_tokens: 1098 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    }) as typeof fetch,
  });

  const acpm = { mode: 'remote' as const, remoteBaseURL: 'http://127.0.0.1:18799', asrModel: 'qwen3-asr-1.7b', textModel: 'yanmo-correct-4b-cot', vadEnabled: false };
  const req1 = baseRequest({
    task_id: 'task-pf-1',
    acpm,
    acpmToken: 'tok',
    acpmTextReady: true,
    pretranscribed: true,
    text: '语音测试一下',
    asr_results: [{ engine_name: 'qwen3-asr-1.7b', transcript: '语音测试一下', language: 'Chinese', language_source: 'detected' }],
    context: { application: 'Notes', category: 'general', lexicon: [], before: '上下文A', after: '' },
  });

  assert.equal(await service.prefillPolish(req1), 'yanmo-polish-live');
  assert.equal(seenPrefills.length, 1);
  assert.equal(seenPrefills[0].prompt_cache_key, 'yanmo-polish-live');
  assert.equal(seenPrefills[0].base_cache_key, 'yanmo-polish');
  assert.equal(seenPrefills[0].enable_thinking, true);

  await service.run(req1, undefined, () => {});
  assert.equal(seenChatBodies.at(-1)?.prompt_cache_key, 'yanmo-polish-live');

  // When context changes after prefill, run() must safely fall back to 'yanmo-polish'.
  const req2 = baseRequest({ ...req1, task_id: 'task-pf-2' });
  assert.equal(await service.prefillPolish(req2), 'yanmo-polish-live');
  await service.run({ ...req2, context: { ...req2.context, before: '上下文已改变' } }, undefined, () => {});
  assert.equal(seenChatBodies.at(-1)?.prompt_cache_key, 'yanmo-polish');

  // AcpmInferenceClient forwards explicit enableThinking when supplied.
  const client = new (await import('../acpm-inference')).AcpmInferenceClient({
    mode: 'remote',
    remoteBaseURL: 'http://127.0.0.1:18799',
    remoteToken: 'tok',
    fetchImpl: (async (url, init) => {
      seenChatBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch,
  });
  await client.chatCompletions({
    model: 'yanmo-correct-4b-cot',
    messages: [{ role: 'user', content: 'hi' }],
    enableThinking: false,
  });
  assert.equal(seenChatBodies.at(-1)?.enable_thinking, false);
});

test('InferenceService checkStatus 与 prewarm 正确处理 sensevoice-small 状态与预热条件', async () => {
  let installed = true;
  const prewarmCalls: { models: string[]; prompt_cache_keys?: string[] }[] = [];
  const service = new InferenceService({
    promptsDir,
    fetchImpl: (async (url, init) => {
      const u = String(url);
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          models: [
            { id: 'qwen3-asr-1.7b', capability: 'asr', display_name: 'Qwen3-ASR 1.7B', installed: true, state: 'WARM' },
            { id: 'sensevoice-small', capability: 'asr', display_name: 'SenseVoice Small (CPU)', installed, state: 'STOPPED' },
            { id: 'yanmo-correct-4b-cot', capability: 'llm', display_name: 'Yanmo 4B', installed: true, state: 'WARM' },
            { id: 'speech-vad-pyannote', capability: 'vad', display_name: 'VAD', installed: true, state: 'WARM' },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/v1/models/prewarm')) {
        prewarmCalls.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    }) as typeof fetch,
  });

  const settings = defaultSettings();
  settings.acpm = { ...settings.acpm, mode: 'remote', remoteBaseURL: 'http://127.0.0.1:18799' };
  const secrets = { online: {}, acpmToken: 'tok' };

  const statusReady = await service.checkStatus(settings, secrets);
  assert.equal(statusReady.secondaryAsrReady, true);

  installed = false;
  const statusMissing = await service.checkStatus(settings, secrets);
  assert.equal(statusMissing.secondaryAsrReady, false);

  await service.prewarm(settings, secrets, 'dictation', { skipAsr: true, includeSecondaryAsr: true });
  assert.deepEqual(prewarmCalls.at(-1)?.models, ['yanmo-correct-4b-cot', 'sensevoice-small']);

  await service.prewarm(settings, secrets, 'voiceTranslation', { includeSecondaryAsr: true });
  assert.deepEqual(prewarmCalls.at(-1)?.models, ['yanmo-correct-4b-cot', 'qwen3-asr-1.7b', 'sensevoice-small']);

  const noPolish = { ...settings, polishEnabled: false };
  await service.prewarm(noPolish, secrets, 'dictation', { includeSecondaryAsr: true });
  assert.deepEqual(prewarmCalls.at(-1)?.models, ['qwen3-asr-1.7b']);

  const onlineAsr = { ...settings, online: { ...settings.online, asr: { enabled: true, baseURL: 'https://api.example.com/v1', model: 'whisper-1' } } };
  await service.prewarm(onlineAsr, secrets, 'dictation', { includeSecondaryAsr: true });
  assert.deepEqual(prewarmCalls.at(-1)?.models, ['yanmo-correct-4b-cot']);

  const sensePrimary = { ...settings, acpm: { ...settings.acpm, asrModel: 'sensevoice-small' } };
  await service.prewarm(sensePrimary, secrets, 'dictation', { includeSecondaryAsr: true });
  assert.deepEqual(prewarmCalls.at(-1)?.models, ['yanmo-correct-4b-cot', 'sensevoice-small']);

  await service.prewarm(settings, secrets, 'selectionTranslation', { includeSecondaryAsr: true });
  assert.deepEqual(prewarmCalls.at(-1)?.models, ['yanmo-correct-4b-cot']);
});

test('InferenceService 中英文听写与口述翻译自动运行 SenseVoice 第二路复核并保持 prefill KV 缓存命中', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-secondary-'));
  const diagDir = join(dir, 'diag');
  try {
    let primaryLang = 'zh';
    let primaryText = 'SECRET_PRIMARY 预算三千五百元';
    let secondaryText = 'SECRET_SECONDARY 预算3500元';
    let secondaryStatus = 200;
    let cancelAfterSecondaryStart: (() => void) | undefined;
    const asrCalls: FormData[] = [];
    const chatBodies: Record<string, unknown>[] = [];

    const service = new InferenceService({
      promptsDir,
      diagnosticsDir: diagDir,
      fetchImpl: (async (url, init) => {
        const u = String(url);
        if (u.endsWith('/v1/chat/prefill')) {
          return new Response(JSON.stringify({
            model: 'yanmo-correct-4b-cot',
            prefix_tokens: 900,
            kv_cache_hit: true,
            prefill_ms: 40,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.endsWith('/v1/audio/transcriptions')) {
          const form = init?.body as FormData;
          asrCalls.push(form);
          const model = String(form.get('model'));
          if (model === 'sensevoice-small') {
            cancelAfterSecondaryStart?.();
            if (secondaryStatus !== 200) {
              return new Response(JSON.stringify({ error: { code: 'INFERENCE_FAILED', message: 'sv fail', request_id: 'sv1', stage: 'INFERENCE', detail: 'ERR', elapsed_ms: 5, retryable: false } }), {
                status: secondaryStatus,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            return new Response(JSON.stringify({ text: secondaryText, language: String(form.get('language')), duration_ms: 1200 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ text: primaryText, language: primaryLang, duration_ms: 1200 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith('/v1/chat/completions')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          chatBodies.push(body);
          return new Response(JSON.stringify({
            choices: [{ index: 0, message: { role: 'assistant', content: '预算3500元' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected URL: ${u}`);
      }) as typeof fetch,
    });

    const acpm = { mode: 'remote' as const, remoteBaseURL: 'http://127.0.0.1:18799', asrModel: 'qwen3-asr-1.7b', textModel: 'yanmo-correct-4b-cot', vadEnabled: false };
    const wav = Buffer.from('RIFF_WAV');

    // 1. Chinese pretranscribed dictation with prefill -> reviewing -> SenseVoice zh -> yanmo-polish-live
    const preReq = baseRequest({
      task_id: 'sv-zh-prefill',
      acpm,
      acpmToken: 'tok',
      acpmSecondaryAsrReady: true,
      pretranscribed: true,
      text: primaryText,
      asr_results: [{ engine_name: 'qwen3-asr-1.7b', transcript: primaryText, language: 'Chinese', language_source: 'detected' }],
      asr_hotwords: ['言墨热词'],
      context: { application: 'Notes', category: 'general', lexicon: [{ term: '言墨热词' }], before: '前文', after: '' },
    });
    assert.equal(await service.prefillPolish(preReq), 'yanmo-polish-live');
    const zhEvents: TaskEvent[] = [];
    await service.run(preReq, wav, e => zhEvents.push(e));
    assert.deepEqual(zhEvents.map(e => e.event === 'stage' ? `stage:${e.stage}` : e.event), [
      'transcript', 'stage:reviewing', 'transcript', 'stage:polishing', 'result',
    ]);
    const svForm = asrCalls.at(-1)!;
    assert.equal(svForm.get('model'), 'sensevoice-small');
    assert.equal(svForm.get('language'), 'zh');
    assert.equal(svForm.get('vad_filter'), 'true');
    assert.equal(svForm.get('prompt'), null);
    const updatedTranscript = zhEvents.filter(e => e.event === 'transcript').at(-1)!;
    assert.deepEqual(updatedTranscript.asr_results, [
      { engine_name: 'qwen3-asr-1.7b', transcript: primaryText, language: 'Chinese', language_source: 'detected' },
      { engine_name: 'SenseVoice Small', transcript: secondaryText, language: 'Chinese', language_source: 'forced' },
    ]);
    const polishBody = chatBodies.at(-1)!;
    assert.equal(polishBody.prompt_cache_key, 'yanmo-polish-live');
    const polishUser = JSON.parse((polishBody.messages as { content: string }[])[1].content);
    assert.equal(polishUser.ASR_RESULTS.length, 2);
    assert.equal(polishUser.ASR_RESULTS[1].engine_name, 'SenseVoice Small');

    // 2. English full-clip voiceTranslation -> reviewing -> SenseVoice en -> translate payload has both candidates
    primaryLang = 'en';
    primaryText = 'Budget is 3500 yuan';
    secondaryText = 'Budget is 3500 yuan.';
    asrCalls.length = 0;
    const enEvents: TaskEvent[] = [];
    await service.run(baseRequest({
      task_id: 'sv-en-vt',
      operation: 'voiceTranslation',
      target_language: 'zh-Hans',
      acpm,
      acpmToken: 'tok',
      acpmSecondaryAsrReady: true,
    }), wav, e => enEvents.push(e));
    assert.deepEqual(enEvents.map(e => e.event === 'stage' ? `stage:${e.stage}` : e.event), [
      'stage:transcribing', 'transcript', 'stage:reviewing', 'transcript', 'stage:translating', 'result',
    ]);
    assert.equal(asrCalls.length, 2);
    assert.equal(asrCalls[1].get('model'), 'sensevoice-small');
    assert.equal(asrCalls[1].get('language'), 'en');
    const vtUser = JSON.parse((chatBodies.at(-1)!.messages as { content: string }[])[1].content);
    assert.equal(vtUser.ASR_RESULTS.length, 2);

    // 3. Skip cases: Japanese, unknown language, polish=false, no text capability, secondaryAsrReady=false, online.asr, primary=sensevoice-small
    asrCalls.length = 0;
    primaryLang = 'ja';
    primaryText = '今日は会議があります';
    await service.run(baseRequest({ task_id: 'skip-ja', acpm, acpmToken: 'tok', acpmSecondaryAsrReady: true }), wav, () => {});
    assert.equal(asrCalls.length, 1);

    asrCalls.length = 0;
    primaryLang = 'auto';
    primaryText = '未知语种';
    await service.run(baseRequest({ task_id: 'skip-unknown', acpm, acpmToken: 'tok', acpmSecondaryAsrReady: true }), wav, () => {});
    assert.equal(asrCalls.length, 1);

    primaryLang = 'zh';
    primaryText = '测试文本';
    for (const [label, override] of [
      ['no-polish', { polish: false }],
      ['no-text', { acpmTextReady: false }],
      ['not-ready', { acpmSecondaryAsrReady: false }],
      ['primary-sv', { acpm: { ...acpm, asrModel: 'sensevoice-small' } }],
    ] as [string, Partial<InferenceTaskPayload>][]) {
      asrCalls.length = 0;
      await service.run(baseRequest({ task_id: `skip-${label}`, acpm, acpmToken: 'tok', acpmSecondaryAsrReady: true, ...override }), wav, () => {});
      assert.equal(asrCalls.length, 1, `should skip secondary ASR for ${label}`);
    }

    asrCalls.length = 0;
    await service.run(baseRequest({
      task_id: 'skip-online-asr',
      acpm,
      acpmToken: 'tok',
      acpmSecondaryAsrReady: true,
      online: { asr: { base_url: 'https://api.example.com/v1', model: 'whisper-1', api_key: 'sk' } },
    }), wav, () => {});
    assert.equal(asrCalls.length, 1);
    assert.equal(asrCalls[0].get('model'), 'whisper-1');

    // 4. Graceful fallback on HTTP 500 or empty secondary transcript + diagnostic privacy
    primaryLang = 'zh';
    primaryText = 'SECRET_PRIMARY 主路原文';
    secondaryStatus = 500;
    const errFallbackEvents: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'sv-err', acpm, acpmToken: 'tok', acpmSecondaryAsrReady: true }), wav, e => errFallbackEvents.push(e));
    assert.equal(errFallbackEvents.at(-1)?.event, 'result');
    assert.equal(errFallbackEvents.filter(e => e.event === 'transcript').length, 1);

    secondaryStatus = 200;
    secondaryText = '   ';
    const emptyFallbackEvents: TaskEvent[] = [];
    await service.run(baseRequest({ task_id: 'sv-empty', acpm, acpmToken: 'tok', acpmSecondaryAsrReady: true }), wav, e => emptyFallbackEvents.push(e));
    assert.equal(emptyFallbackEvents.at(-1)?.event, 'result');
    assert.equal(emptyFallbackEvents.filter(e => e.event === 'transcript').length, 1);

    const diagText = readFileSync(join(diagDir, 'inference.jsonl'), 'utf8');
    assert.equal(diagText.includes('SECRET_PRIMARY'), false);
    assert.equal(diagText.includes('SECRET_SECONDARY'), false);

    // 5. Cancellation during reviewing emits cancelled
    secondaryText = 'SECRET_SECONDARY';
    const abortCtrl = new AbortController();
    cancelAfterSecondaryStart = () => abortCtrl.abort();
    const cancelEvents: TaskEvent[] = [];
    await service.run(
      baseRequest({ task_id: 'sv-cancel', acpm, acpmToken: 'tok', acpmSecondaryAsrReady: true }),
      wav,
      e => cancelEvents.push(e),
      abortCtrl.signal,
    );
    assert.equal(cancelEvents.at(-1)?.event, 'cancelled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('InferenceService 仅在稀疏音近命中时向 AUDIO_CONTEXT 注入 lexicon_candidates，未命中时复用 polish_prefill 前缀缓存', async () => {
  const seenPayloads: Array<{ payload: Record<string, unknown>; cacheKey?: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/v1/chat/prefill') {
        res.end(JSON.stringify({ cache_key: String(body.cache_key), prompt_tokens: 100 }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const msgs = body.messages as Array<{ role: string; content: string }>;
        seenPayloads.push({
          payload: JSON.parse(msgs[1].content) as Record<string, unknown>,
          cacheKey: body.prompt_cache_key as string | undefined,
        });
        res.end(JSON.stringify({ choices: [{ message: { content: '完成正文' }, finish_reason: 'stop' }] }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const service = new InferenceService({ promptsDir });
    const acpm = { mode: 'remote' as const, remoteBaseURL: `http://127.0.0.1:${port}`, asrModel: 'qwen3-asr-1.7b', textModel: 'yanmo-correct-4b-cot', vadEnabled: false };
    const polishLexicon = [
      { term: '言墨', group: 'ai_tools', matchCount: 20 },
      { term: 'AcpmRuntime', group: 'ai_tools', matchCount: 10 },
    ];

    // 1. Prefill followed by non-matching utterance -> omits lexicon_candidates and reuses prefill cacheKey
    const hitReq = baseRequest({
      task_id: 't-miss',
      acpm,
      acpmToken: 'tok',
      acpmTextReady: true,
      pretranscribed: true,
      text: '今天天气真好。',
      polish_lexicon: polishLexicon,
      context: { application: 'Antigravity', category: 'ai_tools', lexicon: [], before: '', after: '' },
    });
    const cacheKey = await service.prefillPolish(hitReq);
    assert.ok(cacheKey);
    await service.run(hitReq, undefined, () => {});
    assert.equal(seenPayloads.length, 1);
    const missAudioCtx = seenPayloads[0].payload.AUDIO_CONTEXT as Record<string, unknown>;
    assert.equal(Object.hasOwn(missAudioCtx, 'lexicon'), false);
    assert.equal(Object.hasOwn(missAudioCtx, 'lexicon_candidates'), false);
    assert.equal(seenPayloads[0].cacheKey, cacheKey);

    // 2. Matching homophone utterance -> injects lexicon_candidates=['言墨'] and bypasses prefill prefix mismatch cleanly
    const rescueReq = baseRequest({
      task_id: 't-hit',
      acpm,
      acpmToken: 'tok',
      acpmTextReady: true,
      pretranscribed: true,
      text: '我觉得研墨效果不错。',
      asr_results: [
        { engine_name: 'qwen3-asr-1.7b', transcript: '我觉得研墨效果不错。' },
        { engine_name: 'SenseVoice Small', transcript: '我觉得研磨效果不错。' },
      ],
      polish_lexicon: polishLexicon,
      context: { application: 'Antigravity', category: 'ai_tools', lexicon: [], before: '', after: '' },
    });
    const hitCacheKey = await service.prefillPolish(rescueReq);
    assert.ok(hitCacheKey);
    await service.run(rescueReq, undefined, () => {});
    assert.equal(seenPayloads.length, 2);
    const hitAudioCtx = seenPayloads[1].payload.AUDIO_CONTEXT as Record<string, unknown>;
    assert.equal(Object.hasOwn(hitAudioCtx, 'lexicon'), false);
    assert.deepEqual(hitAudioCtx.lexicon_candidates, ['言墨']);
    assert.equal(seenPayloads[1].cacheKey, 'yanmo-polish');
  } finally {
    server.close();
  }
});
