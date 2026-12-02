import { useCallback, useEffect, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { type MainWindowState } from '../../ipc-contract';
import { busy, characterCount as count, type Library } from '../../shared';
import { api, dateLabel } from '../components/Brand';
import { ManuscriptAttachments } from '../ManuscriptAttachments';

const DRAFT_DEBOUNCE_MS = 300;

export function Manuscripts({ state, library }: { state: MainWindowState; library: Library }) {
  const [search, setSearch] = useState('');
  const [localDraft, setLocalDraft] = useState(state.draft);
  const timerRef = useRef<number | undefined>(undefined);
  const pendingRef = useRef<{ id: string | null; text: string } | null>(null);
  const lastTargetRef = useRef<{ id: string | null; draft: string }>({ id: state.selectedID, draft: state.draft });

  const clearTimer = () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  };

  const flushDraft = useCallback(async () => {
    clearTimer();
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    await api('draft', pending);
  }, []);

  useEffect(() => {
    const prev = lastTargetRef.current;
    if (prev.id !== state.selectedID) {
      if (pendingRef.current) {
        clearTimer();
        const stale = pendingRef.current;
        pendingRef.current = null;
        void api('draft', stale);
      }
      lastTargetRef.current = { id: state.selectedID, draft: state.draft };
      setLocalDraft(state.draft);
    } else if (prev.draft !== state.draft) {
      lastTargetRef.current = { id: state.selectedID, draft: state.draft };
      if (!pendingRef.current) setLocalDraft(state.draft);
    }
  }, [state.selectedID, state.draft]);

  useEffect(() => {
    const onBeforeUnload = () => { void flushDraft(); };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      void flushDraft();
    };
  }, [flushDraft]);

  const handleDraftChange = (text: string) => {
    setLocalDraft(text);
    pendingRef.current = { id: state.selectedID, text };
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      void flushDraft();
    }, DRAFT_DEBOUNCE_MS);
  };

  const disabled = busy(state.stage);
  const items = library.manuscripts.filter(item => item.text.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const selected = library.manuscripts.find(item => item.id === state.selectedID);
  const note = selected?.deliveryNote;
  const hasEditor = Boolean(selected || localDraft || state.draft);

  return (
    <section className="manuscripts">
      <div className="section-heading">
        <h2>每一笔，都在这里。</h2>
        <button className="button primary" disabled={disabled} onClick={() => void flushDraft().then(() => api('import'))}>导入音频</button>
      </div>
      <div className="manuscript-columns">
        <aside className="manuscript-list">
          <input aria-label="搜索文稿" placeholder="搜索文稿" value={search} onChange={event => setSearch(event.target.value)} />
          <div className="list-scroll">
            {items.map(item => (
              <div className={'manuscript-item ' + (item.id === state.selectedID ? 'selected' : '')} key={item.id}>
                <button
                  className="manuscript-select"
                  disabled={disabled}
                  onClick={() => void flushDraft().then(() => api('select', item.id))}
                >
                  <span>{item.text}</span>
                  <footer><time>{dateLabel(item.date)}</time><span>{count(item.text)} 字</span></footer>
                </button>
                <button
                  className="item-delete icon-button"
                  aria-label="删除文稿"
                  disabled={disabled}
                  onClick={() => void flushDraft().then(() => api('deleteManuscript', item.id))}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            {!items.length && <p className="list-empty">{search ? '没有找到匹配的文稿' : '暂无保存的文稿'}</p>}
          </div>
        </aside>
        <div className="manuscript-editor">
          <header><h3>{state.selectedID ? '文稿正文' : '当前文稿'}</h3><span>{count(localDraft)} 字</span></header>
          {note && <p className={'delivery-note ' + (note.startsWith('未') ? 'red' : '')}>{note}</p>}
          {selected?.audioWarning && <p className="delivery-note red">{selected.audioWarning}</p>}
          {hasEditor ? (
            <textarea
              className="ink-in"
              key={state.selectedID}
              aria-label="文稿正文"
              value={localDraft}
              disabled={disabled}
              onBlur={() => void flushDraft()}
              onChange={event => handleDraftChange(event.target.value)}
            />
          ) : (
            <div className="empty-state"><p>把刚才的想法，写下来。</p></div>
          )}
          {selected && <ManuscriptAttachments key={'attachments:' + selected.id} id={selected.id} />}
          {hasEditor && <>
            <details className="original"><summary>识别原文</summary><p>{state.original}</p></details>
            <div className="editor-actions">
              <button className="button primary" onClick={() => void flushDraft().then(() => api('copyDraft'))}>复制正文</button>
              <button className="button" disabled={disabled} onClick={() => void flushDraft().then(() => api('polish'))}>{state.stage === 'polishing' ? '正在整理…' : '整理正文'}</button>
              <button className="text-button export" disabled={disabled} aria-label="导出为文本" onClick={() => void flushDraft().then(() => api('export'))}>导出</button>
            </div>
          </>}
        </div>
      </div>
    </section>
  );
}
