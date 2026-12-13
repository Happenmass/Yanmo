import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Controller } from '../controller';
import { LibraryStore } from '../store';
import { AcpmRuntimeInfo, checkOnlineURL, defaultAcpmInfo, defaultSettings, localDayKey, TaskEvent } from '../shared';
import { NativeBridge } from '../processes';
import { InferenceClient, InferenceService, InferenceTaskPayload, OnlineSecrets } from '../inference';

class Native extends EventEmitter {
  calls: string[] = [];
  arguments: { command: string; args: Record<string, unknown> }[] = [];
  async call(command: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.calls.push(command);
    this.arguments.push({ command, args });
    if (['audio.import', 'record.finish'].includes(command)) return { path: '/synthetic.wav', seconds: 2 };
    if (command === 'insert') return { delivery: 'attempted_unverified', name: '写入时的应用' };
    return { accessibility: true, eventTap: true, microphone: 3, devices: [] };
  }
  async start() {}
  stop() {}
}

class MockInference implements InferenceClient {
  mode = 'failure';
  done?: () => void;
  transcribeSegment?: InferenceClient['transcribeSegment'];
  startAsrStream?: InferenceClient['startAsrStream'];
  feedAsrStreamChunk?: InferenceClient['feedAsrStreamChunk'];
  resetAsrStream?: InferenceClient['resetAsrStream'];
  finishAsrStream?: InferenceClient['finishAsrStream'];
  closeAsrStream?: InferenceClient['closeAsrStream'];
  prefillPolish?: InferenceClient['prefillPolish'];
  requests: InferenceTaskPayload[] = [];
  prewarms: string[] = [];
  correctionRequests: { original: string; corrected: string; model: string; acpmToken: string }[] = [];
  statusResult: AcpmRuntimeInfo = {
    connected: true,
    source: 'local',
    models: [
      { id: 'qwen3-asr-1.7b', capability: 'asr', displayName: 'Qwen3-ASR 1.7B', installed: true, state: 'WARM' },
      { id: 'yanmo-correct-4b-cot', capability: 'llm', displayName: 'Yanmo 4B', installed: true, state: 'WARM' },
      { id: 'speech-vad-pyannote', capability: 'vad', displayName: 'VAD', installed: true, state: 'WARM' },
    ],
    asrReady: true,
    secondaryAsrReady: false,
    textReady: true,
    vadReady: true,
  };

  async checkStatus() { return structuredClone(this.statusResult); }
  async prewarm(_settings: any, _secrets: OnlineSecrets, action: string, _options?: { skipAsr?: boolean; includeSecondaryAsr?: boolean }) { this.prewarms.push(action); }
  async extractCorrectionTerms(original: string, corrected: string, settings: any, secrets: OnlineSecrets) {
    const model = settings.online.text.enabled ? settings.online.text.model : settings.acpm.textModel;
    this.correctionRequests.push({ original, corrected, model, acpmToken: secrets.acpmToken });
    return ['沈砚', '沈砚', '已有词'];
  }
  async run(request: InferenceTaskPayload, _audio: unknown, emit: (event: TaskEvent) => void) {
    this.requests.push(request);
    const event = (value: Partial<TaskEvent>) => emit({ task_id: request.task_id, event: 'stage', ...value });
    if (request.operation === 'polish') {
      event({ event: 'result', text: request.context.user_text || request.text, processed: true });
      return;
    }
    event({ event: 'transcript', text: '预算3500元，不是周四。', asr_results: [{ engine_name: 'qwen3-asr-1.7b', transcript: '预算3500元，不是周四。', language: 'Chinese', language_source: 'detected' }] });
    if (this.mode === 'raw') {
      event({ event: 'result', text: '预算3500元，不是周四。', processed: false });
    } else if (this.mode === 'acpm') {
      if (request.archive_audio) event({ event: 'audio', audio_data: Buffer.from('fLaC\x00\x02acpm-flac').toString('base64') });
      event({ event: 'result', text: '预算3500元，不是周四。', processed: true });
    } else if (this.mode === 'translation') {
      event({ event: 'result', text: 'I want to create a new animation effect.', processed: true });
    } else if (this.mode === 'processingFailure') {
      event({ event: 'error', message: '模拟推理失败' });
    } else if (this.mode === 'cancel') {
      await new Promise<void>(resolve => { this.done = resolve; });
      event({ event: 'result', text: '迟到的结果', processed: true });
    } else {
      event({ event: 'error', message: '模拟整理失败', original: '预算3500元，不是周四。' });
    }
  }
  async cancel() { this.done?.(); }
}

function fixture(textOnlineEnabled = false, acpmTextReady = true) {
  const directory = mkdtempSync(join(tmpdir(), 'yanmo-controller-'));
  const native = new Native();
  const inference = new MockInference();
  inference.statusResult.textReady = acpmTextReady;
  const settings = defaultSettings();
  if (textOnlineEnabled) settings.online.text = { enabled: true, baseURL: 'http://127.0.0.1:9/v1', model: 'fixture' };
  const controller = new Controller(new LibraryStore(directory, settings), native as unknown as NativeBridge, inference);
  controller.state.acpm = structuredClone(inference.statusResult);
  controller.state.runtime.capabilities = { asr: 'acpm', text: textOnlineEnabled ? 'online' : acpmTextReady ? 'acpm' : 'unavailable' };
  controller.state.runtime.status = controller.state.runtime.capabilities.text === 'unavailable' ? 'asr-ready' : 'ready';
  return { controller, native, inference, directory, async close() { await controller.shutdown(); rmSync(directory, { recursive: true, force: true }); } };
}

test('只准备好 AcpmRuntime 语音识别模型时，文字模型不可用也能录音并写入原文', async () => {
  const value = fixture(false, false);
  try {
    value.inference.mode = 'raw';
    await value.controller.checkModels();
    assert.deepEqual(value.controller.state.runtime.capabilities, { asr: 'acpm', text: 'unavailable' });
    await value.controller.perform('dictation', {});
    assert.equal(value.controller.state.stage, 'recording');
    assert.deepEqual(value.inference.prewarms, ['dictation']);
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.deepEqual(value.inference.requests[0].online, {});
    assert.equal(value.inference.requests[0].acpmTextReady, false);
    assert.equal(value.native.arguments.find(call => call.command === 'insert')?.args.text, '预算3500元，不是周四。');
    assert.equal(value.controller.state.library.manuscripts[0].polished, false);
    await value.controller.perform('voiceTranslation', {});
    await value.controller.perform('selectionTranslation', {});
    await value.controller.polishDraft();
    assert.match(value.controller.state.notice, /AcpmRuntime/);
    assert.equal(value.inference.requests.length, 1);
  } finally { await value.close(); }
});

test('AcpmRuntime 未连接时未配置在线 API 不录音并引导至设置；配置在线后正常处理', async () => {
  const value = fixture(false, false);
  value.inference.statusResult = { ...defaultAcpmInfo('local'), connected: false, error: '未检测到运行中的 AcpmRuntime，请先启动 AcpmRuntime。' };
  try {
    await value.controller.checkModels();
    assert.equal(value.controller.state.runtime.status, 'acpm-disconnected');
    assert.match(value.controller.state.notice, /AcpmRuntime/);
    await value.controller.perform('dictation', {});
    assert.equal(value.controller.state.stage, 'idle');
    assert.equal(value.controller.state.page, 'settings');
    assert.ok(!value.native.calls.includes('record.start'));

    const endpoint = { enabled: true, baseURL: 'https://api.example.test/v1', model: 'remote' };
    await value.controller.updateSettings({ online: { asr: endpoint, text: endpoint } });
    assert.equal(value.controller.state.runtime.status, 'ready');
    value.inference.mode = 'translation';
    await value.controller.perform('voiceTranslation', {});
    assert.equal(value.controller.state.stage, 'recording');
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.deepEqual(Object.keys(value.inference.requests[0].online), ['asr', 'text']);
  } finally { await value.close(); }
});

test('输入框上下文不可读仍开始录音，不要求预先提供写入目标', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  try {
    await value.controller.perform('dictation', {});
    assert.equal(value.controller.state.stage, 'recording');
    assert.ok(value.native.calls.includes('record.start'));
    assert.ok(!value.native.calls.includes('insert'));
    assert.equal(value.inference.requests.length, 0);
    assert.equal(value.controller.state.library.manuscripts.length, 0);
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.equal(value.native.calls.filter(command => command === 'insert').length, 1);
    assert.equal(value.native.arguments.find(call => call.command === 'insert')?.args.destinationId, undefined);
  } finally { await value.close(); }
});

test('不公开输入控件的应用照常显示录音浮层，无上下文完成识别后只尝试写入一次', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  try {
    await value.controller.updateSettings({ readContext: true });
    await value.controller.perform('dictation', { id: 'opaque-editor', name: '合成编辑器' });
    assert.equal(value.controller.state.stage, 'recording');
    assert.equal(value.controller.state.overlayVisible, true);
    assert.ok(value.native.calls.includes('record.start'));
    assert.equal(value.inference.requests.length, 0);
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.equal(value.inference.requests[0].context.before, '');
    assert.equal(value.inference.requests[0].context.after, '');
    assert.equal(value.native.calls.filter(command => command === 'insert').length, 1);
    assert.equal(value.native.arguments.find(call => call.command === 'insert')?.args.destinationId, undefined);
    assert.equal(value.controller.state.destinationName, '写入时的应用');
    assert.equal(value.controller.state.library.manuscripts[0].application, '写入时的应用');
    assert.equal(value.controller.state.library.manuscripts.length, 1);
    assert.equal(value.controller.state.stage, 'idle');
    assert.match(value.controller.state.library.manuscripts[0].deliveryNote!, /当前输入位置/);
  } finally { await value.close(); }
});

test('口述翻译不需要预先绑定输入框，录音也不因起始焦点类型被阻止', async () => {
  const value = fixture();
  try {
    await value.controller.perform('voiceTranslation', {});
    assert.equal(value.controller.state.stage, 'recording');
    await value.controller.cancel();
    await value.controller.perform('dictation', { id: 'secure-field', secure: true });
    assert.equal(value.controller.state.stage, 'recording');
    assert.equal(value.native.calls.filter(command => command === 'record.start').length, 2);
  } finally { await value.close(); }
});

test('并发设置修改串行提交，不互相覆盖', async () => {
  const value = fixture();
  try {
    await Promise.all([value.controller.updateSettings({ voiceTarget: 'ja' }), value.controller.updateSettings({ selectionTarget: 'zh-Hans' }), value.controller.updateSettings({ style: '即时消息' })]);
    assert.equal(value.controller.state.settings.voiceTarget, 'ja'); assert.equal(value.controller.state.settings.selectionTarget, 'zh-Hans'); assert.equal(value.controller.state.settings.style, '即时消息');
    assert.equal(value.native.calls.filter(command => command === 'configure').length, 0);
  } finally { await value.close(); }
});

test('整理失败保留原文，绝不自动写入降级内容', async () => {
  const value = fixture();
  try {
    value.controller.saveTerm({ term: '预算', hint: '', aliases: [] });
    await value.controller.perform('dictation', {});
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.equal(value.controller.state.library.manuscripts.length, 1);
    assert.equal(value.controller.state.draft, '预算3500元，不是周四。');
    assert.equal(value.controller.state.library.lexicon[0].matchCount, undefined);
    assert.equal(value.controller.state.stage, 'failure'); assert.ok(!value.native.calls.includes('insert'));
    assert.ok(value.native.calls.includes('audio.delete'));
  } finally { await value.close(); }
});

test('取消后丢弃迟到的完成结果，原文只保存一次', async () => {
  const value = fixture(); value.inference.mode = 'cancel';
  try {
    value.controller.saveTerm({ term: '迟到的结果', hint: '', aliases: [] });
    await value.controller.perform('dictation', {});
    await new Promise(resolve => setTimeout(resolve, 380));
    const processing = value.controller.finishRecording();
    while (!value.inference.done) await new Promise(resolve => setTimeout(resolve, 1));
    await value.controller.cancel(); await processing;
    assert.equal(value.controller.state.draft, '预算3500元，不是周四。');
    assert.equal(value.controller.state.library.manuscripts.length, 1);
    assert.equal(value.controller.state.library.lexicon[0].matchCount, undefined);
    assert.ok(!value.native.calls.includes('insert')); assert.equal(value.controller.state.stage, 'idle');
  } finally { await value.close(); }
});

test('识别原文和语言随文稿保存，重启后可重新加载', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  try {
    await value.controller.importAudio('/synthetic-input.wav');
    assert.ok(!value.native.calls.includes('insert'), '导入音频只保留文稿，不自动粘贴到前台应用');
    const item = value.controller.state.library.manuscripts[0];
    assert.equal(item.original, '预算3500元，不是周四。');
    assert.deepEqual(item.asrResults?.map(result => result.engine_name), ['qwen3-asr-1.7b']);
    const store = new LibraryStore(value.directory, defaultSettings());
    assert.equal(store.error, '');
    assert.deepEqual(store.library.manuscripts[0].asrResults, item.asrResults);
    value.controller.state.library = store.library;
    value.controller.select(item.id);
    assert.deepEqual(value.controller.state.asrResults, item.asrResults);
    assert.equal(value.controller.state.asrResults[0].language_source, 'detected');
  } finally { await value.close(); }
});

