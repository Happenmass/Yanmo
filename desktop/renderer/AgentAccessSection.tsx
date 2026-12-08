import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActionMap, MainWindowState } from '../ipc-contract';
import { DEFAULT_MCP_PORT, type SkillTargetId, type SkillTargetState } from '../shared';
import { api, CheckSetting, Dot, PreferenceSection } from './components/Brand';

type McpConfigData = ActionMap['mcpGetConfig']['result'];

const STATUS_TEXT: Record<SkillTargetState['status'], string> = {
  not_installed: '未安装',
  up_to_date: '已同步',
  outdated: '可更新',
  custom_modified: '已自定义',
};

const formatClock = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

function CopyButton({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => { if (timerRef.current !== undefined) window.clearTimeout(timerRef.current); }, []);
  return (
    <button
      type="button"
      className="text-button sync-link"
      onClick={() => void api('copyText', text).then(res => {
        if (!res.ok) return;
        setCopied(true);
        if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1800);
      })}
    >
      {copied ? '已复制' : label}
    </button>
  );
}

export function AgentAccessSection({ state }: { state: MainWindowState }) {
  const mcp = state.settings.mcp;
  const runtime = state.mcp;
  const [config, setConfig] = useState<McpConfigData | null>(null);
  const [skills, setSkills] = useState<SkillTargetState[]>([]);
  const [customApp, setCustomApp] = useState('');
  const [showHttp, setShowHttp] = useState(false);
  const [confirmState, setConfirmState] = useState<{ id: SkillTargetId; op: 'install' | 'uninstall' } | null>(null);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [localError, setLocalError] = useState('');
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const [cfgRes, skillRes] = await Promise.all([api('mcpGetConfig'), api('skillInspect')]);
    if (seq !== refreshSeqRef.current) return;
    if (cfgRes.ok && cfgRes.data) setConfig(cfgRes.data);
    if (skillRes.ok && skillRes.data) setSkills(skillRes.data);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, mcp.enabled, runtime?.url]);

  const saveMcp = async (patch: Partial<typeof mcp>, onSuccess?: () => void) => {
    setBusyOp('settings');
    setLocalError('');
    try {
      const res = await api('settings', { mcp: { ...mcp, ...patch } });
      if (!res.ok) setLocalError(res.error);
      else onSuccess?.();
    } finally {
      setBusyOp(null);
    }
  };

  const updateExcluded = (targets: string[], mode: 'toggle' | 'add') => {
    const lowerTargets = new Set(targets.map(t => t.trim().toLowerCase()).filter(Boolean));
    if (!lowerTargets.size) return;
    const exists = mcp.excludedApps.some(item => lowerTargets.has(item.toLowerCase()));
    if (mode === 'add' && exists) { setCustomApp(''); return; }
    const next = exists
      ? mcp.excludedApps.filter(item => !lowerTargets.has(item.toLowerCase()))
      : [...mcp.excludedApps, targets[0].trim()];
    void saveMcp({ excludedApps: next }, mode === 'add' ? () => setCustomApp('') : undefined);
  };

  const runSkillOp = async (targetId: SkillTargetId, op: 'install' | 'uninstall', force = false) => {
    setBusyOp(`skill:${targetId}`);
    setLocalError('');
    try {
      const res = op === 'install'
        ? await api('skillInstall', { targetId, force })
        : await api('skillUninstall', { targetId, force });
      if (!res.ok) { setLocalError(res.error); return; }
      if (res.data) {
        setSkills(res.data.targets);
        setConfirmState(res.data.needsConfirmation ? { id: targetId, op } : null);
      }
    } finally {
      setBusyOp(null);
    }
  };

  const handleRotateToken = async () => {
    setBusyOp('rotate');
    setLocalError('');
    try {
      const res = await api('mcpRotateToken');
      if (!res.ok) { setLocalError(res.error); return; }
      if (res.data && config) setConfig({ ...config, httpToken: res.data.httpToken, httpUrl: res.data.httpUrl ?? config.httpUrl });
    } finally {
      setBusyOp(null);
    }
  };

  const knownApps = config?.knownApps ?? [];
  const excludedLower = new Set(mcp.excludedApps.map(item => item.toLowerCase()));
  const statusLabel = runtime?.running
    ? `运行中 · 127.0.0.1:${runtime.port}`
    : runtime?.error
      ? '启动失败'
      : mcp.enabled
        ? '正在启动…'
        : '未开启';

  return (
    <PreferenceSection title="Agent 接入（MCP 与 Skill）">
      <div className="sync-status-row">
        <div className="sync-status-meta">
          <Dot ready={Boolean(runtime?.running)}>{statusLabel}</Dot>
          {runtime?.lastCall && <span className="agent-last-call">最近调用 {formatClock(runtime.lastCall.atMs)} · {runtime.lastCall.tool}</span>}
        </div>
      </div>

      {(runtime?.error || localError) && <p className="fine-print red" role="status">{runtime?.error || localError}</p>}

      <CheckSetting title="允许本机 Agent 通过只读 MCP 查询输入历史" checked={mcp.enabled} onChange={value => void saveMcp({ enabled: value })} />
      <fieldset disabled={!mcp.enabled}>
        <CheckSetting
          title="允许 MCP 按需返回录音结束截屏图片（关闭时仅返回文字记录）"
          checked={mcp.allowScreenshots}
          onChange={value => void saveMcp({ allowScreenshots: value })}
        />
      </fieldset>
      <p className="fine-print">仅监听本机环回地址（127.0.0.1）并拒绝浏览器来源头，只提供只读检索与按需看图，不会修改或删除任何文稿与词库。</p>

      <div className="sync-subblock">
        <div className="sync-subhead">
          <h4>排除应用黑名单</h4>
          <span className="sync-subhint">命中应用在文稿搜索、统计与截屏中均不可见</span>
        </div>

        {knownApps.length > 0 && (
          <div className="agent-app-chips">
            {knownApps.slice(0, 12).map(app => {
              const id = app.appKey || app.application;
              const active = excludedLower.has(id.toLowerCase()) || excludedLower.has(app.application.toLowerCase());
              return (
                <button
                  type="button"
                  key={id}
                  className={'agent-chip' + (active ? ' active' : '')}
                  aria-pressed={active}
                  disabled={busyOp === 'settings'}
                  onClick={() => updateExcluded([id, app.application], 'toggle')}
                >
                  {app.application}
                </button>
              );
            })}
          </div>
        )}

        {mcp.excludedApps.length > 0 && (
          <div className="agent-excluded-list">
            {mcp.excludedApps.map(item => (
              <span className="sync-tag" key={item}>
                {item}
                <button
                  type="button"
                  className="agent-tag-remove"
                  aria-label={`移除排除项 ${item}`}
                  disabled={busyOp === 'settings'}
                  onClick={() => updateExcluded([item], 'toggle')}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="agent-add-row">
          <input
            aria-label="添加排除应用名或 Bundle ID"
            placeholder="输入应用名或 Bundle ID（如 com.1password.1password）"
            maxLength={200}
            value={customApp}
            spellCheck={false}
            disabled={busyOp === 'settings'}
            onChange={event => setCustomApp(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') { event.preventDefault(); updateExcluded([customApp], 'add'); }
            }}
          />
          <button type="button" className="button compact" disabled={!customApp.trim() || busyOp === 'settings'} onClick={() => updateExcluded([customApp], 'add')}>
            添加排除
          </button>
        </div>
      </div>

      <div className="sync-subblock">
        <div className="sync-subhead">
          <h4>内置 Skill 装配（yanmo-history）</h4>
          <span className="sync-subhint">复制受控副本并按校验和比对，保护自定义修改</span>
        </div>
        <div className="sync-list">
          {skills.map(target => {
            const confirming = confirmState?.id === target.id ? confirmState.op : null;
            return (
              <div className="sync-row agent-skill-row" key={target.id}>
                <span className="sync-row-name">{target.label}</span>
                <span className={'sync-tag' + (target.status === 'custom_modified' ? ' agent-tag-warn' : '')}>{STATUS_TEXT[target.status]}</span>
                <div className="sync-row-actions">
                  {confirming ? (
                    <>
                      <button type="button" className="text-button red" disabled={busyOp !== null} onClick={() => void runSkillOp(target.id, confirming, true)}>
                        {confirming === 'install' ? '确认覆盖' : '确认卸载'}
                      </button>
                      <button type="button" className="text-button" onClick={() => setConfirmState(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      {(target.status === 'not_installed' || target.status === 'outdated') && (
                        <button type="button" className="text-button sync-link" disabled={busyOp !== null} onClick={() => void runSkillOp(target.id, 'install')}>
                          {target.status === 'not_installed' ? '安装' : '更新'}
                        </button>
                      )}
                      {target.status === 'custom_modified' && (
                        <button type="button" className="text-button sync-link" disabled={busyOp !== null} onClick={() => setConfirmState({ id: target.id, op: 'install' })}>
                          覆盖更新
                        </button>
                      )}
                      {target.status !== 'not_installed' && (
                        <button type="button" className="text-button" disabled={busyOp !== null} onClick={() => void runSkillOp(target.id, 'uninstall')}>
                          卸载
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {config && (
        <div className="sync-subblock">
          <div className="sync-subhead">
            <h4>客户端 MCP 配置</h4>
            <button type="button" className="text-button" onClick={() => setShowHttp(v => !v)}>
              {showHttp ? '收起 HTTP 信息' : '查看本机 HTTP 与 Token'}
            </button>
          </div>
          <div className="sync-inline-box">
            <div className="sync-inline-header">
              <span>Stdio 配置（推荐 · 不含密钥、复用应用内 MCP 开关）</span>
              <CopyButton label="复制 JSON" text={config.stdioConfigJson} />
            </div>
            <pre className="sync-code agent-pre">{config.stdioConfigJson}</pre>
          </div>
          {showHttp && (
            <div className="sync-inline-box">
              <div className="sync-inline-header">
                <span>Streamable HTTP 地址与 Bearer Token</span>
                <div className="sync-inline-ops">
                  {config.httpUrl && <CopyButton label="复制地址" text={config.httpUrl} />}
                  {config.httpToken && <CopyButton label="复制 Token" text={config.httpToken} />}
                  <button type="button" className="text-button red" disabled={busyOp !== null} onClick={() => void handleRotateToken()}>重置 Token</button>
                </div>
              </div>
              <span className="sync-code">URL: {config.httpUrl || `开启 MCP 后可用（默认 http://127.0.0.1:${DEFAULT_MCP_PORT}/mcp）`}</span>
              <span className="sync-code">Bearer: {config.httpToken || '开启 MCP 后自动生成'}</span>
            </div>
          )}
        </div>
      )}
    </PreferenceSection>
  );
}
