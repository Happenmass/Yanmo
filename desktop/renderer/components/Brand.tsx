import { useEffect, useRef, type ReactNode } from 'react';
import {
  type ActionName,
  type ActionResponse,
  type Language,
  LANGUAGES,
  type MainWindowState,
  manuscriptDate,
  type Shortcut,
  shortcutID,
  shortcutLabel,
} from '../../shared';

export function api<K extends ActionName>(
  action: K,
  args?: unknown,
): Promise<ActionResponse<unknown>>;
export function api(action: string, args?: unknown): Promise<ActionResponse<unknown>>;
export function api(action: string, args?: unknown) {
  return window.yanmo.invoke(action, args) as Promise<ActionResponse<unknown>>;
}

const logoURL = new URL('../../../docs/design/logo-v2.png', import.meta.url).href;

export const keycap = (key: Shortcut) => <kbd key={shortcutID(key)}>{shortcutLabel(key)}</kbd>;

export const formatDuration = (value: number) =>
  String(Math.floor(value / 60)).padStart(2, '0') + ':' + String(Math.floor(value % 60)).padStart(2, '0');

const numerals = '〇一二三四五六七八九';
const chineseDay = (day: number) =>
  day <= 10
    ? '初' + (day === 10 ? '十' : numerals[day])
    : day < 20
      ? '十' + numerals[day - 10]
      : day === 20
        ? '二十'
        : day < 30
          ? '廿' + numerals[day - 20]
          : day === 30
            ? '三十'
            : '卅一';

export const dateLabel = (value: number) => {
  const date = manuscriptDate(value);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - new Date(date).setHours(0, 0, 0, 0)) / 864e5);
  const clock = String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  const month = date.getMonth() + 1;
  return (days === 0 ? '今天 ' : days === 1 ? '昨天 ' : (month <= 10 ? (month === 10 ? '十' : numerals[month]) : '十' + numerals[month - 10]) + '月' + chineseDay(date.getDate()) + ' · ') + clock;
};

export const capabilityLabel = { acpm: 'AcpmRuntime', online: '在线 API', unavailable: '待配置' } as const;

export function asrModelChoices(state: MainWindowState) {
  const discovered = state.acpm.models.filter(item => item.capability === 'asr');
  const items = discovered.length
    ? discovered
    : [
        { id: 'qwen3-asr-1.7b', capability: 'asr', displayName: 'Qwen3-ASR 1.7B', installed: false, state: 'STOPPED' },
        { id: 'qwen3-asr-0.6b', capability: 'asr', displayName: 'Qwen3-ASR 0.6B', installed: false, state: 'STOPPED' },
      ];
  if (!items.some(item => item.id === state.settings.acpm.asrModel)) {
    return [{ id: state.settings.acpm.asrModel, capability: 'asr', displayName: state.settings.acpm.asrModel, installed: false, state: 'STOPPED' }, ...items];
  }
  return items;
}

export function textModelChoices(state: MainWindowState) {
  const discovered = state.acpm.models.filter(item => item.capability === 'llm');
  const items = discovered.length
    ? discovered
    : [{ id: 'yanmo-correct-4b-cot', capability: 'llm', displayName: 'Yanmo Correct 4B CoT', installed: false, state: 'STOPPED' }];
  if (!items.some(item => item.id === state.settings.acpm.textModel)) {
    return [{ id: state.settings.acpm.textModel, capability: 'llm', displayName: state.settings.acpm.textModel, installed: false, state: 'STOPPED' }, ...items];
  }
  return items;
}

export function Dot({ ready, children }: { ready: boolean; children: ReactNode }) {
  return <span className="model-dot"><i className={ready ? 'ready' : ''} />{children}</span>;
}

export function BrandMark({ small = false }: { small?: boolean }) {
  return <img className={'brand-mark' + (small ? ' small' : '')} src={logoURL} alt="" aria-hidden="true" draggable={false} />;
}