test('再次整理带入历史识别，用户修改的正文优先且不覆盖原始识别', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  try {
    await value.controller.importAudio('/synthetic-input.wav');
    const id = value.controller.state.selectedID!;
    await value.controller.polishDraft();
    assert.equal(value.inference.requests.at(-1)!.asr_results.length, 1);
    assert.equal(value.inference.requests.at(-1)!.context.user_text, undefined);
    value.controller.updateDraft(id, '预算4200元，不是周四。');
    await value.controller.polishDraft();
    assert.equal(value.inference.requests.at(-1)!.context.user_text, '预算4200元，不是周四。');
    assert.equal(value.controller.state.draft, '预算4200元，不是周四。');
    assert.equal(value.controller.state.library.manuscripts.length, 1);
    assert.equal(value.controller.state.original, '预算3500元，不是周四。');
  } finally { await value.close(); }
});

test('录音保留输入框上下文快照且受开关约束，后端失败保留诊断', async () => {
  const value = fixture(); value.inference.mode = 'processingFailure';
  try {
    await value.controller.updateSettings({ readContext: true });
    const before = '前'.repeat(350) + '金额3501元'; const after = '后文' + '后'.repeat(350);
    await value.controller.perform('dictation', { id: 'synthetic-target', before, after });
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.equal(value.inference.requests[0].context.before, before.slice(-300));
    assert.equal(value.inference.requests[0].context.after, after.slice(0, 300));
    assert.ok(!value.native.calls.includes('insert'));
    const store = new LibraryStore(value.directory, defaultSettings());
    assert.equal(store.library.manuscripts[0].original, '预算3500元，不是周四。');
    await value.controller.updateSettings({ readContext: false });
    await value.controller.perform('dictation', { id: 'synthetic-target', before, after });
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.equal(value.inference.requests[1].context.before, '');
    assert.equal(value.inference.requests[1].context.after, '');
  } finally { await value.close(); }
});

