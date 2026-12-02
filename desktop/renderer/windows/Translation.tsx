import { useEffect, useMemo, useState } from 'react';
import { Cloud, Copy } from 'lucide-react';
import { type TranslationWindowState } from '../../ipc-contract';
import { characterCount as count } from '../../shared';
import { api, BrandMark, InkDrop, LanguageSelect } from '../components/Brand';
import { renderMarkdown } from '../markdown';

export function TranslationWindow() {
  const [state, setState] = useState<TranslationWindowState | null>(null);
  const [sourceMode, setSourceMode] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    let latestSeq = -1;
    const applyTranslation = (value: TranslationWindowState | null) => {
      if (!alive || !value || value.seq < latestSeq) return;
      latestSeq = value.seq;
      setState(value);
    };
    const visibility = () => { document.body.dataset.hidden = String(document.hidden); };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    const off = window.yanmo.subscribeTranslation(applyTranslation);
    void window.yanmo.translationState().then(applyTranslation);
    return () => {
      alive = false;
      off();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  const result = state?.translation.result ?? '';
  const markdown = useMemo(() => renderMarkdown(result), [result]);
  useEffect(() => { setCopied(false); }, [result]);

  if (!state) return <div className="starting"><BrandMark /><p>言墨正在准备<InkDrop /></p></div>;

  const value = state.translation;
  return (
    <div className="translation-window">
      <div className="translation-titlebar" aria-hidden="true" />
      <header className="translation-heading">
        <BrandMark small />
        <div><h2>划词翻译</h2><p>读懂另一种表达</p></div>
        <span className="spacer" />
        <span className="local-label">
          {state.textCapability === 'online' ? <><Cloud size={12} />在线 API 翻译</> : <>AcpmRuntime 本地翻译</>}
        </span>
      </header>
      <div className="translation-controls">
        <LanguageSelect value={value.language} disabled={value.loading} onChange={language => void api('translationRetry', language)} />
        <button className="text-button" disabled={value.loading || !value.source} onClick={() => void api('translationRetry', value.language)}>重新翻译</button>
        <span className="spacer" />
        <div className="segmented">
          <button aria-pressed={!sourceMode} onClick={() => setSourceMode(false)}>排版</button>
          <button aria-pressed={sourceMode} onClick={() => setSourceMode(true)}>源码</button>
        </div>
      </div>
      <details className="translation-source">
        <summary>原文 <span>{count(value.source)} 字</span></summary>
        <pre>{value.source}</pre>
      </details>
      <div className="translation-result">
        {value.loading ? (
          <div className="translation-loading"><InkDrop /><span>正在翻译…</span></div>
        ) : value.error ? (
          <div className="translation-error ink-in" role="alert">{value.error}</div>
        ) : sourceMode ? (
          <pre className="markdown-source ink-in">{value.result}</pre>
        ) : (
          <div
            className="markdown"
            onClick={event => {
              const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-copy-code]');
              if (button) {
                const code = markdown.codes[Number(button.dataset.copyCode)];
                if (code !== undefined) void api('copyText', code).then(() => { button.textContent = '已复制'; setTimeout(() => { button.textContent = '复制代码'; }, 1500); });
              }
            }}
            dangerouslySetInnerHTML={{ __html: markdown.html }}
          />
        )}
      </div>
      <footer className="translation-footer">
        <span>译文仅供本次查看，关闭后清除。</span>
        <button className="button primary" disabled={!value.result || value.loading} onClick={() => void api('copyText', value.result).then(() => setCopied(true))}>
          <Copy size={14} />
          <span className="ink-in" key={String(copied)}>{copied ? '已复制' : '复制译文'}</span>
        </button>
        <button className="button" onClick={() => void api('translationClose')}>关闭</button>
      </footer>
    </div>
  );
}
