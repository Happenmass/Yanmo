import { useEffect, useMemo, useRef } from 'react';
import { type MainWindowState } from '../../ipc-contract';
import { ACTIONS, type Action, busy, characterCount as count, type Library, localDayKey, manuscriptDate } from '../../shared';
import { api, dateLabel, keycap } from '../components/Brand';
import { DailyDetails } from '../DailyDetails';

function Calendar({ days, focusDay, onDay }: { days: Map<string, number>; focusDay?: string; onDay: (day: string) => void }) {
  const focus = useRef<HTMLButtonElement>(null);
  useEffect(() => { focus.current?.focus({ preventScroll: true }); }, []);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const start = new Date(today);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - 19 * 7);
  return (
    <div className="activity-calendar">
      <header><h4>落笔日历</h4><span>近 20 周</span></header>
      <div className="calendar-grid">
        <div className="week-labels">{['一', '', '三', '', '五', '', '日'].map((name, index) => <span key={index}>{name}</span>)}</div>
        {Array.from({ length: 20 }, (_, week) => (
          <div className="calendar-week" key={week}>
            {Array.from({ length: 7 }, (_, day) => {
              const date = new Date(start);
              date.setDate(start.getDate() + week * 7 + day);
              const key = localDayKey(date);
              const amount = days.get(date.toDateString()) || 0;
              const future = date > today;
              const alpha = future ? .025 : amount === 0 ? .06 : amount < 100 ? .2 : amount < 500 ? .4 : .65;
              const style = { backgroundColor: 'rgba(41,43,38,' + alpha + ')', animationDelay: (.1 + week * .03 + day * .012) + 's' };
              const label = date.toLocaleDateString('zh-CN') + ' · 文稿 ' + amount + ' 字';
              return future
                ? <span key={key} className="calendar-day ink-in" title={label} style={style} />
                : <button key={key} ref={key === focusDay ? focus : undefined} className="calendar-day ink-in" data-day={key} title={label} aria-label={label + '，查看当日详情'} style={style} onClick={() => onDay(key)} />;
            })}
          </div>
        ))}
      </div>
      <div className="calendar-legend"><span>淡</span>{[.06, .2, .4, .65].map(alpha => <i key={alpha} style={{ opacity: alpha }} />)}<span>浓</span></div>
    </div>
  );
}

export function Desk({ state, library, day, onDay }: { state: MainWindowState; library: Library; day?: string; onDay: (day?: string) => void }) {
  const items = library.manuscripts;
  const calendarDay = useRef<string>(undefined);
  const { days, stats } = useMemo(() => {
    let characters = 0;
    let seconds = 0;
    let timedCharacters = 0;
    const dayMap = new Map<string, number>();
    for (const item of items) {
      const len = count(item.text);
      characters += len;
      seconds += item.seconds;
      if (item.seconds > 0) timedCharacters += len;
      const key = manuscriptDate(item.date).toDateString();
      dayMap.set(key, (dayMap.get(key) || 0) + len);
    }
    return {
      days: dayMap,
      stats: [
        ['累计落笔', characters.toLocaleString(), '字'],
        ['音频时长', String(Math.floor(seconds < 60 ? seconds : seconds / 60)), seconds < 60 ? '秒' : '分钟'],
        ['平均口述速度', seconds ? String(Math.round(timedCharacters / seconds * 60)) : '—', '字 / 分钟'],
        ['活跃天数', String(dayMap.size), '天'],
      ],
    };
  }, [items]);

  return (
    <div className="desk page-scroll">
      <section className="desk-heading"><h2 className="brush-reveal">言语之间，自有笔墨。</h2><p>让表达回到自然，让文字留有余地。</p></section>
      <div className="desk-columns">
        {day ? <DailyDetails key={day} day={day} onBack={() => onDay()} onDay={onDay} /> : (
          <section className="usage">
            <h3>表达概览</h3>
            <div className="stats">
              {stats.map(([name, value, unit], index) => (
                <div className="stat ink-in" key={name} style={{ animationDelay: (index * .08) + 's' }}>
                  <div><strong className="ink-in" key={value}>{value}</strong><span>{unit}</span></div>
                  <p>{name}</p>
                </div>
              ))}
            </div>
            <hr />
            <Calendar days={days} focusDay={calendarDay.current} onDay={value => { calendarDay.current = value; onDay(value); }} />
            <p className="fine-print">按本机保留的文稿统计，包含导入音频。</p>
          </section>
        )}
        <section className="anywhere">
          <h3>随处落笔</h3>
          <p>在任意输入框按下快捷键，<br />说完后再按一次。</p>
          <div className="key-list">{state.settings.shortcuts.dictation.map(keycap)}</div>
          {(['voiceTranslation', 'selectionTranslation'] as Action[]).map(action => (
            <div className="action-keys" key={action}>
              <span>{ACTIONS[action]}</span>
              <div className="key-list">{state.settings.shortcuts[action].map(keycap)}</div>
            </div>
          ))}
          <p>Esc 取消本次输入</p>
          <button className="text-button" onClick={() => void api('page', 'settings')}>自定义快捷键 →</button>
          <hr />
          <button className="button" disabled={busy(state.stage) || state.checking} onClick={() => void api('import')}>导入一段录音</button>
          <p className="fine-print">已有录音也可转成文稿。</p>
        </section>
      </div>
      {!day && <>
        <hr />
        <section className="recent">
          <header><h3>最近文稿</h3><button className="text-button" onClick={() => void api('page', 'manuscripts')}>查看全部 →</button></header>
          {items.length ? items.slice(0, 3).map(item => (
            <button className="recent-row" key={item.id} disabled={busy(state.stage)} onClick={() => void api('select', item.id)}>
              <span>{item.text}</span>
              <time>{dateLabel(item.date)}</time>
            </button>
          )) : <p className="empty-line">第一段文字，从开口开始。</p>}
        </section>
      </>}
    </div>
  );
}
