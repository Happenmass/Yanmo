import { version as appVersion } from '../../../package.json';
import { useEffect, useState } from 'react';
import { type MainWindowState } from '../../ipc-contract';
import {
  ACTIONS,
  type Action,
  busy,
  CAPABILITIES,
  type Capability,
  MODIFIER_NAMES,
  type Settings,
  shortcutID,
  shortcutNeedsEventTap,
  STYLES,
} from '../../shared';
import {
  api,
  asrModelChoices,
  CheckSetting,
  Dot,
  keycap,
  LanguageSelect,
  PreferenceSection,
  textModelChoices,
} from '../components/Brand';
import { SyncSection } from '../SyncSection';
import { AgentAccessSection } from '../AgentAccessSection';

function AcpmSection({ state }: { state: MainWindowState }) {
  const { settings, acpm } = state;
  const saved = settings.acpm;
  const [mode, setMode] = useState<'local' | 'remote'>(saved.mode);
  const [remoteBaseURL, setRemoteBaseURL] = useState(saved.remoteBaseURL);
  const [token, setToken] = useState('');
  useEffect(() => {
    setMode(saved.mode);
    setRemoteBaseURL(saved.remoteBaseURL);
  }, [saved.mode, saved.remoteBaseURL]);
  const asrChoices = asrModelChoices(state);
  const textChoices = textModelChoices(state);
  const saveConnection = (nextMode: 'local' | 'remote' = mode) => {
    void api('acpmSave', { ...saved, mode: nextMode, remoteBaseURL, token }).then(result => {
      if (result.ok) setToken('');
    });
  };
  return (
    <PreferenceSection title="AcpmRuntime 服务">
      <div className="model-check">
        <Dot ready={acpm.connected}>AcpmRuntime · {acpm.connected ? (saved.mode === 'remote' ? '已连接（远程）' : '已连接（本机）') : '未连接'}</Dot>
        <Dot ready={acpm.asrReady}>语音模型{acpm.asrReady ? '就绪' : '未安装'}</Dot>
        <Dot ready={acpm.secondaryAsrReady}>中英复核{acpm.secondaryAsrReady ? '就绪' : '未安装'}</Dot>
        <Dot ready={acpm.textReady}>文字模型{acpm.textReady ? '就绪' : '未安装'}</Dot>
        <button className="button compact" disabled={state.checking} onClick={() => void api('check')}>{state.checking ? '正在检查…' : '重新检测'}</button>
      </div>
      {!acpm.connected && acpm.error && <p className="fine-print red" role="status">{acpm.error}</p>}
      <label className="inline-setting">
        <span>连接方式</span>
        <select aria-label="AcpmRuntime 连接方式" value={mode} onChange={event => {
          const next = event.target.value as 'local' | 'remote';
          setMode(next);
          if (next === 'local') saveConnection('local');
        }}>
          <option value="local">同机自动发现（默认）</option>
          <option value="remote">局域网 / 远程地址</option>
        </select>
      </label>
      {mode === 'remote' && (
        <div className="online-setting">
          <label className="model-field"><span>AcpmRuntime 服务地址</span><input value={remoteBaseURL} placeholder="http://acpm.local:18790" spellCheck={false} onChange={event => setRemoteBaseURL(event.target.value)} /></label>
          <label className="model-field"><span>Bearer Token</span><input type="password" value={token} autoComplete="off" placeholder={state.acpmTokenSaved ? '已保存在钥匙串；输入新值可替换' : '在 AcpmRuntime 设置或菜单栏 ⌥⌘C 复制'} onChange={event => setToken(event.target.value)} /></label>
          <div className="online-actions">
            <button className="button compact primary" disabled={!remoteBaseURL.trim()} onClick={() => saveConnection('remote')}>保存连接</button>
            {state.acpmTokenSaved && <button className="text-button" onClick={() => void api('acpmTokenClear')}>删除 Token</button>}
          </div>
        </div>
      )}
      <label className="inline-setting">
        <span>语音识别模型</span>
        <select aria-label="语音识别模型" disabled={state.checking} value={saved.asrModel} onChange={event => void api('settings', { acpm: { ...saved, asrModel: event.target.value } })}>
          {asrChoices.map(item => <option key={item.id} value={item.id}>{item.displayName || item.id}{acpm.connected ? `（${item.installed ? '已安装' : '未安装'}）` : ''}</option>)}
        </select>
      </label>
      <label className="inline-setting">
        <span>文字处理模型</span>
        <select aria-label="文字处理模型" disabled={state.checking} value={saved.textModel} onChange={event => void api('settings', { acpm: { ...saved, textModel: event.target.value } })}>
          {textChoices.map(item => <option key={item.id} value={item.id}>{item.displayName || item.id}{acpm.connected ? `（${item.installed ? '已安装' : '未安装'}）` : ''}</option>)}
        </select>
      </label>
      <CheckSetting title="识别前使用 CPU VAD 检测人声（无语音时跳过识别）" checked={saved.vadEnabled} onChange={value => void api('settings', { acpm: { ...saved, vadEnabled: value } })} />
      <p className="fine-print">模型下载、加载与内存驻留策略由 AcpmRuntime 统一管理。</p>
    </PreferenceSection>
  );
}

