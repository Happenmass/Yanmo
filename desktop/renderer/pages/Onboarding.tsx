import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { type MainWindowState } from '../../ipc-contract';
import { Action, busy, LANGUAGES, Page, shortcutLabel, shortcutNeedsEventTap, shortcutID } from '../../shared';
import { api, asrModelChoices, BrandMark, BrushCheck, BrushMeter, capabilityLabel, Dot, keycap } from '../components/Brand';

const guideSteps: { action?: Action; name: string; title: string; caption: string; lines: (keys: string, target: string) => string[] }[] = [
  { action: 'dictation', name: '语音输入', title: '开口，即成文字。', caption: '在任何输入框里说话，言墨把它写下来。', lines: keys => ['把光标放进任意输入框', '按一下 ' + keys + ' 开始说话', '说完再按一次，文字写入光标处；Esc 取消'] },
  { action: 'selectionTranslation', name: '划词翻译', title: '选中，即见译文。', caption: '读到另一种语言，选中它就好。', lines: (keys, target) => ['在任意应用里选中一段文字', '按下 ' + keys, '译为' + target + '，结果出现在独立弹窗，原文不被改动'] },
  { action: 'voiceTranslation', name: '口述翻译', title: '说中文，写外文。', caption: '照常开口，写进输入框的是译文。', lines: (keys, target) => ['把光标放进输入框，按下 ' + keys + ' 说话', '浮层出现「译」字，表示这一次会翻译', '说完再按一次，' + target + '译文写入光标处'] },
  { name: '翻译弹窗', title: '译文，另起一页。', caption: '划词翻译的结果在独立弹窗里，不改动原文。', lines: () => ['在弹窗顶部切换目标语言，或重新翻译', '「排版 / 源码」切换 Markdown 显示', '复制译文后关闭，译文不会保存'] },
];

const guideSample = 'The reading group moves to Thursday. Please bring the draft notes and any open questions.';

export const modelsReady = (state: MainWindowState) => state.modelsChecked && state.runtime.capabilities.asr !== 'unavailable';

export function ModelSetup({ state }: { state: MainWindowState }) {
  const { settings, acpm, checking, modelsChecked, runtime } = state;
  const needsASR = runtime.capabilities.asr === 'unavailable';
  const asrChoices = asrModelChoices(state);
  return (
    <section className="guide">
      <header className="guide-top">
        <span>初次见面</span>
        <button className="text-button" onClick={() => void api('settings', { onboarded: true }).then(result => { if (result.ok) void api('page', 'settings'); })}>跳过引导</button>
      </header>
      <div className="guide-body">
        <div className="guide-text">
          <h2 className="brush-reveal">先备好笔墨。</h2>
          <p className="guide-caption">言墨通过 AcpmRuntime 提供本地语音识别与文字整理；也可跳过引导在设置中改用远程服务或在线 API。</p>
          {needsASR && <>
            {acpm.connected ? <>
              <p className="fine-print">已连接到 AcpmRuntime，但当前选择的语音识别模型尚未安装。请在 AcpmRuntime「模型」页安装，或切换到已安装的模型。</p>
              <label className="inline-setting">
                <span>语音识别模型</span>
                <select aria-label="语音识别模型" disabled={checking} value={settings.acpm.asrModel} onChange={event => void api('settings', { acpm: { ...settings.acpm, asrModel: event.target.value } })}>
                  {asrChoices.map(item => <option key={item.id} value={item.id}>{item.displayName || item.id}{acpm.connected ? `（${item.installed ? '已安装' : '未安装'}）` : ''}</option>)}
                </select>
              </label>
            </> : <p className="fine-print">请先启动 AcpmRuntime 并安装语音识别模型（如 qwen3-asr-1.7b 或 qwen3-asr-0.6b），然后点击重新检测。</p>}
            <button className="button primary" disabled={checking} onClick={() => void api('check')}>{!modelsChecked || checking ? '正在检测 AcpmRuntime…' : '重新检测'}</button>
          </>}
          {state.notice && <p className="fine-print" role="status">{state.notice}</p>}
        </div>
        <figure className="guide-figure">
          <div className="model-check">
            <Dot ready={acpm.connected}>AcpmRuntime · {acpm.connected ? '已连接' : '未连接'}</Dot>
            <Dot ready={!needsASR}>语音识别 · {capabilityLabel[runtime.capabilities.asr]}</Dot>
            <Dot ready={runtime.capabilities.text !== 'unavailable'}>文字整理 · {capabilityLabel[runtime.capabilities.text]}</Dot>
          </div>
        </figure>
      </div>
    </section>
  );
}

/** A real field, so dictation and translation can be tried in place; step two starts with a phrase selected. */
function PracticeField({ value, onChange, placeholder, select }: { value: string; onChange: (value: string) => void; placeholder: string; select: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const field = ref.current!;
    field.focus();
    const start = field.value.indexOf('Please');
    if (select && start >= 0) field.setSelectionRange(start, start + 'Please bring the draft notes'.length);
    else field.setSelectionRange(field.value.length, field.value.length);
  }, [select]);
  return <textarea ref={ref} className="guide-practice" aria-label="试写区" spellCheck={false} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)} />;
}