test('口述译文直接保存并向写入时焦点粘贴一次', async () => {
  const value = fixture(); value.inference.mode = 'translation';
  try {
    await value.controller.perform('voiceTranslation', { id: 'initial-context', name: '起始应用' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.equal(value.inference.requests[0].operation, 'voiceTranslation');
    assert.equal(value.inference.requests[0].target_language, 'en');
    const calls = value.native.arguments.filter(call => call.command === 'insert');
    assert.deepEqual(calls, [{ command: 'insert', args: { text: 'I want to create a new animation effect.',
      inputEventId: value.inference.requests[0].task_id, characterCount: 40, observationId: undefined } }].map(call => {
      delete (call.args as any).observationId; return call;
    }));
    assert.equal(value.controller.state.stage, 'idle');
    assert.equal(value.controller.state.draft, 'I want to create a new animation effect.');
    assert.equal(value.controller.state.library.manuscripts[0].text, 'I want to create a new animation effect.');
  } finally { await value.close(); }
});

test('Mac 内存录音采用原生时长，不删除路径也不因关闭历史停止识别', async () => {
  const value = fixture();
  value.inference.mode = 'acpm';
  value.controller.state.settings.keepHistory = false;
  value.controller.state.settings.saveRecordingScreenshot = true;
  let captured = false;
  value.controller.captureRecordingScreenshot = async () => { captured = true; return undefined; };
  const wav = Buffer.from('RIFF_SYNTHETIC');
  const call = value.native.call.bind(value.native);
  value.native.call = async (command, args) => command === 'record.finish'
    ? { audioBase64: wav.toString('base64'), seconds: 1.5 }
    : call(command, args);
  const run = value.inference.run.bind(value.inference);
  value.inference.run = async (request, audio, emit) => {
    assert.deepEqual(audio, wav);
    assert.equal(request.archive_audio, false);
    await run(request, audio, emit);
  };
  try {
    await value.controller.perform('dictation', {});
    await value.controller.finishRecording();
    assert.equal(value.controller.state.seconds, 1.5);
    assert.equal(value.controller.state.library.manuscripts.length, 0);
    assert.equal(value.inference.requests.length, 1);
    assert.ok(!captured && !value.native.calls.includes('audio.delete'));
  } finally { await value.close(); }
});

test('划词翻译可读取言墨自身窗口的选区，空选区仍提示先选中', async () => {
  const value = fixture(); value.inference.mode = 'translation';
  try {
    await value.controller.perform('selectionTranslation', {});
    assert.match(value.controller.state.translation.error, /请先选中文字/);
    value.controller.ownSelection = async () => '  Please bring the draft notes  ';
    await value.controller.perform('selectionTranslation', {});
    assert.equal(value.controller.state.translation.source, 'Please bring the draft notes');
    assert.equal(value.inference.requests.at(-1)!.operation, 'selectionTranslation');
    assert.equal(value.controller.state.translation.result, 'I want to create a new animation effect.');
    assert.ok(!value.native.calls.includes('selection'));
  } finally { await value.close(); }
});

test('语音输入键可结束口述翻译录音', async () => {
  const value = fixture();
  try {
    value.native.emit('shortcut', { action: 'voiceTranslation', destination: {} });
    while (value.controller.state.stage !== 'recording') await new Promise(resolve => setTimeout(resolve, 1));
    value.native.emit('shortcut', { action: 'selectionTranslation', destination: {} });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(value.controller.state.stage, 'recording');
    value.native.emit('shortcut', { action: 'dictation', destination: {} });
    while (!value.native.calls.includes('record.finish')) await new Promise(resolve => setTimeout(resolve, 1));
  } finally { await value.close(); }
});

test('在线模型只在启用时随任务发送，地址需 https 或本机', async () => {
  for (const bad of ['http://api.example.com/v1', 'https://user:pw@api.example.com', 'https://api.example.com/v1?key=x', 'ftp://x']) assert.throws(() => checkOnlineURL(bad));
  for (const good of ['https://api.example.com/v1', 'http://127.0.0.1:8000/v1', 'http://localhost:11434/v1']) checkOnlineURL(good);
  const value = fixture(false, true); const requests: InferenceTaskPayload[] = [];
  const run = value.inference.run.bind(value.inference);
  value.inference.run = async (request, audio, emit) => { requests.push(request); return run(request, audio, emit); };
  try {
    await value.controller.importAudio('/synthetic-input.wav');
    assert.deepEqual(requests[0].online, {});
    assert.equal(requests[0].acpmTextReady, true);
    await assert.rejects(value.controller.updateSettings({ online: { ...defaultSettings().online, text: { enabled: true, baseURL: '', model: '' } } }));
    value.controller.setOnlineKeys({ text: 'sk-test' });
    assert.deepEqual(value.controller.state.onlineKeys, { asr: false, text: true });
    await value.controller.updateSettings({ online: { ...defaultSettings().online, text: { enabled: true, baseURL: 'https://api.example.com/v1', model: ' remote ' } } });
    await value.controller.importAudio('/synthetic-input.wav');
    assert.deepEqual(requests[1].online, { text: { base_url: 'https://api.example.com/v1', model: 'remote', api_key: 'sk-test' } });
    assert.equal(requests[1].acpmTextReady, false);
    await value.controller.updateSettings({ polishEnabled: false });
    await value.controller.importAudio('/synthetic-input.wav');
    assert.equal(requests[2].polish, false);
    assert.deepEqual(requests[2].online, {});
    assert.ok(!JSON.stringify(value.controller.state).includes('sk-test'));
  } finally { await value.close(); }
});

test('限时纠词事件通过 AcpmRuntime 或在线文字服务入库、去重并可撤销；不影响已有词', async () => {
  const value = fixture(false, true);
  try {
    value.inference.mode = 'acpm';
    value.controller.setAcpmToken('acpm-tok');
    assert.equal(value.controller.state.acpmTokenSaved, true);
    value.controller.saveTerm({ term: '已有词', hint: '', aliases: [] });
    await value.controller.perform('dictation', { name: 'Claude', category: 'ai_tools' });
    await new Promise(resolve => setTimeout(resolve, 380)); await value.controller.finishRecording();
    const id = value.native.arguments.find(x => x.command === 'insert')!.args.observationId;
    value.native.emit('correction', { observationId: 'stale', original: '联系沈言。', text: '联系沈砚。' });
    assert.equal(value.controller.state.library.lexicon.length, 1);
    value.native.emit('correction', { observationId: id, original: '联系沈言。', text: '联系沈砚。' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(value.inference.correctionRequests, [{ original: '联系沈言。', corrected: '联系沈砚。', model: 'yanmo-correct-4b-cot', acpmToken: 'acpm-tok' }]);
    assert.deepEqual(value.controller.state.learnedTerms, ['沈砚']);
    assert.equal(value.controller.state.library.lexicon.length, 2);
    assert.deepEqual(value.controller.state.library.lexicon[1].aliases, []);
    const disk = new LibraryStore(value.directory, defaultSettings());
    try {
      assert.equal(disk.library.lexicon.length, 2);
      assert.equal(disk.library.lexicon[1].group, 'ai_tools');
    } finally { disk.close(); }
    value.native.emit('correction', { observationId: id, original: '联系沈言。', text: '联系沈砚。' });
    assert.equal(value.inference.correctionRequests.length, 1);
    assert.equal(value.controller.state.library.lexicon.length, 2);
    value.controller.undoLearnedTerms();
    assert.equal(value.controller.state.learnedTerms, undefined);
    assert.deepEqual(value.controller.state.library.lexicon.map(x => x.term), ['已有词']);
  } finally { await value.close(); }
});

test('开始新录音会使旧纠词事件失效', async () => {
  const value = fixture();
  try {
    value.inference.mode = 'acpm';
    await value.controller.perform('dictation', {});
    await new Promise(resolve => setTimeout(resolve, 380)); await value.controller.finishRecording();
    const id = value.native.arguments.find(x => x.command === 'insert')!.args.observationId;
    await value.controller.perform('dictation', {});
    value.native.emit('correction', { observationId: id, original: '联系沈言。', text: '联系沈砚。' });
    assert.equal(value.controller.state.library.lexicon.length, 0);
    assert.equal(value.inference.correctionRequests.length, 0);
    assert.ok(value.native.calls.includes('correction.stop'));
  } finally { await value.close(); }
});

test('无实质人工修改的纠词事件（零宽字符、仅删句末标点、前后已有文本）不触发提取', async () => {
  const value = fixture(false, true);
  try {
    value.inference.mode = 'acpm';
    const cases = [
      { original: '明天联系沈砚。', text: '\u200B明天联系\uFEFF沈砚。\uFFFC' },
      { original: '明天联系沈砚。', text: '明天联系沈砚' },
      { original: '明天联系沈砚。', text: '@张三 明天联系沈砚。\n顺便发我' },
    ];
    for (const sample of cases) {
      await value.controller.perform('dictation', { name: 'Slack', category: 'messaging' });
      await new Promise(resolve => setTimeout(resolve, 380));
      await value.controller.finishRecording();
      const id = value.native.arguments.filter(x => x.command === 'insert').at(-1)!.args.observationId;
      value.native.emit('correction', { observationId: id, ...sample });
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(value.inference.correctionRequests.length, 0);
    assert.equal(value.controller.state.library.lexicon.length, 0);
  } finally { await value.close(); }
});

test('控制器仅向 ASR 发送热词、不向后纠错发送 lexicon 并把归档音频随文稿存入数据库', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  try {
    value.controller.saveTerm({ term: '言墨', hint: '本地语音输入法', aliases: ['研墨'] });
    await value.controller.perform('dictation', { id: 'wx', name: '微信', category: 'messaging' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();

    const context = value.inference.requests[0].context;
    assert.equal(context.application, '微信');
    assert.deepEqual(value.inference.requests[0].asr_hotwords, ['言墨']);
    assert.deepEqual(context.lexicon, []);
    assert.deepEqual(value.inference.requests[0].polish_lexicon?.map(e => e.term), ['言墨']);

    const item = value.controller.state.library.manuscripts[0];
    assert.equal(item.hasAudio, true);
    assert.deepEqual(value.controller.store.getAudio(item.id), Buffer.from('fLaC\x00\x02acpm-flac'));

    value.controller.updateDraft(item.id, '用户修改后的正文');
    assert.deepEqual(value.controller.store.getAudio(item.id), Buffer.from('fLaC\x00\x02acpm-flac'));
    value.controller.deleteManuscript(item.id);
    assert.equal(value.controller.store.getAudio(item.id), undefined);
  } finally { await value.close(); }
});

test('实际任务只发本组与全局热词，成功口述给未入选的规范词计一次，关闭历史仍保存词频', async () => {
  const value = fixture();
  try {
    await value.controller.updateSettings({ keepHistory: false });
    const dictionary = value.controller.state.library.lexicon;
    dictionary.push(...Array.from({ length: 48 }, (_, index) => ({
      id: `ranked${index}`, term: `工具${index}`, hint: '', group: 'ai_tools' as const, matchCount: 10,
    })));
    dictionary.push(
      { id: 'scoped', term: 'Claude Code', hint: '工具说明', aliases: ['克劳德'], group: 'ai_tools' },
      { id: 'global-duplicate', term: 'Claude Code', hint: '全局说明' },
      { id: 'hidden', term: 'Claude Code', hint: '', group: 'document' },
      ...Array.from({ length: 16 }, (_, index) => ({ id: `global${index}`, term: `全局${index}`, hint: '' })),
    );
    value.controller.store.persist();
    value.inference.run = async (request, _audio, emit) => {
      value.inference.requests.push(request);
      emit({ event: 'result', task_id: request.task_id, text: '打开 Claude Code，再回到 Claude Code。', processed: true });
    };
    await value.controller.perform('dictation', { name: 'Claude', category: 'ai_tools' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    const request = value.inference.requests[0];
    assert.equal(request.asr_hotwords!.length, 64);
    assert.equal(request.asr_hotwords!.includes('Claude Code'), false);
    assert.deepEqual(request.context.lexicon, []);
    const disk = new LibraryStore(value.directory, defaultSettings());
    try {
      assert.equal(disk.library.manuscripts.length, 0);
      assert.equal(disk.library.lexicon.find(x => x.id === 'scoped')?.matchCount, 1);
      assert.ok(disk.library.lexicon.find(x => x.id === 'scoped')?.lastMatchedAt);
      for (const id of ['global-duplicate', 'hidden']) assert.equal(disk.library.lexicon.find(x => x.id === id)?.matchCount, undefined);
    } finally { disk.close(); }

    await value.controller.perform('voiceTranslation', { name: 'Claude', category: 'ai_tools' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.equal(value.controller.state.library.lexicon.find(x => x.id === 'scoped')?.matchCount, 1);
  } finally { await value.close(); }
});

test('音频编码失败仍交付正文，并在文稿中持久保留警告', async () => {
  const value = fixture();
  value.inference.run = async (request, _audio, emit) => {
    assert.equal(request.archive_audio, true);
    const task_id = request.task_id;
    emit({ event: 'transcript', task_id, text: '合成原文' });
    emit({ event: 'audio', task_id, audio_warning: '录音未保存：音频压缩失败，文字处理继续。' });
    emit({ event: 'result', task_id, text: '合成正文', processed: true });
  };
  try {
    await value.controller.importAudio('/synthetic.wav');
    const item = value.controller.state.library.manuscripts[0];
    assert.equal(item.text, '合成正文'); assert.equal(item.hasAudio, undefined);
    assert.match(item.audioWarning!, /录音未保存/);
    value.controller.store.close();
    const reopened = new LibraryStore(value.directory, defaultSettings());
    try { assert.equal(reopened.library.manuscripts[0].audioWarning, item.audioWarning); } finally { reopened.close(); }
  } finally { await value.close(); }
});

test('数据库拒绝音频文稿时保留可复制正文，不显示已保存历史', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  const db = new DatabaseSync(value.controller.store.dbPath);
  db.exec("CREATE TRIGGER reject_audio BEFORE INSERT ON manuscripts WHEN new.audio_opus IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END");
  try {
    value.controller.saveTerm({ term: '预算', hint: '', aliases: [] });
    await value.controller.perform('dictation', {});
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    assert.match(value.controller.state.draft, /3500/);
    assert.equal(value.controller.state.selectedID, null);
    assert.equal(value.controller.state.library.manuscripts.length, 0);
    assert.match(value.controller.state.notice, /未保存/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM manuscripts').get()!.n, 0);
    assert.equal(db.prepare('SELECT match_count FROM lexicon').get()?.match_count, 0);
    assert.equal(value.controller.state.library.lexicon[0].matchCount, undefined);
  } finally { db.close(); await value.close(); }
});

test('关闭历史保存时请求不归档音频，正文仍正常返回', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  try {
    await value.controller.updateSettings({ keepHistory: false });
    await value.controller.importAudio('/synthetic.wav');
    assert.equal(value.inference.requests[0].archive_audio, false);
    assert.equal(value.controller.state.library.manuscripts.length, 0);
    assert.match(value.controller.state.draft, /3500/);
    assert.equal(value.controller.store.dailyUsage(localDayKey(new Date())).sent, 0);
  } finally { await value.close(); }
});

for (const mode of ['default', 'enabled', 'unavailable', 'historyOff'] as const) test(`录音结束截屏与文稿联动：${mode}`, async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  const { controller, inference, native } = value;
  const jpeg = Buffer.from('synthetic screenshot');
  let captures = 0;
  controller.captureRecordingScreenshot = async () => {
    captures++;
    assert.ok(native.calls.includes('record.finish'));
    assert.equal(inference.requests.length, 0);
    if (mode === 'unavailable') throw new Error('模拟权限失败');
    return jpeg;
  };
  try {
    if (mode !== 'default') await controller.updateSettings({ saveRecordingScreenshot: true, keepHistory: mode !== 'historyOff' });
    await controller.perform(mode === 'unavailable' ? 'voiceTranslation' : 'dictation', {});
    await new Promise(resolve => setTimeout(resolve, 380));
    assert.equal(captures, 0);
    const ended = Date.now();
    await controller.finishRecording();
    assert.equal(captures, mode === 'enabled' || mode === 'unavailable' ? 1 : 0);
    assert.match(controller.state.draft, /3500/);
    assert.equal(native.calls.filter(call => call === 'insert').length, 1);
    assert.ok(!Object.keys(inference.requests[0]).some(key => key.includes('screenshot')));
    const db = new DatabaseSync(controller.store.dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT occurred_at, recording_ended_at_ms, screenshot_image FROM manuscripts').get();
      if (mode === 'historyOff') assert.equal(row, undefined);
      else {
        assert.ok(Number(row!.recording_ended_at_ms) >= ended);
        assert.ok(Date.parse(String(row!.occurred_at)) >= Number(row!.recording_ended_at_ms));
        if (mode === 'enabled') assert.deepEqual(Buffer.from(row!.screenshot_image as Uint8Array), jpeg);
        else assert.equal(row!.screenshot_image, null);
      }
      if (mode === 'unavailable') assert.match(controller.state.notice, /未能保存截屏/);
    } finally { db.close(); }
  } finally { await value.close(); }
});

test('粘贴发出后取消仍记给实际目标，关闭文稿保存也计入组合字符', async () => {
  const value = fixture();
  try {
    await value.controller.updateSettings({ keepHistory: false });
    value.inference.run = async (request, _audio, emit) => {
      emit({ task_id: request.task_id, event: 'result', text: '甲👨‍👩‍👧‍👦e\u0301', processed: true });
    };
    const call = value.native.call.bind(value.native);
    value.native.call = async (command, args = {}) => {
      if (command !== 'insert') return call(command, args);
      value.native.emit('inputDispatched', {
        eventId: args.inputEventId, occurredAtMs: Date.now(), appKey: 'com.apple.TextEdit', appName: '文本编辑',
        characters: args.characterCount, confirmed: false,
      });
      value.native.emit('cancel');
      throw new Error('粘贴后的等待被取消');
    };
    await value.controller.perform('dictation', { name: '开始录音时的应用' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    const stats = value.controller.store.dailyUsage(localDayKey(new Date()));
    assert.deepEqual(stats.apps, [{ appKey: 'com.apple.TextEdit', name: '文本编辑', sent: 3, confirmed: 0, unverified: 3 }]);
    assert.equal(value.controller.state.library.manuscripts.length, 0);
  } finally { await value.close(); }
});

for (const outcome of ['failure', 'cancel'] as const) test(`音频文稿保存失败时${outcome}不覆盖未保存提示`, async () => {
  const value = fixture();
  const db = new DatabaseSync(value.controller.store.dbPath);
  db.exec("CREATE TRIGGER reject_audio BEFORE INSERT ON manuscripts WHEN new.audio_opus IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END");
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  value.inference.run = async (request, _audio, emit) => {
    const task_id = request.task_id;
    emit({ event: 'transcript', task_id, text: '合成原文' });
    emit({ event: 'audio', task_id, audio_data: Buffer.from('fLaC-fixture').toString('base64') });
    started();
    if (outcome === 'cancel') await new Promise<void>(resolve => { value.inference.done = resolve; });
    else emit({ event: 'error', task_id, message: '模拟整理失败' });
  };
  try {
    const processing = value.controller.importAudio('/synthetic.wav');
    await entered;
    if (outcome === 'cancel') await value.controller.cancel();
    await processing;
    assert.match(value.controller.state.notice, /未保存/);
    assert.equal(value.controller.state.selectedID, null);
    assert.equal(value.controller.state.draft, '合成原文');
    assert.equal(db.prepare('SELECT count(*) AS n FROM manuscripts').get()!.n, 0);
  } finally { db.close(); await value.close(); }
});

test('跨应用写入失败后再次保存识别原文仍保留失败说明和音频', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  const call = value.native.call.bind(value.native);
  value.native.call = async (command, args = {}) => {
    if (command === 'insert') throw new Error('模拟写入失败');
    return call(command, args);
  };
  try {
    await value.controller.perform('dictation', {});
    await new Promise(resolve => setTimeout(resolve, 380));
    await value.controller.finishRecording();
    const item = value.controller.state.library.manuscripts[0];
    assert.match(item.deliveryNote!, /模拟写入失败/);
    assert.equal(item.hasAudio, true);
    assert.ok(value.controller.store.getAudio(item.id)?.length);
  } finally { await value.close(); }
});

test('手动整理已有文稿保存失败时保留结果和未保存提示', async () => {
  const value = fixture(); value.inference.mode = 'acpm';
  const db = new DatabaseSync(value.controller.store.dbPath);
  try {
    await value.controller.importAudio('/synthetic.wav');
    const id = value.controller.state.selectedID!;
    const saved = value.controller.state.draft;
    value.inference.run = async (request, _audio, emit) => emit({ event: 'result', task_id: request.task_id, text: '合成整理结果', processed: true });
    db.exec("CREATE TRIGGER reject_edit BEFORE INSERT ON manuscripts BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END");
    await value.controller.polishDraft();
    assert.equal(value.controller.state.draft, '合成整理结果');
    assert.match(value.controller.state.notice, /未保存/);
    assert.equal(db.prepare('SELECT text FROM manuscripts WHERE id=?').get(id)!.text, saved);
  } finally { db.close(); await value.close(); }
});

test('半流式分段识别：关闭自然整理时每段直接写入，结束不再重复写入；开启自然整理时仅实时预览，结束后整段整理一次写入', async () => {
  const { joinTranscript, joinTranscriptDelta, combineBeforeContext } = await import('../prompts');
  assert.equal(joinTranscript('你好', '世界'), '你好世界');
  assert.equal(joinTranscript('Hello.', 'world'), 'Hello. world');
  assert.equal(joinTranscriptDelta('Hello', 'Yanmo'), ' Yanmo');
  assert.equal(combineBeforeContext('打开', 'Hello world', 300), '打开Hello world');

  // 1. polishEnabled = false: direct insert per segment + tail, no duplicate insert on finish
  const rawCase = fixture();
  rawCase.inference.mode = 'raw';
  await rawCase.controller.updateSettings({ polishEnabled: false });
  const segmentRequests: { prior: string; promptBefore: string }[] = [];
  rawCase.inference.transcribeSegment = async (payload, _audio, prior) => {
    segmentRequests.push({ prior, promptBefore: payload.context.before });
    if (segmentRequests.length === 1) {
      return { text: 'Hello.', engine: 'qwen3-asr-1.7b', language: 'English', languageSource: 'detected' };
    }
    return { text: 'world', engine: 'qwen3-asr-1.7b', language: 'English', languageSource: 'detected' };
  };
  const origNativeCall = rawCase.native.call.bind(rawCase.native);
  const rawInserts: string[] = [];
  rawCase.native.call = async (command, args = {}) => {
    if (command === 'capture') return { name: '备忘录', category: 'document', before: 'Note:' };
    if (command === 'record.finish') {
      return {
        path: '/synthetic.wav',
        seconds: 4,
        emittedSegments: 1,
        tailAudioBase64: Buffer.from('tail-wav').toString('base64'),
      };
    }
    if (command === 'insert') {
      rawInserts.push(String(args.text));
      return { delivery: 'confirmed', name: '备忘录', appKey: 'com.apple.Notes' };
    }
    return origNativeCall(command, args);
  };
  try {
    await rawCase.controller.perform('dictation', { name: '备忘录', category: 'document', before: 'Note:' });
    const startArgs = rawCase.native.arguments.find(c => c.command === 'record.start')?.args;
    assert.equal(startArgs?.streamingVad, true);
    const taskId = String(startArgs?.taskId);
    rawCase.native.emit('audioSegment', {
      taskId,
      index: 0,
      audioBase64: Buffer.from('seg-0').toString('base64'),
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(rawCase.controller.state.liveTranscript, 'Hello.');
    await rawCase.controller.finishRecording();
    assert.deepEqual(rawInserts, ['Hello.', ' world']);
    assert.equal(segmentRequests[0].prior, '');
    assert.equal(segmentRequests[1].prior, 'Hello.');
    assert.equal(rawCase.inference.requests.length, 1);
    assert.equal(rawCase.inference.requests[0].pretranscribed, true);
    assert.equal(rawCase.inference.requests[0].text, 'Hello. world');
  } finally { await rawCase.close(); }

  // 2. polishEnabled = true: preview only while recording, single polished insert on finish
  const polishCase = fixture();
  polishCase.inference.mode = 'acpm';
  let polishSegIndex = 0;
  polishCase.inference.transcribeSegment = async (_payload, _audio, prior) => {
    polishSegIndex += 1;
    if (polishSegIndex === 1) {
      return { text: '第一句', engine: 'qwen3-asr-1.7b', language: 'Chinese', languageSource: 'detected' };
    }
    assert.equal(prior, '第一句');
    return { text: '第二句', engine: 'qwen3-asr-1.7b', language: 'Chinese', languageSource: 'detected' };
  };
  polishCase.inference.run = async (request, _audio, emit) => {
    polishCase.inference.requests.push(request);
    assert.equal(request.pretranscribed, true);
    assert.equal(request.text, '第一句第二句');
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: '第一句，第二句。', processed: true });
  };
  const origPolishCall = polishCase.native.call.bind(polishCase.native);
  const polishInserts: string[] = [];
  polishCase.native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        path: '/synthetic.wav',
        seconds: 4,
        emittedSegments: 1,
        tailAudioBase64: Buffer.from('tail-wav').toString('base64'),
      };
    }
    if (command === 'insert') {
      polishInserts.push(String(args.text));
      return { delivery: 'confirmed', name: '文本编辑', appKey: 'com.apple.TextEdit' };
    }
    return origPolishCall(command, args);
  };
  try {
    await polishCase.controller.perform('dictation', {});
    const taskId = String(polishCase.native.arguments.find(c => c.command === 'record.start')?.args.taskId);
    polishCase.native.emit('audioSegment', {
      taskId,
      index: 0,
      audioBase64: Buffer.from('seg-0').toString('base64'),
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(polishCase.controller.state.liveTranscript, '第一句');
    assert.equal(polishInserts.length, 0);
    await polishCase.controller.finishRecording();
    assert.deepEqual(polishInserts, ['第一句，第二句。']);
    assert.equal(polishCase.controller.state.liveTranscript, '');
  } finally { await polishCase.close(); }
});

test('流式预览在段内聚合分块并在 VAD 分段边界清理重设，最终仍由段落最终转写与 4B 润色收尾', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let chunkCalls = 0;
  let releaseFirstChunk!: () => void;
  const eventsOrder: string[] = [];
  let resets = 0;
  let closes = 0;
  let releaseReset!: () => void;
  const resetGate = new Promise<void>(resolve => { releaseReset = resolve; });
  let firstChunkResolve!: () => void;
  const firstChunkStarted = new Promise<void>(resolve => { firstChunkResolve = resolve; });
  inference.startAsrStream = async () => ({ sessionId: 'sess-preview', model: 'qwen3-asr-1.7b' });
  inference.feedAsrStreamChunk = async (_payload, sessionId, pcm16Base64) => {
    assert.equal(sessionId, 'sess-preview');
    chunkCalls += 1;
    eventsOrder.push(`chunk:${chunkCalls}`);
    if (chunkCalls === 1) {
      firstChunkResolve();
      await new Promise<void>(r => { releaseFirstChunk = r; });
      return { confirmedText: '明天', provisionalText: '去' };
    }
    if (chunkCalls === 2) {
      // Coalesced second+third chunks arrive combined
      const decodedBytes = Buffer.from(pcm16Base64, 'base64').length;
      assert.equal(decodedBytes, 8);
      return { confirmedText: '明天去', provisionalText: '上海' };
    }
    // Segment 1 chunk must wait until resetAsrStream completes
    assert.equal(resets, 1);
    return { confirmedText: '顺便带伞', provisionalText: '吧' };
  };
  inference.resetAsrStream = async (_payload, sessionId) => {
    assert.equal(sessionId, 'sess-preview');
    eventsOrder.push('reset:start');
    await resetGate;
    resets += 1;
    eventsOrder.push('reset:done');
  };
  inference.closeAsrStream = async (_payload, sessionId) => {
    assert.equal(sessionId, 'sess-preview');
    closes += 1;
  };
  inference.transcribeSegment = async () => ({
    text: '明天去北京。',
    engine: 'qwen3-asr-1.7b',
    language: 'Chinese',
    languageSource: 'detected',
  });
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: '明天去北京！', processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return { path: '/s.wav', seconds: 2, emittedSegments: 1 };
    }
    if (command === 'insert') {
      return { delivery: 'confirmed', name: '文本编辑', appKey: 'com.apple.TextEdit' };
    }
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const startCall = native.arguments.find(c => c.command === 'record.start');
    assert.equal(startCall?.args.livePreview, true);
    const taskId = String(startCall?.args.taskId);

    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64') });
    await firstChunkStarted;
    // Queue two more chunks while request #1 is in flight -> should coalesce into 8 bytes in request #2
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([5, 6, 7, 8]).toString('base64') });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([9, 10, 11, 12]).toString('base64') });
    releaseFirstChunk();
    await new Promise(resolve => setTimeout(resolve, 40));

    assert.equal(chunkCalls, 2);
    assert.equal(controller.state.liveTranscript, '明天去');
    assert.equal(controller.state.liveProvisional, '上海');

    // Stale segmentIndex chunk is ignored, then real audioSegment commits authoritative text & resets preview
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 99, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    native.emit('audioSegment', { taskId, index: 0, audioBase64: Buffer.from('wav-0').toString('base64') });
    // Segment 1 preview arrives while reset is still in flight -> must wait for resetAsrStream
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([13, 14]).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(chunkCalls, 2);
    releaseReset();
    await new Promise(resolve => setTimeout(resolve, 40));

    assert.equal(resets, 1);
    assert.equal(chunkCalls, 3);
    assert.deepEqual(eventsOrder.slice(-3), ['reset:start', 'reset:done', 'chunk:3']);
    assert.equal(controller.state.liveTranscript, '明天去北京。顺便带伞');
    assert.equal(controller.state.liveProvisional, '吧');

    await controller.finishRecording();
    assert.equal(closes, 1);
    assert.equal(controller.state.draft, '明天去北京！');
    assert.equal(controller.state.liveProvisional, '');

    // Cancel also aborts preview and closes stream
    await controller.perform('dictation', {});
    await controller.cancel();
    assert.equal(closes, 2);
    assert.equal(controller.state.liveProvisional, '');
  } finally { await close(); }
});

test('流式 ASR 直接复用 finishAsrStream 结果，附带 tail PCM16 与增量前文上下文并跳过冗余整段 WAV 识别', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let startPrior: string | undefined;
  const resetPriors: string[] = [];
  const finishCalls: { closeAfter?: boolean; pcmBytes: number }[] = [];
  let wavSegmentCalls = 0;
  let closeCalls = 0;
  let chunkCalls = 0;
  let releaseChunk!: () => void;
  let chunkStarted!: () => void;
  const firstChunkWait = new Promise<void>(r => { chunkStarted = r; });

  inference.startAsrStream = async (_payload, priorTranscript) => {
    startPrior = priorTranscript;
    return { sessionId: 'sess-reuse', model: 'qwen3-asr-1.7b' };
  };
  inference.feedAsrStreamChunk = async () => {
    chunkCalls += 1;
    if (chunkCalls === 1) {
      chunkStarted();
      await new Promise<void>(r => { releaseChunk = r; });
      return { confirmedText: '第一段', provisionalText: '用言' };
    }
    return { confirmedText: '第二段', provisionalText: '直接' };
  };
  inference.resetAsrStream = async (_payload, _sessionId, priorTranscript) => {
    resetPriors.push(priorTranscript ?? '');
  };
  inference.finishAsrStream = async (_payload, sessionId, options) => {
    assert.equal(sessionId, 'sess-reuse');
    const pcmBytes = options?.pcm16Base64 ? Buffer.from(options.pcm16Base64, 'base64').length : 0;
    finishCalls.push({ closeAfter: options?.closeAfter, pcmBytes });
    if (finishCalls.length === 1) {
      return { text: '第一段用言墨。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
    }
    return { text: '第二段直接收尾。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.closeAsrStream = async () => {
    closeCalls += 1;
  };
  inference.transcribeSegment = async () => {
    wavSegmentCalls += 1;
    return { text: 'should-not-run', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        path: '/tail.wav',
        seconds: 1.8,
        emittedSegments: 1,
        tailAudioBase64: Buffer.from('wav-tail').toString('base64'),
        tailPreviewPcm16Base64: Buffer.from([21, 22, 23, 24]).toString('base64'),
      };
    }
    if (command === 'insert') {
      return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    }
    return origCall(command, args);
  };

  const stages: string[] = [];
  const polishingTranscripts: string[] = [];
  controller.on('state', state => {
    if (stages.at(-1) !== state.stage) stages.push(state.stage);
    if (state.stage === 'polishing' && state.liveTranscript) polishingTranscripts.push(state.liveTranscript);
  });

  try {
    await controller.perform('dictation', {});
    assert.equal(startPrior, '');
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);

    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64') });
    await firstChunkWait;
    // Buffered pending chunk + VAD segment tail PCM16 must coalesce into first finishAsrStream(closeAfter=false)
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([5, 6]).toString('base64') });
    native.emit('audioSegment', {
      taskId,
      index: 0,
      audioBase64: Buffer.from('wav-0').toString('base64'),
      tailPreviewPcm16Base64: Buffer.from([7, 8, 9, 10]).toString('base64'),
    });
    // Segment 1 preview arrives while finish(seg 0) & reset are still pending
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([11, 12]).toString('base64') });
    releaseChunk();
    await new Promise(resolve => setTimeout(resolve, 40));

    assert.equal(wavSegmentCalls, 0);
    assert.deepEqual(resetPriors, ['第一段用言墨。']);
    assert.equal(finishCalls.length, 1);
    assert.deepEqual(finishCalls[0], { closeAfter: false, pcmBytes: 6 });

    await controller.finishRecording();
    assert.equal(wavSegmentCalls, 0);
    assert.equal(closeCalls, 0);
    assert.equal(finishCalls.length, 2);
    assert.deepEqual(finishCalls[1], { closeAfter: true, pcmBytes: 4 });
    assert.equal(inference.requests.length, 1);
    assert.equal(inference.requests[0].pretranscribed, true);
    assert.equal(inference.requests[0].text, '第一段用言墨。第二段直接收尾。');
    assert.equal(stages.includes('transcribing'), false);
    assert.ok(stages.includes('polishing'));
    assert.equal(polishingTranscripts.includes('第一段用言墨。第二段直接收尾。第二段'), false);
    assert.equal(polishingTranscripts.at(-1), '第一段用言墨。第二段直接收尾。');
  } finally { await close(); }
});