function OnlineSetting({ capability, state }: { capability: Capability; state: MainWindowState }) {
  const saved = state.settings.online[capability];
  const isASR = capability === 'asr';
  const [baseURL, setBaseURL] = useState(saved.baseURL);
  const [model, setModel] = useState(saved.model);
  const [key, setKey] = useState('');
  useEffect(() => {
    setBaseURL(saved.baseURL);
    setModel(saved.model);
  }, [saved.baseURL, saved.model]);
  const save = (enabled: boolean) => void api('online', { capability, enabled, baseURL, model, key }).then(result => { if (result.ok) setKey(''); });
  const complete = !!baseURL.trim() && !!model.trim();
  return (
    <div className="online-setting">
      <header><strong>{CAPABILITIES[capability]}</strong><Dot ready={saved.enabled}>{saved.enabled ? '已启用' : '使用 AcpmRuntime'}</Dot></header>
      <label className="model-field"><span>服务地址（Base URL）</span><input value={baseURL} placeholder="https://api.example.com/v1" spellCheck={false} onChange={event => setBaseURL(event.target.value)} /></label>
      <label className="model-field"><span>模型 ID</span><input value={model} placeholder={capability === 'asr' ? '例如 whisper-1' : '例如 qwen-plus'} spellCheck={false} onChange={event => setModel(event.target.value)} /></label>
      <label className="model-field"><span>API Key</span><input type="password" value={key} autoComplete="off" placeholder={state.onlineKeys[capability] ? '已保存在钥匙串；输入新值可替换' : '本机服务可留空'} onChange={event => setKey(event.target.value)} /></label>
      <div className="online-actions">
        {saved.enabled ? <>
          <button className="button compact" onClick={() => save(true)}>保存</button>
          <button className="button compact" onClick={() => save(false)}>改回 AcpmRuntime</button>
        </> : <>
          <button className="button compact primary" disabled={!complete} onClick={() => save(true)}>{isASR ? '启用在线语音识别' : '启用文字处理 API'}</button>
          <button className="text-button" onClick={() => save(false)}>仅保存</button>
        </>}
        {state.onlineKeys[capability] && <button className="text-button" onClick={() => void api('onlineKeyClear', capability)}>删除 API Key</button>}
      </div>
    </div>
  );
}

function ShortcutCapture({ state }: { state: MainWindowState }) {
  const [preview, setPreview] = useState('请按下一组快捷键，松开保存；Esc 取消…');
  useEffect(() => {
    if (state.native.eventTap) return;
    const held = new Set<number>();
    const candidate = new Set<number>();
    let invalid = false;
    const modifiers: Record<string, number> = { ControlLeft: 59, ControlRight: 62, ShiftLeft: 56, ShiftRight: 60, AltLeft: 58, AltRight: 61, MetaLeft: 55, MetaRight: 54 };
    const codes: Record<string, number> = { KeyA: 0, KeyS: 1, KeyD: 2, KeyF: 3, KeyH: 4, KeyG: 5, KeyZ: 6, KeyX: 7, KeyC: 8, KeyV: 9, KeyB: 11, KeyQ: 12, KeyW: 13, KeyE: 14, KeyR: 15, KeyY: 16, KeyT: 17, Digit1: 18, Digit2: 19, Digit3: 20, Digit4: 21, Digit6: 22, Digit5: 23, Equal: 24, Digit9: 25, Digit7: 26, Minus: 27, Digit8: 28, Digit0: 29, BracketRight: 30, KeyO: 31, KeyU: 32, BracketLeft: 33, KeyI: 34, KeyP: 35, KeyL: 37, KeyJ: 38, Quote: 39, KeyK: 40, Semicolon: 41, Backslash: 42, Comma: 43, Slash: 44, KeyN: 45, KeyM: 46, Period: 47, Space: 49, Backquote: 50, F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111 };
    const down = (event: KeyboardEvent) => {
      event.preventDefault();
      if (event.repeat) return;
      const modifier = modifiers[event.code];
      if (modifier) {
        if (!held.size) { candidate.clear(); invalid = false; }
        held.add(modifier);
        candidate.add(modifier);
        setPreview([...candidate].map(code => MODIFIER_NAMES[code]).join(' + ') + '，松开保存');
        return;
      }
      invalid = true;
      if (event.code === 'Escape') { void api('captureEnd'); return; }
      const code = codes[event.code];
      if (code !== undefined) void api('captureSave', { keyCode: code, modifiers: (event.ctrlKey ? 4096 : 0) | (event.altKey ? 2048 : 0) | (event.shiftKey ? 512 : 0) | (event.metaKey ? 256 : 0), keyLabel: event.code === 'Space' ? 'Space' : event.key.toUpperCase() });
    };
    const up = (event: KeyboardEvent) => {
      const code = modifiers[event.code];
      if (!code || !held.delete(code)) return;
      if (!held.size && !invalid) void api('captureSave', { keyCode: 0, modifiers: 0, keyLabel: [...candidate].sort((a, b) => a - b).map(key => MODIFIER_NAMES[key]).join(' + '), modifierKeys: [...candidate].sort((a, b) => a - b) });
    };
    const mouse = () => { invalid = true; };
    document.addEventListener('keydown', down, true);
    document.addEventListener('keyup', up, true);
    document.addEventListener('mousedown', mouse, true);
    return () => {
      document.removeEventListener('keydown', down, true);
      document.removeEventListener('keyup', up, true);
      document.removeEventListener('mousedown', mouse, true);
    };
  }, [state.native.eventTap]);
  return <div className="shortcut-capture" role="status"><span>{preview}</span><button className="text-button" onClick={() => void api('captureEnd')}>取消录制</button></div>;
}