/** Miniature of the selection translation popup; sample text is fictional. */
function GuidePopup() {
  return (
    <div className="guide-window guide-popup" aria-hidden="true">
      <i className="guide-lights" />
      <header><BrandMark small /><div><strong>划词翻译</strong><p>读懂另一种表达</p></div></header>
      <div className="guide-row"><span>译为 英语 ▾</span><span className="segmented"><b>排版</b><span>源码</span></span></div>
      <div className="guide-row">▸ 原文 · 32 字</div>
      <p className="guide-result">A quiet sentence crosses the page.<br />Its meaning remains, in another tongue.</p>
      <footer><span className="guide-seal">复制译文</span><span>关闭</span></footer>
    </div>
  );
}

export function Onboarding({ state }: { state: MainWindowState }) {
  const [step, setStep] = useState(0);
  const [notes, setNotes] = useState('');
  const [sample, setSample] = useState(guideSample);
  const { action, title, caption, lines } = guideSteps[step];
  const settings = state.settings;
  const keys = action ? settings.shortcuts[action] : [];
  const target = LANGUAGES[action === 'voiceTranslation' ? settings.voiceTarget : settings.selectionTarget];
  const finish = (page: Page = 'desk') => void api('settings', { onboarded: true }).then(result => { if (result.ok) void api('page', page); });
  const last = step === guideSteps.length - 1;
  // Without Accessibility the event tap never sees FN, so macOS opens its own 🌐 emoji picker instead.
  const needsGrant = keys.some(shortcutNeedsEventTap) && !state.native.eventTap;
  const textReady = state.runtime.capabilities.text !== 'unavailable';
  const textSourceText = state.runtime.capabilities.text === 'online'
    ? '翻译使用你配置的在线文字处理 API'
    : state.runtime.capabilities.text === 'acpm'
      ? '翻译使用 AcpmRuntime 本地文字模型'
      : '文字处理服务待配置';

  return (
    <section className="guide">
      <header className="guide-top"><span>初次见面</span><button className="text-button" onClick={() => finish()}>跳过引导</button></header>
      <nav className="guide-rail" aria-label="引导步骤">
        {guideSteps.map((item, index) => (
          <button key={item.name} aria-current={index === step ? 'step' : undefined} onClick={() => setStep(index)}>
            {'一二三四'[index]}　{item.name}
          </button>
        ))}
      </nav>
      <div className="guide-body" key={step}>
        <div className="guide-text">
          <h2 className="brush-reveal">{action === 'voiceTranslation' && settings.voiceTarget === 'zh-Hans' ? '说外文，写中文。' : title}</h2>
          <p className="guide-caption">{caption}</p>
          <ol>{lines(keys.length ? keys.map(shortcutLabel).join(' 或 ') : '快捷键', target).map(line => <li key={line}>{line}</li>)}</ol>
          {action
            ? keys.length
              ? <div className="key-list">{keys.map((key, index) => <span className="guide-key" key={shortcutID(key)}>{index > 0 && <em>或</em>}{keycap(key)}</span>)}</div>
              : <button className="text-button red" onClick={() => finish('settings')}>尚未设置快捷键，去设置 →</button>
            : <Dot ready={textReady}>{textSourceText}</Dot>}
          {step > 0 && !textReady && <p className="fine-print">请在 AcpmRuntime 中安装文字模型，或在设置中启用在线文字处理 API 后试用翻译。</p>}
          {needsGrant && (
            <div className="permission-line guide-permission">
              <Dot ready={false}>辅助功能 · 待授权</Dot>
              <button className="text-button red" onClick={event => { const { x, y, width, height } = event.currentTarget.getBoundingClientRect(); void api('permissions', { x, y, width, height }); }}>授予权限</button>
              <button className="text-button" onClick={() => void api('check')}>重新检查</button>
              <p className="fine-print">言墨需要辅助功能权限才能接收 {keys.map(shortcutLabel).join('、')}；未授权时按 FN 会打开系统表情面板。</p>
            </div>
          )}
        </div>
        <figure className="guide-figure">
          {step === 3 ? <GuidePopup /> : (
            <div className="guide-window">
              <i className="guide-lights" aria-hidden="true" />
              <PracticeField
                key={step}
                select={step === 1}
                value={step === 1 ? sample : notes}
                onChange={step === 1 ? setSample : setNotes}
                placeholder={step === 1 ? '' : keys.length ? '光标已在这里。按 ' + shortcutLabel(keys[0]) + ' 说一句话试试，也可以直接打字。' : '可以直接在这里打字。'}
              />
              {step !== 1 && !busy(state.stage) && (
                <div className="voice-overlay guide-capsule" aria-hidden="true">
                  <span className="overlay-cancel"><X size={13} /></span>
                  <BrushMeter level={.45} />
                  {step === 2 && <span className="translation-mark">译</span>}
                  <time>00:04</time>
                  <span className="overlay-finish"><BrushCheck /></span>
                </div>
              )}
            </div>
          )}
          <figcaption>{['试写区：说完的文字会写在这里', '已选好一句，按快捷键看译文', '「译」字提示这一次写入的是译文', '弹窗可移动，关闭即清除'][step]}</figcaption>
        </figure>
      </div>
      <footer className="guide-footer">
        <span>{step + 1} / {guideSteps.length}</span>
        <button className="text-button" disabled={!step} onClick={() => setStep(step - 1)}>上一步</button>
        <button className="button primary" onClick={() => last ? finish() : setStep(step + 1)}>{last ? '开始落笔' : '下一步'}</button>
      </footer>
    </section>
  );
}