test('finishAsrStream 失败或返回空文本时自动回退整段 WAV 识别并关闭会话', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let closeCalls = 0;

  inference.startAsrStream = async () => ({ sessionId: 'sess-fallback', model: 'qwen3-asr-1.7b' });
  inference.feedAsrStreamChunk = async () => ({ confirmedText: '半句', provisionalText: '' });
  inference.finishAsrStream = async () => {
    throw new Error('stream finish failed');
  };
  inference.closeAsrStream = async () => {
    closeCalls += 1;
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'stage', task_id: request.task_id, stage: 'transcribing' });
    emit({ event: 'transcript', task_id: request.task_id, text: '完整兜底结果。', asr_results: [] });
    emit({ event: 'stage', task_id: request.task_id, stage: 'polishing' });
    emit({ event: 'result', task_id: request.task_id, text: '完整兜底结果。', processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        audioBase64: Buffer.from('wav-short').toString('base64'),
        seconds: 0.9,
        emittedSegments: 0,
        tailPreviewPcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64'),
      };
    }
    if (command === 'insert') {
      return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    }
    return origCall(command, args);
  };

  const stages: string[] = [];
  controller.on('state', state => {
    if (stages.at(-1) !== state.stage) stages.push(state.stage);
  });

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 20));
    await controller.finishRecording();
    assert.equal(closeCalls, 1);
    assert.equal(inference.requests.length, 1);
    assert.equal(Boolean(inference.requests[0].pretranscribed), false);
    assert.equal(controller.state.draft, '完整兜底结果。');
    assert.ok(stages.includes('transcribing'));
  } finally { await close(); }
});