export function Preferences({ state }: { state: MainWindowState }) {
  const settings = state.settings;
  const patch = (value: Partial<Settings>) => void api('settings', value);
  return (
    <div className="preferences page-scroll">
      <h2>让言墨，顺手一些。</h2>
      <fieldset disabled={busy(state.stage)}>
        <PreferenceSection title="快捷键与翻译">
          {(Object.keys(ACTIONS) as Action[]).map(action => (
            <div className="shortcut-editor" key={action}>
              <header>
                <strong>{ACTIONS[action]}</strong>
                {action !== 'dictation' && (
                  <LanguageSelect
                    value={action === 'voiceTranslation' ? settings.voiceTarget : settings.selectionTarget}
                    onChange={language => patch(action === 'voiceTranslation' ? { voiceTarget: language } : { selectionTarget: language })}
                  />
                )}
              </header>
              <p>{action === 'dictation' ? '轻按开始，再按结束；Esc 取消。' : action === 'voiceTranslation' ? '说完后翻译成目标语言，并粘贴到原输入框。' : '选中文字后按快捷键，在独立弹窗查看译文。'}</p>
              {settings.shortcuts[action].map(key => (
                <div className="shortcut-row" key={shortcutID(key)}>
                  {keycap(key)}
                  <span className="spacer" />
                  {shortcutNeedsEventTap(key) && <Dot ready={state.native.eventTap}>{state.native.eventTap ? '已启用' : '待授权'}</Dot>}
                  <button className="text-button" disabled={!!state.captureAction || (action === 'dictation' && settings.shortcuts[action].length === 1)} onClick={() => void api('shortcutRemove', { action, id: shortcutID(key) })}>移除</button>
                </div>
              ))}
              {state.captureAction === action ? <ShortcutCapture state={state} /> : (
                <div className="shortcut-actions">
                  <button className="button compact" disabled={!!state.captureAction} onClick={() => void api('capture', action)}>添加快捷键</button>
                  <button className="text-button" disabled={!!state.captureAction} onClick={() => void api('shortcutReset', action)}>恢复默认</button>
                </div>
              )}
            </div>
          ))}
          {state.shortcutNotice && <p className="red" role="status">{state.shortcutNotice}</p>}
          <div className="permission-line">
            <Dot ready={state.native.accessibility}>辅助功能 · {state.native.accessibility ? '已授权' : '待授权'}</Dot>
            <button className="text-button red" onClick={event => { const { x, y, width, height } = event.currentTarget.getBoundingClientRect(); void api('permissions', { x, y, width, height }); }}>请求权限</button>
            <button className="text-button" onClick={() => void api('check')}>重新检查权限</button>
          </div>
        </PreferenceSection>
        <PreferenceSection title="麦克风">
          <label className="inline-setting">
            <span>输入设备</span>
            <select aria-label="输入设备" value={settings.microphone} onChange={event => patch({ microphone: event.target.value })}>
              <option value="">跟随系统</option>
              {state.native.devices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}
            </select>
          </label>
          <p className="fine-print">仅选择言墨使用的输入设备，不更改系统默认麦克风。录音无提示音，不回放麦克风声音。</p>
        </PreferenceSection>
        <AcpmSection state={state} />
        <SyncSection state={state} />
        <AgentAccessSection state={state} />
        <PreferenceSection title="API 服务">
          <p className="fine-print">可按需为语音识别或文字处理单独切换为兼容 OpenAI 的在线 API；未启用时默认使用 AcpmRuntime。文字请求可包含转写和已启用的光标上下文。语音写入后 25 秒内按 Enter（或 Command + Enter），当前输入框的可读正文可能与上一段口述一起交给同一文字服务提取词条。只有启用在线语音识别时才会发送音频和热词。API Key 加密保存。</p>
          {(Object.keys(CAPABILITIES) as Capability[]).map(capability => <OnlineSetting key={capability} capability={capability} state={state} />)}
        </PreferenceSection>
        <PreferenceSection title="文字与隐私">
          <CheckSetting title="识别后自动整理" checked={settings.polishEnabled} onChange={value => patch({ polishEnabled: value })} />
          <p className="fine-print">关闭自动整理，或 AcpmRuntime 文字模型与在线 API 均不可用时，直接写入语音识别结果。</p>
          <label className="inline-setting">
            <span>整理风格</span>
            <select aria-label="整理风格" value={settings.style} onChange={event => patch({ style: event.target.value })}>
              {STYLES.map(style => <option key={style}>{style}</option>)}
            </select>
          </label>
          <p className="fine-print">选「按应用自动」时，即时通讯软件自动使用「即时消息」（保留个人表达习惯与副词，只清停顿与改口），文档软件自动使用「文档段落」，其余应用使用「自然整理」；选择固定风格则全局生效。</p>
          <CheckSetting title="读取输入框光标前后各最多 300 字，辅助识别与纠错" checked={settings.readContext} onChange={value => patch({ readContext: value })} />
          <CheckSetting title="在本机保存新文稿" checked={settings.keepHistory} onChange={value => patch({ keepHistory: value })} />
          <CheckSetting title="录音结束时保存截屏" checked={settings.saveRecordingScreenshot} onChange={value => patch({ saveRecordingScreenshot: value })} />
          <p className="fine-print">需同时开启文稿保存。截屏取自结束录音时鼠标所在的屏幕，随文稿留在本机。</p>
          {settings.keepHistory && settings.saveRecordingScreenshot && (
            <div className="permission-line">
              <Dot ready={!!state.screenRecording}>录屏权限 · {state.screenRecording ? '已授权' : '待授权'}</Dot>
              {!state.screenRecording && <>
                <button className="text-button red" onClick={() => void api('screenRecordingRequest')}>请求录屏权限</button>
                <button className="text-button" onClick={event => {
                  const { x, y, width, height } = event.currentTarget.getBoundingClientRect();
                  void api('screenRecordingGuide', { x, y, width, height });
                }}>打开授权引导</button>
                <p className="fine-print">如果系统未弹出提示，可在授权引导中把言墨拖入系统设置的列表。若系统要求重启言墨，请按提示操作。</p>
              </>}
            </div>
          )}
          <label className="inline-setting">
            <span>文稿保留时间</span>
            <select aria-label="文稿保留时间" value={settings.retention} onChange={event => patch({ retention: Number(event.target.value) })}>
              {[[0, '一直保留'], [1, '24 小时'], [7, '7 天'], [30, '30 天'], [365, '1 年']].map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <p className="fine-print">文稿、压缩录音和截屏按文稿保留时间一同清理。关闭保存不删除已有记录。词库和设置始终仅保存在本机。应用发送字数和文字 API 用量也仅保存在本机，独立于文稿保存及保留时间。</p>
        </PreferenceSection>
        <PreferenceSection title="启动">
          <CheckSetting title="登录时启动言墨" checked={state.launchAtLogin} onChange={value => void api('login', value)} />
          <CheckSetting title="主窗口打开时在程序坞中显示言墨" checked={settings.showDock} onChange={value => patch({ showDock: value })} />
          <p className="fine-print">关闭主窗口后只保留顶部菜单栏，快捷键继续可用；从菜单栏可以重新打开或退出言墨。</p>
          <button className="text-button" onClick={() => patch({ onboarded: false })}>重新查看引导 →</button>
        </PreferenceSection>
        {state.update && (
          <PreferenceSection title="软件更新">
            <div className="inline-setting"><span>当前版本 {state.update.version}</span><button className="button" disabled={state.update.busy} onClick={() => void api('checkUpdates')}>检查更新</button></div>
            {state.update.message && <p className="fine-print" role="status">{state.update.message}</p>}
          </PreferenceSection>
        )}
      </fieldset>
      <p className="version">言墨 {appVersion} · MIT 开源 · 为中文表达留一方清静之地</p>
    </div>
  );
}
