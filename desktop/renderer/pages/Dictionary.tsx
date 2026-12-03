import { useState } from 'react';
import { Pencil, X } from 'lucide-react';
import { type MainWindowState } from '../../ipc-contract';
import { busy, type Library, sortLexiconNewestFirst, type Term, type TermGroup, TERM_GROUPS } from '../../shared';
import { api } from '../components/Brand';

const DICTIONARY_TABS = ['all', ...Object.keys(TERM_GROUPS) as TermGroup[]] as const;

export function Dictionary({ state, library }: { state: MainWindowState; library: Library }) {
  const [term, setTerm] = useState('');
  const [group, setGroup] = useState<TermGroup>('global');
  const [tab, setTab] = useState<(typeof DICTIONARY_TABS)[number]>('all');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<string>();

  const reset = () => {
    setTerm('');
    setGroup('global');
    setEditing(undefined);
  };

  const edit = (item: Term) => {
    setTerm(item.term);
    setGroup(item.group ?? 'global');
    setEditing(item.id);
  };

  const query = search.trim().toLocaleLowerCase();
  const entries = sortLexiconNewestFirst(
    library.lexicon.filter(item =>
      (tab === 'all' || (item.group ?? 'global') === tab)
      && item.term.toLocaleLowerCase().includes(query),
    ),
  );

  return (
    <section className="dictionary">
      <h2>名字，值得写对。</h2>
      <p className="intro">把常用的人名、产品名和专业词交给言墨，按作用域传入语音识别热词、翻译术语与原话保留。</p>
      <fieldset disabled={busy(state.stage)}>
        <form onSubmit={event => {
          event.preventDefault();
          void api('termSave', { id: editing, term, group })
            .then(result => { if (result.ok) reset(); });
        }}>
          <div className="term-form">
            <input aria-label="词语" placeholder="词语，例如：言墨" value={term} onChange={event => setTerm(event.target.value)} />
            <select aria-label="词条范围" value={group} onChange={event => setGroup(event.target.value as TermGroup)}>
              {Object.entries(TERM_GROUPS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <button className="button primary" disabled={!term.trim()}>{editing ? '保存词条' : '加入词库'}</button>
            {editing && <button type="button" className="text-button" onClick={reset}>取消编辑</button>}
          </div>
        </form>
        <hr />
        <header className="dictionary-header">
          <div className="dictionary-tabs" role="tablist" aria-label="词库类别">
            {DICTIONARY_TABS.map((value, index) => (
              <button
                key={value}
                type="button"
                role="tab"
                id={'dictionary-tab-' + value}
                aria-selected={value === tab}
                aria-controls="dictionary-entries"
                tabIndex={value === tab ? 0 : -1}
                onClick={() => setTab(value)}
                onKeyDown={event => {
                  const length = DICTIONARY_TABS.length;
                  let next: number;
                  switch (event.key) {
                    case 'ArrowLeft': next = (index + length - 1) % length; break;
                    case 'ArrowRight': next = (index + 1) % length; break;
                    case 'Home': next = 0; break;
                    case 'End': next = length - 1; break;
                    default: return;
                  }
                  event.preventDefault();
                  setTab(DICTIONARY_TABS[next]);
                  event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
                }}
              >
                {value === 'all' ? '全部' : TERM_GROUPS[value]}
                {value === tab && <span className="dictionary-tab-count" aria-hidden="true">{entries.length}</span>}
              </button>
            ))}
          </div>
          <input aria-label="搜索词语" placeholder="搜索词语" value={search} onChange={event => setSearch(event.target.value)} />
        </header>
        <div id="dictionary-entries" className="dictionary-panel" role="tabpanel" aria-labelledby={'dictionary-tab-' + tab}>
          {entries.length ? (
            <div className="term-list" key={tab}>
              {entries.map(item => (
                <article className="term-card" key={item.id}>
                  <div>
                    <h3>{item.term}</h3>
                    <p>{TERM_GROUPS[item.group ?? 'global']}</p>
                  </div>
                  <button className="icon-button" aria-label={'编辑' + item.term} onClick={() => edit(item)}><Pencil size={13} /></button>
                  <button className="icon-button" aria-label={'移除' + item.term} onClick={() => void api('termRemove', item.id)}><X size={13} /></button>
                </article>
              ))}
            </div>
          ) : (
            <div className="empty-state">
              <p>{query ? '没有找到匹配的词语。' : tab !== 'all' ? '此类别还没有词条。' : '从一个熟悉的名字开始。'}</p>
            </div>
          )}
        </div>
      </fieldset>
      <p className="dictionary-note">全局词可用于所有应用；分组词会在对应应用场景的识别、翻译与原话保留中优先传入。</p>
    </section>
  );
}