test('Controller 搭配真实 InferenceService 类实例时，audioPreviewChunk 不因 this 解绑报错，能持续刷新流式预览并直接复用 stream/finish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-real-infer-ctrl-'));
  const seenUrls: string[] = [];
  let polishingLiveTranscript: string | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      seenUrls.push(req.url!);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/v1/models') {
        res.end(JSON.stringify({
          models: [
            { id: 'qwen3-asr-1.7b', capability: 'asr', display_name: 'Qwen3-ASR 1.7B', installed: true, state: 'WARM' },
            { id: 'yanmo-correct-4b-cot', capability: 'llm', display_name: 'Yanmo 4B', installed: true, state: 'WARM' },
            { id: 'speech-vad-pyannote', capability: 'vad', display_name: 'VAD', installed: true, state: 'WARM' },
          ],
        }));
      } else if (req.url === '/v1/models/prewarm') {
        res.end(JSON.stringify({ models: [] }));
      } else if (req.url === '/v1/audio/transcriptions/stream/start') {
        res.end(JSON.stringify({ session_id: 'live-sess-1', model: 'qwen3-asr-1.7b', sample_rate: 16000 }));
      } else if (req.url === '/v1/audio/transcriptions/stream/chunk') {
        res.end(JSON.stringify({ session_id: 'live-sess-1', confirmed_text: '实时预览', provisional_text: '中', language: 'Chinese', decode_ms: 8 }));
      } else if (req.url === '/v1/audio/transcriptions/stream/finish') {
        res.end(JSON.stringify({ session_id: 'live-sess-1', text: '实时预览完成。', language: 'Chinese', decode_ms: 10 }));
      } else if (req.url === '/v1/chat/completions') {
        polishingLiveTranscript = controller.state.liveTranscript;
        res.end(JSON.stringify({ choices: [{ message: { content: '实时预览完成！' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const native = new Native();
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        audioBase64: Buffer.from('wav-full').toString('base64'),
        seconds: 1.2,
        emittedSegments: 0,
        tailPreviewPcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64'),
      };
    }
    if (command === 'insert') {
      return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    }
    return origCall(command, args);
  };

  const settings = defaultSettings();
  settings.acpm = { ...settings.acpm, mode: 'remote', remoteBaseURL: `http://127.0.0.1:${port}` };
  settings.keepHistory = false;
  const store = new LibraryStore(dir, settings);
  const inference = new InferenceService({ promptsDir: resolve(__dirname, '../../engine') });
  const controller = new Controller(store, native as unknown as NativeBridge, inference);
  controller.setAcpmToken('tok');

  try {
    const stages: string[] = [];
    const seenLiveTranscripts: string[] = [];
    controller.on('state', state => {
      if (stages.at(-1) !== state.stage) stages.push(state.stage);
      if (state.liveTranscript) seenLiveTranscripts.push(state.liveTranscript);
    });
    await controller.checkModels();
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 40));

    assert.equal(controller.state.liveTranscript, '实时预览');
    assert.equal(controller.state.liveProvisional, '中');

    await controller.finishRecording();
    assert.equal(seenUrls.includes('/v1/audio/transcriptions/stream/chunk'), true);
    assert.equal(seenUrls.includes('/v1/audio/transcriptions/stream/finish'), true);
    assert.equal(seenUrls.includes('/v1/audio/transcriptions'), false);
    assert.equal(seenUrls.includes('/v1/audio/transcriptions/stream/close'), false);
    assert.equal(controller.state.draft, '实时预览完成！');
    assert.equal(stages.includes('transcribing'), false);
    assert.ok(stages.includes('polishing'));
    assert.equal(polishingLiveTranscript, '实时预览完成。');
    assert.equal(seenLiveTranscripts.some(text => text.includes('实时预览完成。实时预览')), false);

    // voiceTranslation with streaming enters 'translating' directly without 'transcribing'
    stages.length = 0;
    await controller.perform('voiceTranslation', {});
    const vtTaskId = String(native.arguments.filter(c => c.command === 'record.start').at(-1)?.args.taskId);
    native.emit('audioPreviewChunk', { taskId: vtTaskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 40));
    await controller.finishRecording();
    assert.equal(stages.includes('transcribing'), false);
    assert.ok(stages.includes('translating'));
  } finally {
    await controller.shutdown();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finishRecording 发起后在 record.finish 返回前到达的 audioPreviewChunk 不得丢弃，应与 tailPreviewPcm16 一并进入 finishAsrStream', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let capturedTailBytes: Buffer | undefined;

  inference.startAsrStream = async () => ({ sessionId: 'sess-inflight-chunk', model: 'qwen3-asr-1.7b' });
  inference.feedAsrStreamChunk = async () => ({ confirmedText: '前半句', provisionalText: '' });
  inference.finishAsrStream = async (_payload, _sessionId, options) => {
    capturedTailBytes = options?.pcm16Base64 ? Buffer.from(options.pcm16Base64, 'base64') : undefined;
    return { text: '前半句加上末尾', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
  };

  let releaseRecordFinish!: (value: Record<string, unknown>) => void;
  const recordFinishGate = new Promise<Record<string, unknown>>(resolve => { releaseRecordFinish = resolve; });
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') return recordFinishGate;
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 20));

    const finishPromise = controller.finishRecording();
    // Emit in-flight chunk while record.finish is still draining Swift emitQueue
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([3, 4, 5, 6]).toString('base64') });
    releaseRecordFinish({
      audioBase64: Buffer.from('wav-full').toString('base64'),
      seconds: 1.5,
      emittedSegments: 0,
      tailPreviewPcm16Base64: Buffer.from([7, 8]).toString('base64'),
    });
    await finishPromise;

    assert.deepEqual(capturedTailBytes, Buffer.from([3, 4, 5, 6, 7, 8]));
    assert.equal(controller.state.draft, '前半句加上末尾');
  } finally { await close(); }
});

test('drainPreviewChunks 挂起在 previewReady 时调用 finishRecording 不得清空缓冲分块（短录音与跨段均成立）', async () => {
  // Case 1: short recording where finishRecording is called before startAsrStream resolves
  {
    const { controller, native, inference, close } = fixture();
    inference.mode = 'acpm';
    let releaseStart!: (res: { sessionId: string; model: string }) => void;
    let capturedTailBytes: Buffer | undefined;
    let feedCalls = 0;

    inference.startAsrStream = () => new Promise(resolve => { releaseStart = resolve; });
    inference.feedAsrStreamChunk = async () => {
      feedCalls += 1;
      return { confirmedText: '', provisionalText: '' };
    };
    inference.finishAsrStream = async (_payload, _sessionId, options) => {
      capturedTailBytes = options?.pcm16Base64 ? Buffer.from(options.pcm16Base64, 'base64') : undefined;
      return { text: '短句完整识别', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
    };
    inference.run = async (request, _audio, emit) => {
      inference.requests.push(request);
      emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
      emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
    };
    const origCall = native.call.bind(native);
    native.call = async (command, args = {}) => {
      if (command === 'record.finish') {
        return {
          audioBase64: Buffer.from('wav-short').toString('base64'),
          seconds: 0.7,
          emittedSegments: 0,
          tailPreviewPcm16Base64: Buffer.from([9, 10]).toString('base64'),
        };
      }
      if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
      return origCall(command, args);
    };

    try {
      await controller.perform('dictation', {});
      const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);
      native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64') });
      const finishPromise = controller.finishRecording();
      await new Promise(resolve => setTimeout(resolve, 20));
      releaseStart({ sessionId: 'sess-late-start', model: 'qwen3-asr-1.7b' });
      await finishPromise;

      assert.equal(feedCalls, 0);
      assert.deepEqual(capturedTailBytes, Buffer.from([1, 2, 3, 4, 9, 10]));
      assert.equal(controller.state.draft, '短句完整识别');
    } finally { await close(); }
  }

  // Case 2: segment 1 chunks arrive while segment 0 finish+reset are pending, and user finishes before reset resolves
  {
    const { controller, native, inference, close } = fixture();
    inference.mode = 'acpm';
    let releaseReset!: () => void;
    const finishPcmBytes: (Buffer | undefined)[] = [];

    inference.startAsrStream = async () => ({ sessionId: 'sess-seg-pending', model: 'qwen3-asr-1.7b' });
    inference.feedAsrStreamChunk = async () => ({ confirmedText: '第一段', provisionalText: '' });
    inference.resetAsrStream = () => new Promise<void>(resolve => { releaseReset = resolve; });
    inference.finishAsrStream = async (_payload, _sessionId, options) => {
      finishPcmBytes.push(options?.pcm16Base64 ? Buffer.from(options.pcm16Base64, 'base64') : undefined);
      if (finishPcmBytes.length === 1) {
        return { text: '第一段。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
      }
      return { text: '第二段尾句。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
    };
    inference.run = async (request, _audio, emit) => {
      inference.requests.push(request);
      emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
      emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
    };
    const origCall = native.call.bind(native);
    native.call = async (command, args = {}) => {
      if (command === 'record.finish') {
        return {
          path: '/multi.wav',
          seconds: 3.1,
          emittedSegments: 1,
          tailAudioBase64: Buffer.from('wav-tail').toString('base64'),
          tailPreviewPcm16Base64: Buffer.from([15, 16]).toString('base64'),
        };
      }
      if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
      return origCall(command, args);
    };

    try {
      await controller.perform('dictation', {});
      const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);
      native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
      await new Promise(resolve => setTimeout(resolve, 20));
      native.emit('audioSegment', { taskId, index: 0, audioBase64: Buffer.from('wav-0').toString('base64') });
      await new Promise(resolve => setTimeout(resolve, 20));

      // Segment 1 chunk queued while resetAsrStream is still pending
      native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([11, 12, 13, 14]).toString('base64') });
      const finishPromise = controller.finishRecording();
      await new Promise(resolve => setTimeout(resolve, 20));
      releaseReset();
      await finishPromise;

      assert.equal(finishPcmBytes.length, 2);
      assert.deepEqual(finishPcmBytes[1], Buffer.from([11, 12, 13, 14, 15, 16]));
      assert.equal(controller.state.draft, '第一段。第二段尾句。');
    } finally { await close(); }
  }
});

test('startAsrStream 慢于第 0 段切段且第 1 段已有分块入队时不得死锁或串段喂块', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let releaseStart!: (res: { sessionId: string; model: string }) => void;
  let releaseFeed!: (res: { confirmedText: string; provisionalText: string }) => void;
  let markFeedStarted!: () => void;
  const feedStarted = new Promise<void>(resolve => { markFeedStarted = resolve; });
  const callOrder: string[] = [];
  const fedChunks: Buffer[] = [];
  const finishCalls: { closeAfter?: boolean; pcmBytes: Buffer }[] = [];

  inference.startAsrStream = () => new Promise(resolve => { releaseStart = resolve; });
  inference.feedAsrStreamChunk = async (_payload, _sessionId, pcm16Base64) => {
    const bytes = Buffer.from(pcm16Base64, 'base64');
    fedChunks.push(bytes);
    callOrder.push(`feed:${bytes.toString('hex')}`);
    if (fedChunks.length === 1) {
      markFeedStarted();
      return await new Promise(resolve => { releaseFeed = resolve; });
    }
    return { confirmedText: '第二段进行中', provisionalText: '' };
  };
  inference.finishAsrStream = async (_payload, _sessionId, options) => {
    const pcmBytes = options?.pcm16Base64 ? Buffer.from(options.pcm16Base64, 'base64') : Buffer.alloc(0);
    finishCalls.push({ closeAfter: options?.closeAfter, pcmBytes });
    const idx = finishCalls.length - 1;
    callOrder.push(`finish:${idx}:${pcmBytes.toString('hex')}`);
    return {
      text: idx === 0 ? '第一段完成。' : '第二段完成。',
      engine: 'qwen3-asr-1.7b',
      language: 'zh',
      languageSource: 'detected',
    };
  };
  inference.resetAsrStream = async () => {
    callOrder.push('reset');
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        path: '/slow-start.wav',
        seconds: 10.0,
        emittedSegments: 1,
        tailAudioBase64: Buffer.from('wav-tail').toString('base64'),
        tailPreviewPcm16Base64: Buffer.from([9, 10]).toString('base64'),
      };
    }
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);

    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    native.emit('audioSegment', {
      taskId,
      index: 0,
      audioBase64: Buffer.from('wav-0').toString('base64'),
      tailPreviewPcm16Base64: Buffer.from([3, 4]).toString('base64'),
    });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([5, 6]).toString('base64') });

    releaseStart({ sessionId: 'sess-slow-start', model: 'qwen3-asr-1.7b' });
    await feedStarted;
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([7, 8]).toString('base64') });
    releaseFeed({ confirmedText: '第二段开头', provisionalText: '' });
    await new Promise(resolve => setTimeout(resolve, 20));

    await Promise.race([
      controller.finishRecording(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('deadlocked')), 2000)),
    ]);

    assert.deepEqual(callOrder, [
      'finish:0:01020304',
      'reset',
      'feed:0506',
      'feed:0708',
      'finish:1:090a',
    ]);
    assert.equal(finishCalls[0].closeAfter, false);
    assert.equal(finishCalls[1].closeAfter, true);
    assert.deepEqual(Buffer.concat([...fedChunks, finishCalls[1].pcmBytes]), Buffer.from([5, 6, 7, 8, 9, 10]));
    assert.equal(controller.state.stage, 'idle');
    assert.equal(controller.state.draft, '第一段完成。第二段完成。');
  } finally { await close(); }
});

