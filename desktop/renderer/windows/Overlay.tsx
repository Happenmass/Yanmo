import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { type OverlayWindowState } from '../../ipc-contract';
import { ACTIONS } from '../../shared';
import { api, BrushCheck, BrushMeter, formatDuration, InkDrop } from '../components/Brand';

function OverlayContent({ state }: { state: OverlayWindowState }) {
  // Keep the last visible state while fading out, and replay the upward entrance on every new input.
  const shown = state.overlayVisible && state.stage !== 'idle' && state.action !== 'selectionTranslation';
  const last = useRef<OverlayWindowState | null>(null);
  const wasShown = useRef(false);
  const entry = useRef(0);
  if (shown && !wasShown.current) entry.current += 1;
  wasShown.current = shown;
  if (shown) last.current = state;
  const view = last.current;
  if (!view) return null;

  const names: Record<string, string> = {
    preparing: '准备中…',
    transcribing: '识别中…',
    reviewing: '中英复核…',
    polishing: '整理中…',
    translating: '翻译中…',
    inserting: '写入中…',
  };
  const phase = view.stage === 'recording' || view.stage === 'success' || view.stage === 'failure' ? view.stage : 'busy';
  const confirmed = (view.liveTranscript || '').trim();
  const provisional = (view.liveProvisional || '').trim();
  const gap = confirmed && provisional && /[A-Za-z0-9]$/.test(confirmed) && /^[A-Za-z0-9]/.test(provisional) ? ' ' : '';
  const fullPreview = confirmed + gap + provisional;
  const maxPreviewChars = 34;
  let confirmedVisible = '';
  let provisionalVisible = '';
  if (fullPreview) {
    if (fullPreview.length > maxPreviewChars) {
      const start = fullPreview.length - maxPreviewChars;
      const tailConfirmed = confirmed.length > start ? confirmed.slice(start) : '';
      const tailGap = confirmed.length >= start ? gap : (confirmed.length + gap.length > start ? gap.slice(start - confirmed.length) : '');
      const provStart = Math.max(0, start - confirmed.length - gap.length);
      confirmedVisible = '…' + tailConfirmed + tailGap;
      provisionalVisible = provisional.slice(provStart);
    } else {
      confirmedVisible = confirmed + gap;
      provisionalVisible = provisional;
    }
  }

  return (
    <div className="overlay-shell">
      <div className="overlay-stack">
        {(confirmedVisible || provisionalVisible) && (phase === 'recording' || phase === 'busy') ? (
          <div className={'overlay-preview' + (shown ? '' : ' leaving')} role="status">
            {confirmedVisible}
            {provisionalVisible ? <span className="overlay-provisional">{provisionalVisible}</span> : null}
          </div>
        ) : null}
        <div key={entry.current} className={'voice-overlay' + (shown ? '' : ' leaving')} title={ACTIONS[view.action] + ' · 完成后写入当前输入位置；Esc 取消'} aria-label="完成后写入当前输入位置">
          <div className="overlay-phase" key={phase}>
            {phase === 'success' ? (
              <span className="overlay-result"><BrushCheck />已写入</span>
            ) : phase === 'failure' ? (
              view.seconds > 0 && view.draft
                ? <button className="overlay-failure" onClick={() => void api('revealDraft')}>未完成 · 查看文稿</button>
                : <span className="overlay-failure" role="alert" title={view.notice} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center' }}>{view.notice || '无法开始录音'}</span>
            ) : (
              <>
                <button className="overlay-cancel" aria-label="取消语音输入" onClick={() => void api('cancel')}><X size={13} /></button>
                {phase === 'recording' ? (
                  <>
                    <BrushMeter level={view.level} />
                    {view.action === 'voiceTranslation' && <span className="translation-mark">译</span>}
                    <time>{formatDuration(view.seconds)}</time>
                    <button className="overlay-finish" aria-label="结束录音并写入" onClick={() => void api('finish')}><BrushCheck /></button>
                  </>
                ) : (
                  <>
                    <span className="overlay-stage" key={view.stage}>{names[view.stage]}</span>
                    <InkDrop />
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function OverlayWindow() {
  const [state, setState] = useState<OverlayWindowState | null>(null);

  useEffect(() => {
    document.body.classList.add('overlay-body');
    let alive = true;
    let latestSeq = -1;
    const applyOverlay = (value: OverlayWindowState | null) => {
      if (!alive || !value || value.seq < latestSeq) return;
      latestSeq = value.seq;
      setState(value);
    };
    const visibility = () => { document.body.dataset.hidden = String(document.hidden); };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    const off = window.yanmo.subscribeOverlay(applyOverlay);
    void window.yanmo.overlayState().then(applyOverlay);
    return () => {
      alive = false;
      off();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  if (!state) return null;
  if (state.learnedTerms?.length) {
    return (
      <div className="overlay-shell">
        <div className="learning-toast" role="status">
          <span className="learning-check"><BrushCheck /></span>
          <span className="learning-words" title={state.learnedTerms.join('、')}>已加入词库：{state.learnedTerms.join('、')}</span>
          <button onClick={() => void api('undoLearnedTerms')}>撤销</button>
        </div>
      </div>
    );
  }
  return <OverlayContent state={state} />;
}
