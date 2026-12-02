import { useEffect, useState } from 'react';
import { Cloud, X } from 'lucide-react';
import { type MainWindowState } from '../ipc-contract';
import { type Library, type Page } from '../shared';
import { api, BrandMark, capabilityLabel, Dot, InkDrop, keycap, Mountains, PaperFibers } from './components/Brand';
import { ModelSetup, modelsReady, Onboarding } from './pages/Onboarding';
import { Desk } from './pages/Desk';
import { Manuscripts } from './pages/Manuscripts';
import { Dictionary } from './pages/Dictionary';
import { Preferences } from './pages/Preferences';
import { OverlayWindow } from './windows/Overlay';
import { TranslationWindow } from './windows/Translation';

const pageNames: Record<Page, [string, string]> = {
  desk: ['书案', '使用概览'],
  manuscripts: ['文稿', '每一次表达，都有迹可循'],
  dictionary: ['词库', '让熟悉的名字，准确落笔'],
  settings: ['设置', 'AcpmRuntime 与输入偏好'],
};

function MainWindow() {
  const [state, setState] = useState<MainWindowState | null>(null);
  const [library, setLibrary] = useState<Library>({ manuscripts: [], lexicon: [] });
  const [day, setDay] = useState<string>();

  useEffect(() => { if (state?.page !== 'desk') setDay(undefined); }, [state?.page]);

  useEffect(() => {
    let alive = true;
    let latestSeq = -1;
    let latestLibVersion = -1;
    const applyMain = (value: MainWindowState | null) => {
      if (!alive || !value || value.seq < latestSeq) return;
      latestSeq = value.seq;
      setState(value);
    };
    const applyLibrary = (snapshot: { version: number; library: Library } | null) => {
      if (!alive || !snapshot || snapshot.version < latestLibVersion) return;
      latestLibVersion = snapshot.version;
      setLibrary(snapshot.library);
    };
    const offMain = window.yanmo.subscribeMain(applyMain);
    const offLibrary = window.yanmo.subscribeLibrary(applyLibrary);
    void Promise.all([window.yanmo.mainState(), window.yanmo.library()]).then(([nextState, nextLibrary]) => {
      applyMain(nextState);
      applyLibrary(nextLibrary);
    });
    const visibility = () => { document.body.dataset.hidden = String(document.hidden); };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    // A press leaves a drop of ink that spreads into the paper where the pointer touched.
    const blot = (event: PointerEvent) => {
      const target = (event.target as HTMLElement).closest('button:not(:disabled), summary');
      if (!target || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const drop = document.createElement('i');
      drop.className = 'ink-blot';
      drop.style.cssText = `left:${event.clientX}px;top:${event.clientY}px;color:${getComputedStyle(target).color};rotate:${Math.random() * 360}deg`;
      drop.addEventListener('animationend', () => drop.remove());
      document.body.append(drop);
    };
    document.addEventListener('pointerdown', blot);
    return () => {
      alive = false;
      offMain();
      offLibrary();
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('pointerdown', blot);
    };
  }, []);

  if (!state) return <div className="starting"><BrandMark /><p>言墨正在准备<InkDrop /></p></div>;

  const guiding = !state.settings.onboarded;
  return (
    <div className={'app-shell' + (guiding ? ' guiding' : '')}>
      <aside className="sidebar" inert={guiding}>
        <PaperFibers />
        <div className="brand"><BrandMark /><div><h1>言墨</h1><span>YANMO</span><p className="brand-caption">语音输入</p></div></div>
        <nav aria-label="主导航">
          <i className="nav-ink" style={{ transform: `translateY(${Object.keys(pageNames).indexOf(state.page) * 57}px)` }} />
          {(Object.keys(pageNames) as Page[]).map(page => (
            <button
              key={page}
              aria-current={state.page === page ? 'page' : undefined}
              className={state.page === page ? 'selected' : ''}
              onClick={() => { setDay(undefined); void api('page', page); }}
            >
              <span>{pageNames[page][0]}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <Dot ready={state.runtime.capabilities.asr !== 'unavailable'}>语音识别 · {capabilityLabel[state.runtime.capabilities.asr]}</Dot>
        </div>
      </aside>
      {guiding ? (
        <main>{modelsReady(state) ? <Onboarding state={state} /> : <ModelSetup state={state} />}<Mountains /><PaperFibers /></main>
      ) : (
        <main>
          <header className="topbar">
            <span className="page-name">{pageNames[state.page][0]}</span>
            <span className="slash">·</span>
            <span>{state.page === 'desk' && day ? '当日详情' : pageNames[state.page][1]}</span>
            {state.settings.online.asr.enabled || state.settings.online.text.enabled
              ? <div className="privacy online"><Cloud size={12} />{state.settings.online.asr.enabled ? '已开启在线语音识别' : '文字处理使用在线 API'}</div>
              : state.acpm.connected
                ? <div className="privacy">{state.settings.acpm.mode === 'remote' ? 'AcpmRuntime · 局域网' : 'AcpmRuntime · 本机'}</div>
                : <div className="privacy">AcpmRuntime 未连接</div>}
          </header>
          <div className="page-content" key={state.page}>
            {state.page === 'desk'
              ? <Desk state={state} library={library} day={day} onDay={setDay} />
              : state.page === 'manuscripts'
                ? <Manuscripts state={state} library={library} />
                : state.page === 'dictionary'
                  ? <Dictionary state={state} library={library} />
                  : <Preferences state={state} />}
          </div>
          {state.notice && (
            <div className="notice" role="status">
              <span>{state.notice}</span>
              <button className="icon-button" aria-label="关闭提示" onClick={() => void api('clearNotice')}><X size={13} /></button>
            </div>
          )}
          <footer className="footer">
            <Dot ready={state.runtime.capabilities.asr !== 'unavailable'}>语音识别 · {capabilityLabel[state.runtime.capabilities.asr]}</Dot>
            <span className="footer-divider" />
            <Dot ready={state.runtime.capabilities.text !== 'unavailable'}>文字整理 · {capabilityLabel[state.runtime.capabilities.text]}</Dot>
            <button className="footer-key" onClick={() => void api('page', 'settings')}>{state.settings.shortcuts.dictation[0] && keycap(state.settings.shortcuts.dictation[0])}<span>语音输入</span></button>
          </footer>
          <Mountains />
          <PaperFibers />
        </main>
      )}
    </div>
  );
}

export default function App() {
  const view = new URLSearchParams(location.search).get('view');
  if (view === 'overlay') return <OverlayWindow />;
  if (view === 'translation') return <TranslationWindow />;
  return <MainWindow />;
}