test('前一段 finishAsrStream 慢于后续再次切段时不得死锁并严格按段序排空（Seg 0 -> Seg 1 -> Seg 2）', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let releaseFinish0!: (res: { text: string; engine: string; language: string; languageSource: 'detected' }) => void;
  const callOrder: string[] = [];
  const finishCalls: { closeAfter?: boolean; pcmBytes: Buffer }[] = [];
  const fedBySeg: Buffer[] = [];
  let resetCount = 0;

  inference.startAsrStream = async () => ({ sessionId: 'sess-slow-finish', model: 'qwen3-asr-1.7b' });
  inference.feedAsrStreamChunk = async (_payload, _sessionId, pcm16Base64) => {
    const bytes = Buffer.from(pcm16Base64, 'base64');
    fedBySeg.push(bytes);
    callOrder.push(`feed:${bytes.toString('hex')}`);
    return { confirmedText: '预览', provisionalText: '' };
  };
  inference.finishAsrStream = async (_payload, _sessionId, options) => {
    const pcmBytes = options?.pcm16Base64 ? Buffer.from(options.pcm16Base64, 'base64') : Buffer.alloc(0);
    const idx = finishCalls.length;
    finishCalls.push({ closeAfter: options?.closeAfter, pcmBytes });
    callOrder.push(`finish:${idx}:${pcmBytes.toString('hex')}`);
    if (idx === 0) {
      return await new Promise(resolve => { releaseFinish0 = resolve; });
    }
    return {
      text: idx === 1 ? '第二段完成。' : '第三段完成。',
      engine: 'qwen3-asr-1.7b',
      language: 'zh',
      languageSource: 'detected',
    };
  };
  inference.resetAsrStream = async () => {
    callOrder.push(`reset:${resetCount++}`);
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        path: '/multi-seg.wav',
        seconds: 15.0,
        emittedSegments: 2,
        tailAudioBase64: Buffer.from('wav-tail').toString('base64'),
        tailPreviewPcm16Base64: Buffer.from([25, 26]).toString('base64'),
      };
    }
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);

    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 20));

    native.emit('audioSegment', { taskId, index: 0, audioBase64: Buffer.from('wav-0').toString('base64') });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([11, 12]).toString('base64') });
    native.emit('audioSegment', {
      taskId,
      index: 1,
      audioBase64: Buffer.from('wav-1').toString('base64'),
      tailPreviewPcm16Base64: Buffer.from([13, 14]).toString('base64'),
    });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 2, pcm16Base64: Buffer.from([21, 22]).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 20));

    releaseFinish0({ text: '第一段完成。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' });
    await new Promise(resolve => setTimeout(resolve, 20));
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 2, pcm16Base64: Buffer.from([23, 24]).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 20));

    await Promise.race([
      controller.finishRecording(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('deadlocked')), 2000)),
    ]);

    assert.deepEqual(callOrder, [
      'feed:0102',
      'finish:0:',
      'reset:0',
      'finish:1:0b0c0d0e',
      'reset:1',
      'feed:1516',
      'feed:1718',
      'finish:2:191a',
    ]);
    assert.deepEqual(finishCalls[1].pcmBytes, Buffer.from([11, 12, 13, 14]));
    assert.deepEqual(Buffer.concat([...fedBySeg.slice(1), finishCalls[2].pcmBytes]), Buffer.from([21, 22, 23, 24, 25, 26]));
    assert.equal(controller.state.stage, 'idle');
    assert.equal(controller.state.draft, '第一段完成。第二段完成。第三段完成。');
  } finally { await close(); }
});

test('慢 startAsrStream 期间切段后 cancel 不得泄漏远端流会话', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let releaseStart!: (res: { sessionId: string; model: string }) => void;
  const closedSessionIds: string[] = [];
  let feedCalls = 0;
  let finishCalls = 0;

  inference.startAsrStream = () => new Promise(resolve => { releaseStart = resolve; });
  inference.feedAsrStreamChunk = async () => {
    feedCalls += 1;
    return { confirmedText: '', provisionalText: '' };
  };
  inference.finishAsrStream = async () => {
    finishCalls += 1;
    return { text: '', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.closeAsrStream = async (_payload, sessionId) => {
    closedSessionIds.push(sessionId);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);

    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    native.emit('audioSegment', { taskId, index: 0, audioBase64: Buffer.from('wav-0').toString('base64') });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([3, 4]).toString('base64') });

    await controller.cancel();
    releaseStart({ sessionId: 'sess-cancel-leak', model: 'qwen3-asr-1.7b' });
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.deepEqual(closedSessionIds, ['sess-cancel-leak']);
    assert.equal(feedCalls, 0);
    assert.equal(finishCalls, 0);
  } finally { await close(); }
});

test('finishRecording 发起后在途 feedAsrStreamChunk 非取消异常必须禁用流式并回退无损 WAV', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let markFeedStarted!: () => void;
  const feedStarted = new Promise<void>(resolve => { markFeedStarted = resolve; });
  let rejectFeed!: (err: Error) => void;
  let markRecordFinishCalled!: () => void;
  const recordFinishCalled = new Promise<void>(resolve => { markRecordFinishCalled = resolve; });
  let finishCalls = 0;
  let closeCalls = 0;
  let fetchCalls = 0;
  const wavPayload = Buffer.from('RIFF-full-lossless-wav');
  let runAudio: unknown;

  inference.startAsrStream = async () => ({ sessionId: 'sess-feed-err', model: 'qwen3-asr-1.7b' });
  inference.feedAsrStreamChunk = async () => {
    markFeedStarted();
    return await new Promise((_resolve, reject) => { rejectFeed = reject; });
  };
  inference.finishAsrStream = async () => {
    finishCalls += 1;
    return { text: '残缺文本', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.closeAsrStream = async () => {
    closeCalls += 1;
  };
  inference.run = async (request, audio, emit) => {
    inference.requests.push(request);
    runAudio = audio;
    emit({ event: 'stage', task_id: request.task_id, stage: 'transcribing' });
    emit({ event: 'transcript', task_id: request.task_id, text: '完整无损识别结果。', asr_results: [] });
    emit({ event: 'stage', task_id: request.task_id, stage: 'polishing' });
    emit({ event: 'result', task_id: request.task_id, text: '完整无损识别结果。', processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      markRecordFinishCalled();
      return { seconds: 2.0, emittedSegments: 0 };
    }
    if (command === 'audio.fetch') {
      fetchCalls += 1;
      return { audioBase64: wavPayload.toString('base64') };
    }
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);

    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64') });
    await feedStarted;

    const finishing = controller.finishRecording();
    await recordFinishCalled;
    rejectFeed(new Error('503 backend overloaded'));
    await finishing;

    assert.equal(finishCalls, 0);
    assert.equal(closeCalls, 1);
    assert.equal(fetchCalls, 1);
    assert.equal(inference.requests.length, 1);
    assert.deepEqual(runAudio, wavPayload);
    assert.equal(controller.state.draft, '完整无损识别结果。');
  } finally { await close(); }
});

test('慢 startAsrStream 导致预览队列超限丢块时该段跳过 finishAsrStream 并回退无损 WAV，下段恢复流式', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let releaseStart!: (res: { sessionId: string; model: string }) => void;
  let markSeg1Fed!: () => void;
  const seg1Fed = new Promise<void>(resolve => { markSeg1Fed = resolve; });
  const transcribeWavCalls: Buffer[] = [];
  const finishCalls: { closeAfter?: boolean; pcmBytes: Buffer }[] = [];
  let resetCalls = 0;

  inference.startAsrStream = () => new Promise(resolve => { releaseStart = resolve; });
  inference.feedAsrStreamChunk = async (_payload, _sessionId, pcm16Base64) => {
    assert.deepEqual(Buffer.from(pcm16Base64, 'base64'), Buffer.from([5, 6]));
    markSeg1Fed();
    return { confirmedText: '第二段预览', provisionalText: '' };
  };
  inference.transcribeSegment = async (_payload, wav) => {
    transcribeWavCalls.push(Buffer.from(wav));
    return { text: '第一段无损识别。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.finishAsrStream = async (_payload, _sessionId, options) => {
    const pcmBytes = options?.pcm16Base64 ? Buffer.from(options.pcm16Base64, 'base64') : Buffer.alloc(0);
    finishCalls.push({ closeAfter: options?.closeAfter, pcmBytes });
    return { text: '第二段流式完成。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.resetAsrStream = async () => {
    resetCalls += 1;
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        path: '/overflow.wav',
        seconds: 30.0,
        emittedSegments: 1,
        tailAudioBase64: Buffer.from('wav-tail').toString('base64'),
        tailPreviewPcm16Base64: Buffer.from([7, 8]).toString('base64'),
      };
    }
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);

    const bigChunk = Buffer.alloc(600_000, 1).toString('base64');
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: bigChunk });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: bigChunk });
    native.emit('audioSegment', {
      taskId,
      index: 0,
      audioBase64: Buffer.from('wav-seg0-full').toString('base64'),
      tailPreviewPcm16Base64: Buffer.from([3, 4]).toString('base64'),
    });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([5, 6]).toString('base64') });

    releaseStart({ sessionId: 'sess-overflow', model: 'qwen3-asr-1.7b' });
    await seg1Fed;
    await controller.finishRecording();

    assert.deepEqual(transcribeWavCalls, [Buffer.from('wav-seg0-full')]);
    assert.equal(resetCalls, 1);
    assert.equal(finishCalls.length, 1);
    assert.equal(finishCalls[0].closeAfter, true);
    assert.deepEqual(finishCalls[0].pcmBytes, Buffer.from([7, 8]));
    assert.equal(controller.state.draft, '第一段无损识别。第二段流式完成。');
  } finally { await close(); }
});

test('resetAsrStream 失败时不得死锁、应立即关闭远端流并让后续段回退 WAV', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'acpm';
  let markFirstFeedDone!: () => void;
  const firstFeedDone = new Promise<void>(resolve => { markFirstFeedDone = resolve; });
  let markResetFailed!: () => void;
  const resetFailed = new Promise<void>(resolve => { markResetFailed = resolve; });
  let closeCalls = 0;
  let feedCalls = 0;
  const finishCalls: number[] = [];
  const transcribeWavs: Buffer[] = [];

  inference.startAsrStream = async () => ({ sessionId: 'sess-reset-fail', model: 'qwen3-asr-1.7b' });
  inference.feedAsrStreamChunk = async () => {
    feedCalls += 1;
    markFirstFeedDone();
    return { confirmedText: '第一段预览', provisionalText: '' };
  };
  inference.finishAsrStream = async () => {
    finishCalls.push(finishCalls.length);
    return { text: '第一段完成。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.resetAsrStream = async () => {
    try {
      throw new Error('reset failed');
    } finally {
      markResetFailed();
    }
  };
  inference.closeAsrStream = async () => {
    closeCalls += 1;
  };
  inference.transcribeSegment = async (_payload, wav) => {
    transcribeWavs.push(Buffer.from(wav));
    return { text: '第二段兜底。', engine: 'qwen3-asr-1.7b', language: 'zh', languageSource: 'detected' };
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
  };
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      return {
        path: '/reset-fail.wav',
        seconds: 8.0,
        emittedSegments: 1,
        tailAudioBase64: Buffer.from('wav-seg1-tail').toString('base64'),
      };
    }
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);

    native.emit('audioPreviewChunk', { taskId, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await firstFeedDone;
    native.emit('audioSegment', { taskId, index: 0, audioBase64: Buffer.from('wav-seg0').toString('base64') });
    native.emit('audioPreviewChunk', { taskId, segmentIndex: 1, pcm16Base64: Buffer.from([3, 4]).toString('base64') });

    await resetFailed;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(closeCalls, 1);

    await Promise.race([
      controller.finishRecording(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('deadlocked')), 2000)),
    ]);

    assert.equal(feedCalls, 1);
    assert.deepEqual(finishCalls, [0]);
    assert.equal(closeCalls, 1);
    assert.deepEqual(transcribeWavs, [Buffer.from('wav-seg1-tail')]);
    assert.equal(controller.state.stage, 'idle');
    assert.equal(controller.state.draft, '第一段完成。第二段兜底。');
  } finally { await close(); }
});

test('finishRecording 发起后在 record.finish 返回前到达的 audioSegment 不得丢弃', async () => {
  const { controller, native, inference, close } = fixture();
  inference.mode = 'online';
  const segTexts = ['第一段', '第二段'];
  let segCalls = 0;

  inference.transcribeSegment = async () => {
    const text = segTexts[segCalls++] ?? '';
    return { text, engine: 'whisper-online', language: 'zh', languageSource: 'detected' };
  };
  inference.run = async (request, _audio, emit) => {
    inference.requests.push(request);
    emit({ event: 'transcript', task_id: request.task_id, text: request.text, asr_results: request.asr_results });
    emit({ event: 'result', task_id: request.task_id, text: request.text, processed: true });
  };

  let releaseRecordFinish!: (value: Record<string, unknown>) => void;
  const recordFinishGate = new Promise<Record<string, unknown>>(resolve => { releaseRecordFinish = resolve; });
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') return recordFinishGate;
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  try {
    await controller.perform('dictation', {});
    const taskId = String(native.arguments.find(c => c.command === 'record.start')?.args.taskId);
    const finishPromise = controller.finishRecording();
    // Emit in-flight audioSegment before record.finish resolves
    native.emit('audioSegment', { taskId, index: 0, audioBase64: Buffer.from('wav-0').toString('base64') });
    releaseRecordFinish({
      path: '/full.wav',
      seconds: 3.0,
      emittedSegments: 1,
      tailAudioBase64: Buffer.from('wav-tail').toString('base64'),
    });
    await finishPromise;

    assert.equal(segCalls, 2);
    assert.equal(controller.state.draft, '第一段第二段');
  } finally { await close(); }
});