export function Mountains() {
  const ridges = [[.58, .42, .05, 1.3], [.72, .34, .075, 4.1], [.86, .24, .1, 7.7]];
  return (
    <svg className="mountains" viewBox="0 0 1000 260" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <filter id="ink-mountain-blur"><feGaussianBlur stdDeviation="2.5" /></filter>
        {ridges.map(([base, height, opacity], index) => (
          <linearGradient key={index} id={'mountain-' + index} x1="0" x2="0" y1={String(260 * (base - height))} y2={String(260 * Math.min(1, base + .12))} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#292b26" stopOpacity={opacity} />
            <stop offset="1" stopColor="#292b26" stopOpacity="0" />
          </linearGradient>
        ))}
      </defs>
      {ridges.map(([base, height, _opacity, seed], index) => {
        let path = 'M0,260';
        for (let x = 0; x <= 1000; x += 4) {
          const u = x / 1000;
          const swell = (1 - Math.abs(Math.sin(u * 4.3 + seed))) * .55 + (1 - Math.abs(Math.sin(u * 9.7 + seed * 2.3))) * .28 + Math.sin(u * 29 + seed) * .05 - .35;
          const rise = Math.max(0, Math.min(1, (u - .15) / .55));
          const peak = rise * rise * (3 - 2 * rise);
          const top = 260 * (base - height * (.55 + swell));
          path += ' L' + x + ',' + (260 + (top - 260) * peak);
        }
        return <path key={index} d={path + ' L1000,260Z'} fill={'url(#mountain-' + index + ')'} filter="url(#ink-mountain-blur)" />;
      })}
    </svg>
  );
}

export function PaperFibers() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const draw = () => {
      const parent = canvas.parentElement!;
      const width = parent.clientWidth;
      const height = parent.clientHeight;
      const dpr = devicePixelRatio;
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      const context = canvas.getContext('2d')!;
      context.scale(dpr, dpr);
      context.fillStyle = 'rgba(41,43,38,.035)';
      for (let i = 0; i < 900; i++) {
        context.fillRect(((i * 73 + 19) % 997) / 997 * width, ((i * 131 + 47) % 991) / 991 * height, .8, .8);
      }
    };
    const observer = new ResizeObserver(draw);
    observer.observe(canvas.parentElement!);
    draw();
    return () => observer.disconnect();
  }, []);
  return <canvas className="paper-fibers" ref={ref} aria-hidden="true" />;
}

/** A check written as one brush stroke, drawn centred on a 26px circle. */
export function BrushCheck() {
  return <svg className="brush-check" viewBox="0 0 26 26" aria-hidden="true"><path pathLength={1} d="M8.2 13.6Q10.1 14.7 11.6 16.8Q13.7 11.8 17.8 9.2" /></svg>;
}