test('翻译与保留原话恢复传入作用域词名，自然润色保持排除词库', async () => {
  const { controller, inference, close } = fixture();
  inference.mode = 'acpm';
  try {
    controller.saveTerm({ term: '言墨', group: 'global' });
    controller.saveTerm({ term: 'Codex', group: 'ai_tools' });
    controller.saveTerm({ term: '私密文档词', group: 'document' });

    // 1. 划词翻译接收作用域词名
    controller.ownSelection = async () => 'Please translate 言墨 and Codex.';
    inference.mode = 'translation';
    await controller.perform('selectionTranslation', { name: 'Codex App', category: 'ai_tools' });
    assert.deepEqual(inference.requests.at(-1)!.context.lexicon, [{ term: 'Codex' }, { term: '言墨' }]);

    // 2. 口述翻译接收作用域词名
    await controller.perform('voiceTranslation', { name: 'Codex App', category: 'ai_tools' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await controller.finishRecording();
    assert.deepEqual(inference.requests.at(-1)!.context.lexicon, [{ term: 'Codex' }, { term: '言墨' }]);

    // 3. 保留原话接收作用域词名
    await controller.updateSettings({ style: '保留原话' });
    inference.mode = 'raw';
    await controller.perform('dictation', { name: 'Codex App', category: 'ai_tools' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await controller.finishRecording();
    assert.deepEqual(inference.requests.at(-1)!.context.lexicon, [{ term: 'Codex' }, { term: '言墨' }]);

    // 4. 自然润色保持排除词库
    await controller.updateSettings({ style: '按应用自动' });
    inference.mode = 'acpm';
    await controller.perform('dictation', { name: 'Codex App', category: 'ai_tools' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await controller.finishRecording();
    assert.deepEqual(inference.requests.at(-1)!.context.lexicon, []);
  } finally { await close(); }
});

test('后台同步拉取新文稿后，纠词学习原子入库不覆盖已同步文稿与词条', async () => {
  const { controller, native, inference, directory, close } = fixture(false, true);
  inference.mode = 'acpm';
  try {
    controller.store.configureSync({
      deviceId: 'local-mac',
      vaultId: 'vault-concurrent-test',
      keyMacKey: Buffer.alloc(32, 7),
    });

    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    await new Promise(resolve => setTimeout(resolve, 380));
    await controller.finishRecording();
    const observationId = native.arguments.find(x => x.command === 'insert')!.args.observationId;

    // 模拟后台 SyncEngine 在用户敲 Enter 前拉取到远端文稿和词条
    controller.store.applyRemoteSyncTransaction(ctx => {
      ctx.upsertRemoteManuscript({
        id: 'remote-sync-ms',
        date: 780000000,
        original: '远端设备口述',
        text: '远端设备同步文稿。',
        seconds: 2,
        application: 'Android',
        polished: true,
      }, false);
      ctx.upsertRemoteLexiconTerm({
        id: 'remote-sync-term',
        term: '远端热词',
        hint: '',
        aliases: [],
        group: 'global',
      }, false);
    });

    // 10 秒内触发纠词学习（不经 reloadLibraryFromStore 也不能覆盖远端数据）
    native.emit('correction', { observationId, original: '联系沈言。', text: '联系沈砚。' });
    await new Promise(resolve => setImmediate(resolve));

    const ids = controller.state.library.manuscripts.map(m => m.id);
    assert.ok(ids.includes('remote-sync-ms'), '远端同步文稿不得被纠词写入覆盖丢失');
    const terms = controller.state.library.lexicon.map(t => t.term);
    assert.ok(terms.includes('远端热词'), '远端同步词条不得被纠词写入覆盖丢失');
    assert.ok(terms.includes('沈砚'), '新学纠词必须成功入库');

    const reopened = new LibraryStore(directory, defaultSettings());
    try {
      assert.ok(reopened.library.manuscripts.some(m => m.id === 'remote-sync-ms'));
      assert.ok(reopened.library.lexicon.some(t => t.term === '远端热词'));
      assert.ok(reopened.library.lexicon.some(t => t.term === '沈砚'));
    } finally { reopened.close(); }
  } finally { await close(); }
});

test('流式录音 record.finish 跳过全量 WAV 回传，仍通过 taskId 归档音频并在回退时按需调用 audio.fetch', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(24, 1)]);
  const flac = Buffer.from('fLaC\x00streamed-flac');
  let failFinishStream = false;
  const { controller, native, inference, close } = fixture(false, true);
  try {
    const baseCall = native.call.bind(native);
    native.call = async (command: string, args: Record<string, unknown> = {}) => {
      if (command === 'record.finish') {
        native.calls.push(command);
        native.arguments.push({ command, args });
        return { seconds: 1.5, emittedSegments: 0 };
      }
      if (command === 'audio.fetch') {
        native.calls.push(command);
        native.arguments.push({ command, args });
        return { audioBase64: wav.toString('base64') };
      }
      if (command === 'audio.archive') {
        native.calls.push(command);
        native.arguments.push({ command, args });
        return { audioData: flac.toString('base64') };
      }
      if (command === 'audio.release') {
        native.calls.push(command);
        native.arguments.push({ command, args });
        return { ok: true };
      }
      return baseCall(command, args);
    };

    inference.mode = 'acpm';
    inference.startAsrStream = async () => ({ sessionId: 'sess-stream-1', model: 'qwen3-asr-1.7b' });
    inference.feedAsrStreamChunk = async () => ({ confirmedText: '流式预览', provisionalText: '' });
    inference.finishAsrStream = async () => {
      if (failFinishStream) throw new Error('stream finish boom');
      return { text: '流式直出正文。', engine: 'qwen3-asr-1.7b', language: 'Chinese', languageSource: 'detected' };
    };
    inference.closeAsrStream = async () => {};
    inference.run = async (request, audio, emit) => {
      inference.requests.push(request);
      if (request.pretranscribed) {
        if (request.archive_audio && audio === undefined) {
          emit({ task_id: request.task_id, event: 'audio', audio_data: flac.toString('base64') });
        }
        emit({ task_id: request.task_id, event: 'result', text: request.text, processed: true });
        return;
      }
      assert.ok(Buffer.isBuffer(audio), '回退路径必须通过 audio.fetch 拿到 WAV Buffer');
      emit({ task_id: request.task_id, event: 'transcript', text: '回退转写正文。', asr_results: [{ engine_name: 'qwen3-asr-1.7b', transcript: '回退转写正文。', language: 'Chinese', language_source: 'detected' }] });
      emit({ task_id: request.task_id, event: 'audio', audio_data: flac.toString('base64') });
      emit({ task_id: request.task_id, event: 'result', text: '回退转写正文。', processed: true });
    };

    // Case 1: streaming succeeds -> record.finish receives includeWav: false, no audio.fetch, archives via taskId, releases buffer.
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const taskId1 = String([...native.arguments].reverse().find(entry => entry.command === 'record.start')!.args.taskId);
    native.emit('audioPreviewChunk', { taskId: taskId1, segmentIndex: 0, pcm16Base64: Buffer.alloc(640, 2).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 380));
    await controller.finishRecording();

    const finishArgs1 = native.arguments.find(entry => entry.command === 'record.finish')!.args;
    assert.equal(finishArgs1.includeWav, false);
    assert.equal(finishArgs1.keepForArchive, true);
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 0);
    assert.equal(native.calls.filter(c => c === 'audio.release').length, 1);
    assert.equal(controller.state.draft, '流式直出正文。');

    // Case 2: finishAsrStream fails -> audio.fetch is called on demand, then audio.release cleans up.
    failFinishStream = true;
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const taskId2 = String([...native.arguments].reverse().find(entry => entry.command === 'record.start')!.args.taskId);
    native.emit('audioPreviewChunk', { taskId: taskId2, segmentIndex: 0, pcm16Base64: Buffer.alloc(640, 3).toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 380));
    await controller.finishRecording();

    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 1);
    assert.equal(native.calls.filter(c => c === 'audio.release').length, 2);
    assert.equal(controller.state.draft, '回退转写正文。');
  } finally {
    await close();
  }
});

test('非流式录音即使存在 transcribeSegment 也直接传 includeWav: true 且不触发 audio.fetch', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(24, 1)]);
  const { controller, native, inference, close } = fixture(false, true);
  try {
    const baseCall = native.call.bind(native);
    native.call = async (command: string, args: Record<string, unknown> = {}) => {
      if (command === 'record.finish') {
        native.calls.push(command);
        native.arguments.push({ command, args });
        return { audioBase64: wav.toString('base64'), seconds: 1.5, emittedSegments: 0 };
      }
      return baseCall(command, args);
    };

    inference.mode = 'acpm';
    inference.transcribeSegment = async () => ({ text: 'unused', engine: 'qwen3-asr-1.7b', language: 'Chinese', languageSource: 'detected' });
    inference.run = async (request, audio, emit) => {
      inference.requests.push(request);
      assert.ok(Buffer.isBuffer(audio), '非流式路径应直接获得 record.finish 内联 WAV Buffer');
      emit({ task_id: request.task_id, event: 'result', text: '非流式正文。', processed: true });
    };

    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    await controller.finishRecording();

    const finishArgs = native.arguments.find(entry => entry.command === 'record.finish')!.args;
    assert.equal(finishArgs.includeWav, true);
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 0);
    assert.equal(controller.state.draft, '非流式正文。');
  } finally {
    await close();
  }
});

test('切换选中文稿或开始新录音后，flush 旧文稿草稿仍持久保存且不污染当前草稿', async () => {
  const { controller, directory, close } = fixture(false, true);
  try {
    const msA = {
      id: 'ms-old-flush',
      date: 100,
      original: '原始甲',
      text: '初始甲',
      seconds: 2,
      application: 'Notes',
      polished: true,
    };
    const msB = {
      id: 'ms-new-active',
      date: 200,
      original: '原始乙',
      text: '当前乙',
      seconds: 3,
      application: 'Notes',
      polished: true,
    };
    controller.store.library.manuscripts.push(msA, msB);
    controller.store.persist();
    controller.reloadLibraryFromStore();

    controller.select('ms-new-active');
    assert.equal(controller.state.selectedID, 'ms-new-active');
    assert.equal(controller.state.draft, '当前乙');

    controller.updateDraft('ms-old-flush', '失焦后延迟保存的甲');
    assert.equal(controller.state.selectedID, 'ms-new-active');
    assert.equal(controller.state.draft, '当前乙');
    assert.equal(controller.store.library.manuscripts.find(m => m.id === 'ms-old-flush')?.text, '失焦后延迟保存的甲');
    assert.equal(controller.store.library.manuscripts.find(m => m.id === 'ms-old-flush')?.userEdited, true);

    const reopened = new LibraryStore(directory, defaultSettings());
    try {
      const persisted = reopened.library.manuscripts.find(m => m.id === 'ms-old-flush');
      assert.equal(persisted?.text, '失焦后延迟保存的甲');
      assert.equal(persisted?.userEdited, true);
    } finally {
      reopened.close();
    }
  } finally {
    await close();
  }
});

test('preparing/划词翻译期间 flush 当前选中文稿草稿不丢失，手动重整当前文稿时仍阻断并发修改', async () => {
  const { controller, directory, inference, native, close } = fixture(false, true);
  try {
    controller.store.library.manuscripts.push({
      id: 'ms-busy-flush',
      date: 300,
      original: '原始丙',
      text: '初始丙',
      seconds: 2,
      application: 'Notes',
      polished: true,
    });
    controller.store.persist();
    controller.reloadLibraryFromStore();
    controller.select('ms-busy-flush');

    let releaseSelection!: () => void;
    const baseCall = native.call.bind(native);
    native.call = async (command: string, args: Record<string, unknown> = {}) => {
      if (command === 'capture') return { id: 'sel-dest-1', name: 'Browser' };
      if (command === 'selection') {
        await new Promise<void>(resolve => { releaseSelection = resolve; });
        return { text: 'hello world' };
      }
      return baseCall(command, args);
    };
    inference.mode = 'translation';

    const selPromise = controller.perform('selectionTranslation');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(controller.state.stage, 'preparing');
    assert.equal(controller.state.selectedID, 'ms-busy-flush');

    // 防抖定时器在划词翻译期间触发，仍应持久保存当前选中已入库文稿
    controller.updateDraft('ms-busy-flush', '划词翻译期间保存的丙');
    assert.equal(controller.state.draft, '划词翻译期间保存的丙');
    assert.equal(controller.store.library.manuscripts.find(m => m.id === 'ms-busy-flush')?.text, '划词翻译期间保存的丙');
    assert.equal(controller.store.library.manuscripts.find(m => m.id === 'ms-busy-flush')?.userEdited, true);

    releaseSelection();
    await selPromise;

    const reopened = new LibraryStore(directory, defaultSettings());
    try {
      assert.equal(reopened.library.manuscripts.find(m => m.id === 'ms-busy-flush')?.text, '划词翻译期间保存的丙');
    } finally {
      reopened.close();
    }

    // 手动重整当前选中文稿（task.manuscriptID === selectedID）时，仍禁止并发 updateDraft 覆盖
    let releasePolish!: () => void;
    inference.run = async (request, _audio, emit) => {
      inference.requests.push(request);
      if (request.operation === 'polish') {
        await new Promise<void>(resolve => { releasePolish = resolve; });
        emit({ task_id: request.task_id, event: 'result', text: '重整完成丙', processed: true });
      }
    };
    const polishPromise = controller.polishDraft();
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(controller.state.stage, 'idle');
    controller.updateDraft('ms-busy-flush', '重整期间被误改');
    assert.equal(controller.state.draft, '划词翻译期间保存的丙');
    assert.equal(controller.store.library.manuscripts.find(m => m.id === 'ms-busy-flush')?.text, '划词翻译期间保存的丙');
    releasePolish();
    await polishPromise;
    assert.equal(controller.state.draft, '重整完成丙');
  } finally {
    await close();
  }
});