/** Dry-brush ink: a wash body under overlapping bristle strands. */
export function BrushMeter({ level }: { level: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const target = useRef(level);
  target.current = level;
  useEffect(() => {
    const element = canvas.current!;
    const context = element.getContext('2d')!;
    const count = 30;
    const bristles = 17;
    const tick = 50;
    const ink = '246,243,236';
    const hairs = Array.from({ length: bristles }, (_, k) => ({
      side: k / (bristles - 1) * 2 - 1 + (Math.random() - .5) * .12,
      width: .25 + Math.random() * .55,
      alpha: .3 + Math.random() * .5,
    }));
    const grain = () => Array.from({ length: bristles + 1 }, Math.random);
    const values: number[] = Array(count).fill(0);
    const grains = Array.from({ length: count }, grain);
    let smooth = 0;
    let last = performance.now();
    let shifted = last;
    let frame = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      smooth += (target.current - smooth) * (1 - Math.exp(-(now - last) / 60));
      last = now;
      if (now - shifted > tick * count) shifted = now;
      while (now - shifted >= tick) {
        values.shift();
        values.push(smooth);
        grains.shift();
        grains.push(grain());
        shifted += tick;
      }
      const ratio = devicePixelRatio;
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (element.width !== Math.round(width * ratio) || element.height !== Math.round(height * ratio)) {
        element.width = Math.round(width * ratio);
        element.height = Math.round(height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const step = width / (count - 3);
      const offset = (now - shifted) / tick * step;
      const mid = height / 2;
      const points = values.map((value, index) => {
        const x = index * step - offset;
        const u = Math.min(1, Math.max(0, x / width));
        const pressure = Math.min(1, value * 1.15);
        const tail = Math.min(1, u / .35);
        const head = u > .88 ? Math.sqrt(Math.max(0, 1 - ((u - .88) / .12) ** 2)) : 1;
        const shape = (.25 + .75 * tail * tail * (3 - 2 * tail)) * Math.max(.12, head);
        return { x, u, pressure, half: (.6 + pressure * mid * .8) * shape, wobble: (grains[index][bristles] - .5) * (.3 + pressure * 1.6) };
      });
      const wash = context.createLinearGradient(0, 0, width, 0);
      wash.addColorStop(0, `rgba(${ink},.03)`);
      wash.addColorStop(.75, `rgba(${ink},.16)`);
      wash.addColorStop(1, `rgba(${ink},.22)`);
      context.fillStyle = wash;
      context.filter = 'blur(.7px)';
      for (const shift of [-.4, .5]) {
        context.beginPath();
        points.forEach((point, index) => {
          const y = mid + point.wobble + shift - point.half * .85;
          if (index) context.quadraticCurveTo(points[index - 1].x, mid + points[index - 1].wobble + shift - points[index - 1].half * .85, (point.x + points[index - 1].x) / 2, y);
          else context.moveTo(point.x, y);
        });
        for (let index = count - 1; index >= 0; index--) {
          const point = points[index];
          context.lineTo(point.x, mid + point.wobble + shift + point.half * .85);
        }
        context.fill();
      }
      context.filter = 'none';
      context.strokeStyle = `rgb(${ink})`;
      context.lineCap = 'round';
      hairs.forEach((hair, k) => {
        context.lineWidth = hair.width;
        const y = (index: number) => mid + points[index].wobble + hair.side * points[index].half;
        const inked = (index: number) => (grains[index][k] + grains[Math.max(0, index - 1)][k] + grains[Math.min(count - 1, index + 1)][k]) / 3
          > .22 + .45 * (1 - points[index].pressure) * Math.abs(hair.side) ** 1.5 + .28 * (1 - points[index].u);
        for (let index = 0; index < count;) {
          if (!inked(index)) { index++; continue; }
          let end = index;
          while (end + 1 < count && inked(end + 1)) end++;
          if (end > index) {
            context.globalAlpha = hair.alpha * Math.min(1, points[end].u * 1.3);
            context.beginPath();
            context.moveTo(points[index].x, y(index));
            for (let next = index + 1; next <= end; next++) {
              context.quadraticCurveTo(points[next - 1].x, y(next - 1), (points[next - 1].x + points[next].x) / 2, (y(next - 1) + y(next)) / 2);
            }
            context.lineTo(points[end].x, y(end));
            context.stroke();
          }
          index = end + 1;
        }
      });
      context.globalAlpha = 1;
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);
  return <canvas className="meter" ref={canvas} role="img" aria-label="麦克风音量" />;
}

export function InkDrop() {
  return <span className="ink-drop" aria-label="正在处理"><i /><i /><i /></span>;
}

export function CheckSetting({ title, checked, onChange }: { title: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label className="check-setting"><input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} /><span>{title}</span></label>;
}

export function PreferenceSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="preference-section"><h3>{title}</h3>{children}</section>;
}

export function LanguageSelect({ value, onChange, disabled = false }: { value: Language; onChange: (language: Language) => void; disabled?: boolean }) {
  return (
    <label className="language-label">
      <span>译为</span>
      <select aria-label="目标语言" value={value} disabled={disabled} onChange={event => onChange(event.target.value as Language)}>
        {Object.entries(LANGUAGES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
  );
}