test('写入粘贴先于截屏完成执行，且截屏完成后仍随文稿一起落库', async () => {
  const value = fixture();
  value.inference.mode = 'acpm';
  const { controller, native } = value;
  let releaseScreenshot!: () => void;
  let screenshotDone = false;
  let insertedBeforeScreenshot = false;
  controller.captureRecordingScreenshot = async () => {
    await new Promise<void>(resolve => { releaseScreenshot = resolve; });
    screenshotDone = true;
    return Buffer.from('delayed-avif');
  };
  const baseCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'insert') {
      insertedBeforeScreenshot = !screenshotDone;
      releaseScreenshot();
    }
    return baseCall(command, args);
  };
  try {
    await controller.updateSettings({ saveRecordingScreenshot: true, keepHistory: true });
    await controller.perform('dictation', {});
    await new Promise(resolve => setTimeout(resolve, 380));
    await controller.finishRecording();
    assert.equal(insertedBeforeScreenshot, true);
    const db = new DatabaseSync(controller.store.dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT screenshot_image, delivery_note FROM manuscripts').get();
      assert.deepEqual(Buffer.from(row!.screenshot_image as Uint8Array), Buffer.from('delayed-avif'));
      assert.match(String(row!.delivery_note), /粘贴/);
    } finally {
      db.close();
    }
  } finally {
    await value.close();
  }
});

test('文稿页手改正文经防抖合并后只触发一次提词并归入全局词库，删除文稿或无实质修改时不触发', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'yanmo-manuscript-learn-'));
  const native = new Native();
  const inference = new MockInference();
  const settings = defaultSettings();
  const controller = new Controller(new LibraryStore(directory, settings), native as unknown as NativeBridge, inference, { manuscriptEditDebounceMs: 25 });
  controller.state.acpm = structuredClone(inference.statusResult);
  controller.state.runtime.capabilities = { asr: 'acpm', text: 'acpm' };
  controller.state.runtime.status = 'ready';
  try {
    controller.saveTerm({ term: '已有词', hint: '', aliases: [] });
    controller.store.library.manuscripts.push(
      {
        id: 'ms-learn-1',
        date: 100,
        original: '联系沈言和陈默',
        text: '联系沈言。',
        seconds: 2,
        application: '微信',
        polished: true,
      },
      {
        id: 'ms-learn-2',
        date: 90,
        original: '明天开会',
        text: '明天开会。',
        seconds: 2,
        application: '备忘录',
        polished: true,
      },
    );
    controller.store.persist();
    controller.reloadLibraryFromStore();
    controller.select('ms-learn-1');

    // 连续编辑同一文稿，只应按首次修改前的基线合并提取一次
    controller.updateDraft('ms-learn-1', '联系沈砚');
    controller.updateDraft('ms-learn-1', '联系沈砚。');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(inference.correctionRequests.length, 1);
    assert.deepEqual(inference.correctionRequests[0], {
      original: '联系沈言。',
      corrected: '联系沈砚。',
      model: 'yanmo-correct-4b-cot',
      acpmToken: '',
    });
    const learned = controller.state.library.lexicon.find(item => item.term === '沈砚');
    assert.ok(learned);
    assert.equal(learned?.group, 'global');
    assert.deepEqual(controller.state.learnedTerms, ['沈砚']);
    controller.undoLearnedTerms();
    assert.equal(controller.state.library.lexicon.some(item => item.term === '沈砚'), false);

    // 仅删标点或编辑后立刻删除文稿时，均不触发提词
    controller.select('ms-learn-2');
    controller.updateDraft('ms-learn-2', '明天开会');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(inference.correctionRequests.length, 1);

    controller.updateDraft('ms-learn-2', '明天和沈砚开会。');
    controller.deleteManuscript('ms-learn-2');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(inference.correctionRequests.length, 1);
  } finally {
    await controller.shutdown();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Controller 录音期间触发 polish prefill 并在 finishRecording 时立即中止未完成 prefill', async () => {
  const { controller, inference, close } = fixture(false, true);
  let prefillSignal: AbortSignal | undefined;
  let prefillCalled = 0;
  let prewarmOpts: { skipAsr?: boolean } | undefined;
  inference.prewarm = async (_settings: any, _secrets: any, action: string, opts?: { skipAsr?: boolean }) => {
    inference.prewarms.push(action);
    prewarmOpts = opts;
  };
  inference.startAsrStream = async () => ({ sessionId: 'sess-pf', model: 'qwen3-asr-1.7b' });
  inference.feedAsrStreamChunk = async () => ({ confirmedText: '测试', provisionalText: '' });
  inference.finishAsrStream = async () => ({ text: '测试完成', engine: 'qwen3-asr-1.7b', language: 'Chinese', languageSource: 'detected' });
  inference.prefillPolish = async (_payload, signal) => {
    prefillCalled += 1;
    prefillSignal = signal;
    return 'yanmo-polish-live';
  };

  try {
    controller.state.runtime.capabilities.asr = 'acpm';
    controller.state.runtime.capabilities.text = 'acpm';
    await controller.perform('dictation', { name: 'Notes', before: '已有前文' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prefillCalled, 1);
    assert.equal(prewarmOpts?.skipAsr, true);
    assert.equal(prefillSignal?.aborted, false);
    await controller.finishRecording();
    assert.equal(prefillSignal?.aborted, true);
  } finally {
    await close();
  }
});

test('流式听写启用 SenseVoice 时按需 audio.fetch 复核、保存双路候选并保持归档释放', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(24, 1)]);
  const flac = Buffer.from('fLaC\x00streamed-sv');
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-stream-sv-'));
  let installedSecondary = true;
  let streamLang = 'Chinese';
  let segmentLangs: string[] = ['Chinese'];
  const seenUrls: string[] = [];
  let lastPolishBody: Record<string, unknown> | undefined;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seenUrls.push(req.url!);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/v1/models') {
        res.end(JSON.stringify({
          models: [
            { id: 'qwen3-asr-1.7b', capability: 'asr', display_name: 'Qwen3-ASR 1.7B', installed: true, state: 'WARM' },
            { id: 'sensevoice-small', capability: 'asr', display_name: 'SenseVoice Small (CPU)', installed: installedSecondary, state: 'STOPPED' },
            { id: 'yanmo-correct-4b-cot', capability: 'llm', display_name: 'Yanmo 4B', installed: true, state: 'WARM' },
            { id: 'speech-vad-pyannote', capability: 'vad', display_name: 'VAD', installed: true, state: 'WARM' },
          ],
        }));
      } else if (req.url === '/v1/models/prewarm') {
        res.end(JSON.stringify({ models: [] }));
      } else if (req.url === '/v1/audio/transcriptions/stream/start') {
        res.end(JSON.stringify({ session_id: 'sv-sess', model: 'qwen3-asr-1.7b', sample_rate: 16000 }));
      } else if (req.url === '/v1/audio/transcriptions/stream/reset') {
        res.end(JSON.stringify({ session_id: 'sv-sess', status: 'ok' }));
      } else if (req.url === '/v1/audio/transcriptions/stream/finish') {
        const lang = segmentLangs.shift() ?? streamLang;
        res.end(JSON.stringify({ session_id: 'sv-sess', text: '预算三千五百元', language: lang, decode_ms: 10 }));
      } else if (req.url === '/v1/audio/transcriptions') {
        res.end(JSON.stringify({ text: '预算3500元', language: 'zh', duration_ms: 1200 }));
      } else if (req.url === '/v1/chat/completions') {
        lastPolishBody = JSON.parse(body);
        res.end(JSON.stringify({
          choices: [{ message: { content: '预算3500元' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
        }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const native = new Native();
  const origCall = native.call.bind(native);
  native.call = async (command, args = {}) => {
    if (command === 'record.finish') {
      native.calls.push(command);
      native.arguments.push({ command, args });
      return { seconds: 1.5, emittedSegments: 0, tailPreviewPcm16Base64: Buffer.from([1, 2, 3, 4]).toString('base64') };
    }
    if (command === 'audio.fetch') {
      native.calls.push(command);
      native.arguments.push({ command, args });
      return { audioBase64: wav.toString('base64') };
    }
    if (command === 'audio.archive') {
      native.calls.push(command);
      native.arguments.push({ command, args });
      return { audioBase64: flac.toString('base64') };
    }
    if (command === 'audio.release') {
      native.calls.push(command);
      native.arguments.push({ command, args });
      return { ok: true };
    }
    if (command === 'insert') return { delivery: 'confirmed', name: 'Notes', appKey: 'com.apple.Notes' };
    return origCall(command, args);
  };

  const settings = defaultSettings();
  settings.acpm = { ...settings.acpm, mode: 'remote', remoteBaseURL: `http://127.0.0.1:${port}` };
  const store = new LibraryStore(dir, settings);
  const inference = new InferenceService({
    promptsDir: resolve(__dirname, '../../engine'),
    archiveAudio: async () => flac,
  });
  const origPrewarm = inference.prewarm.bind(inference);
  let lastPrewarmOptions: { skipAsr?: boolean; includeSecondaryAsr?: boolean } | undefined;
  inference.prewarm = async (s, sec, act, opts) => {
    lastPrewarmOptions = opts;
    return origPrewarm(s, sec, act, opts);
  };
  const controller = new Controller(store, native as unknown as NativeBridge, inference);
  controller.setAcpmToken('tok');

  try {
    await controller.checkModels();
    assert.equal(controller.state.acpm.secondaryAsrReady, true);

    // Case 1: Chinese stream + secondaryAsrReady -> audio.fetch, reviewing stage, 2 asrResults saved, audio archived
    const stages: string[] = [];
    controller.on('state', state => {
      if (stages.at(-1) !== state.stage) stages.push(state.stage);
    });
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const t1 = String(native.arguments.filter(e => e.command === 'record.start').at(-1)?.args.taskId);
    native.emit('audioPreviewChunk', { taskId: t1, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
    await controller.finishRecording();

    assert.equal(lastPrewarmOptions?.includeSecondaryAsr, true);
    assert.ok(stages.includes('reviewing'));
    const reviewingIdx = stages.indexOf('reviewing');
    const polishingIdx = stages.indexOf('polishing');
    assert.ok(reviewingIdx >= 0 && polishingIdx > reviewingIdx, `expected reviewing before polishing, got: ${stages.join(' -> ')}`);
    assert.equal(stages.some((stage, i) => i > 0 && stages[i - 1] === 'polishing' && stage === 'reviewing'), false);
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 1);
    assert.equal(native.calls.filter(c => c === 'audio.release').length, 1);
    assert.equal(seenUrls.includes('/v1/audio/transcriptions'), true);
    const saved = controller.state.library.manuscripts[0];
    assert.equal(saved.asrResults?.length, 2);
    assert.equal(saved.asrResults?.[1].engine_name, 'SenseVoice Small');
    assert.equal(saved.hasAudio, true);
    const polishUser = JSON.parse((lastPolishBody!.messages as { content: string }[])[1].content);
    assert.equal(polishUser.ASR_RESULTS.length, 2);

    // Case 2: Multi-segment consistent Chinese -> runs audio.fetch
    segmentLangs = ['Chinese', 'Chinese'];
    seenUrls.length = 0;
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const t2 = String(native.arguments.filter(e => e.command === 'record.start').at(-1)?.args.taskId);
    native.emit('audioSegment', { taskId: t2, index: 0, audioBase64: wav.toString('base64'), tailPreviewPcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
    await controller.finishRecording();
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 2);
    assert.equal(seenUrls.includes('/v1/audio/transcriptions'), true);

    // Case 3: Multi-segment mixed Chinese + Japanese -> resets to unknown, skips audio.fetch & secondary ASR
    segmentLangs = ['Chinese', 'Japanese'];
    seenUrls.length = 0;
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const t3 = String(native.arguments.filter(e => e.command === 'record.start').at(-1)?.args.taskId);
    native.emit('audioSegment', { taskId: t3, index: 0, audioBase64: wav.toString('base64'), tailPreviewPcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
    await controller.finishRecording();
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 2);
    assert.equal(seenUrls.includes('/v1/audio/transcriptions'), false);

    // Case 4: Japanese single segment -> skips audio.fetch
    segmentLangs = ['Japanese'];
    seenUrls.length = 0;
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const t4 = String(native.arguments.filter(e => e.command === 'record.start').at(-1)?.args.taskId);
    native.emit('audioPreviewChunk', { taskId: t4, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
    await controller.finishRecording();
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 2);

    // Case 5: polishEnabled=false -> skips audio.fetch
    segmentLangs = ['Chinese'];
    await controller.updateSettings({ polishEnabled: false });
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const t5 = String(native.arguments.filter(e => e.command === 'record.start').at(-1)?.args.taskId);
    native.emit('audioPreviewChunk', { taskId: t5, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
    await controller.finishRecording();
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 2);

    // Case 6: secondaryAsrReady=false -> skips audio.fetch
    await controller.updateSettings({ polishEnabled: true });
    installedSecondary = false;
    await controller.checkModels();
    assert.equal(controller.state.acpm.secondaryAsrReady, false);
    segmentLangs = ['Chinese'];
    await controller.perform('dictation', { name: 'Notes', category: 'document' });
    const t6 = String(native.arguments.filter(e => e.command === 'record.start').at(-1)?.args.taskId);
    native.emit('audioPreviewChunk', { taskId: t6, segmentIndex: 0, pcm16Base64: Buffer.from([1, 2]).toString('base64') });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
    await controller.finishRecording();
    assert.equal(native.calls.filter(c => c === 'audio.fetch').length, 2);
  } finally {
    await controller.shutdown();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
