import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { termGroup, termKey } from './hotwords';

export const MAX_LEXICON_CANDIDATES = 5;

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PURE_ASCII_RE = /^[A-Za-z0-9 _.-]+$/;
const CJK_CHAR_RE = /^[\u4e00-\u9fff]$/;

export interface PinyinMapData {
  version: number;
  base: number;
  count: number;
  syllables: string[];
  primary: string;
  poly: Record<string, string[]>;
}

export interface PhoneticLexiconEntry {
  term: string;
  aliases?: readonly string[];
  group?: string;
  matchCount?: number;
  lastMatchedAt?: number;
  createdAt?: number;
}

interface CjkRun {
  chars: string[];
  syllables: string[][];
  fuzzy: string[][];
}

interface TranscriptFeatures {
  raw: string;
  compactAll: string;
  cjkRuns: CjkRun[];
  latinWindows: Set<string>;
}

interface CandidateMatch {
  term: string;
  key: string;
  score: number;
  groupPriority: number;
  matchCount: number;
  lastMatchedAt: number;
  createdAt: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAsciiWordChar(ch: string): boolean {
  return /^[A-Za-z0-9_]$/.test(ch);
}

function containsBoundedTerm(transcript: string, term: string, caseInsensitive: boolean): boolean {
  if (!term) return false;
  const start = isAsciiWordChar(term[0]) ? '(?<![A-Za-z0-9_])' : '';
  const end = isAsciiWordChar(term[term.length - 1]) ? '(?![A-Za-z0-9_])' : '';
  const flags = caseInsensitive ? 'iu' : 'u';
  return new RegExp(`${start}${escapeRegExp(term)}${end}`, flags).test(transcript);
}

export function isCjkChar(ch: string): boolean {
  return CJK_CHAR_RE.test(ch);
}

export function fuzzySyllable(syl: string): string {
  let s = syl.toLowerCase();
  if (s.startsWith('zh')) s = 'z' + s.slice(2);
  else if (s.startsWith('ch')) s = 'c' + s.slice(2);
  else if (s.startsWith('sh')) s = 's' + s.slice(2);
  if (s.startsWith('l')) s = 'n' + s.slice(1);
  if (s.endsWith('ang')) s = s.slice(0, -3) + 'an';
  else if (s.endsWith('eng')) s = s.slice(0, -3) + 'en';
  else if (s.endsWith('ing')) s = s.slice(0, -3) + 'in';
  return s;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

function sameLatinLead(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a[0] === b[0]) return true;
  const cks = 'ckq';
  return cks.includes(a[0]) && cks.includes(b[0]);
}

function extractLatinWindows(text: string): Set<string> {
  const windows = new Set<string>();
  const tokens: Array<{ value: string; start: number; end: number }> = [];
  const re = /[A-Za-z0-9]+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const val = match[0].toLowerCase();
    tokens.push({ value: val, start: match.index, end: match.index + match[0].length });
    windows.add(val);
  }
  const sepRe = /^[ \t._-]*$/;
  for (let i = 0; i < tokens.length; i++) {
    if (i + 1 < tokens.length && sepRe.test(text.slice(tokens[i].end, tokens[i + 1].start))) {
      windows.add(tokens[i].value + tokens[i + 1].value);
      if (i + 2 < tokens.length && sepRe.test(text.slice(tokens[i + 1].end, tokens[i + 2].start))) {
        windows.add(tokens[i].value + tokens[i + 1].value + tokens[i + 2].value);
      }
    }
  }
  return windows;
}

function compactMixed(text: string): string {
  return text.toLowerCase().replace(/[\s._-]+/g, '');
}

function hasIntersection(a: string[], b: string[]): boolean {
  for (const x of a) {
    if (b.includes(x)) return true;
  }
  return false;
}

function shareInitialOrFinal(a: string[], b: string[]): boolean {
  for (const sa of a) {
    for (const sb of b) {
      if (!sa || !sb) continue;
      if (sa[0] === sb[0]) return true;
      if (sa.length >= 2 && sb.length >= 2 && sa.slice(-2) === sb.slice(-2)) return true;
    }
  }
  return false;
}

export function loadPinyinMap(promptsDir: string): PinyinMapData {
  const raw = readFileSync(join(promptsDir, 'pinyin-map.json'), 'utf8');
  return JSON.parse(raw) as PinyinMapData;
}

export class PhoneticMatcher {
  private readonly base: number;
  private readonly count: number;
  private readonly syllables: string[];
  private readonly primary: string;
  private readonly poly: Record<string, string[]>;

  constructor(data: PinyinMapData) {
    this.base = data.base;
    this.count = data.count;
    this.syllables = data.syllables;
    this.primary = data.primary;
    this.poly = data.poly ?? {};
  }

  static fromPromptsDir(promptsDir: string): PhoneticMatcher {
    return new PhoneticMatcher(loadPinyinMap(promptsDir));
  }

  private lookupSyllables(ch: string): string[] {
    const polyList = this.poly[ch];
    if (polyList && polyList.length > 0) return polyList;
    const code = ch.charCodeAt(0) - this.base;
    if (code < 0 || code >= this.count) return [];
    const hi = B64_ALPHABET.indexOf(this.primary[code * 2]);
    const lo = B64_ALPHABET.indexOf(this.primary[code * 2 + 1]);
    if (hi < 0 || lo < 0) return [];
    const idx = hi * 64 + lo;
    const syl = idx > 0 && idx < this.syllables.length ? this.syllables[idx] : '';
    return syl ? [syl] : [];
  }

  private extractFeatures(transcript: string): TranscriptFeatures {
    const cjkRuns: CjkRun[] = [];
    let chars: string[] = [];
    let syllables: string[][] = [];
    let fuzzy: string[][] = [];
    const flushRun = () => {
      if (chars.length > 0) {
        cjkRuns.push({ chars, syllables, fuzzy });
        chars = [];
        syllables = [];
        fuzzy = [];
      }
    };
    for (const ch of transcript) {
      if (isCjkChar(ch)) {
        const syls = this.lookupSyllables(ch);
        chars.push(ch);
        syllables.push(syls);
        fuzzy.push([...new Set(syls.map(fuzzySyllable))]);
      } else {
        flushRun();
      }
    }
    flushRun();
    return {
      raw: transcript,
      compactAll: compactMixed(transcript),
      cjkRuns,
      latinWindows: extractLatinWindows(transcript),
    };
  }

  private isExactEverywhere(term: string, nonEmpty: string[]): boolean {
    if (PURE_ASCII_RE.test(term)) {
      return nonEmpty.every(t => containsBoundedTerm(t, term, false));
    }
    return nonEmpty.every(t => t.includes(term));
  }

  private scoreCjkProbe(probe: string, features: TranscriptFeatures[]): number {
    const len = probe.length;
    if (len < 2) return 0;
    const probeChars = [...probe];
    const probeSyls = probeChars.map(c => this.lookupSyllables(c));
    if (probeSyls.some(s => s.length === 0)) return 0;
    const probeFuzzy = probeSyls.map(list => [...new Set(list.map(fuzzySyllable))]);

    let best = 0;
    for (const feat of features) {
      for (const run of feat.cjkRuns) {
        if (run.chars.length < len) continue;
        for (let start = 0; start <= run.chars.length - len; start++) {
          let exactCount = 0;
          let fuzzyCount = 0;
          let missIdx = -1;
          let missCount = 0;
          for (let i = 0; i < len; i++) {
            const winExact = run.syllables[start + i];
            if (winExact.length === 0) {
              missCount += 2;
              break;
            }
            if (hasIntersection(winExact, probeSyls[i])) {
              exactCount++;
              fuzzyCount++;
            } else if (hasIntersection(run.fuzzy[start + i], probeFuzzy[i])) {
              fuzzyCount++;
            } else {
              missCount++;
              missIdx = i;
              if (missCount > 1) break;
            }
          }
          if (missCount === 0 && exactCount === len) {
            return 100;
          }
          if (missCount === 0 && fuzzyCount === len) {
            const nonExact = len - exactCount;
            const limit = len === 2 ? 1 : 2;
            if (nonExact <= limit) {
              best = Math.max(best, len >= 3 && nonExact === 1 ? 85 : 82);
            }
          } else if (len >= 3 && missCount === 1 && missIdx >= 0) {
            if (shareInitialOrFinal(run.syllables[start + missIdx], probeSyls[missIdx])) {
              best = Math.max(best, 72);
            }
          }
        }
      }
    }
    return best;
  }

  private scoreLatinProbe(probe: string, features: TranscriptFeatures[]): number {
    const compact = probe.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (compact.length < 3) return 0;
    let best = 0;
    for (const feat of features) {
      for (const w of feat.latinWindows) {
        if (w === compact) return 98;
        if (w.length < 3 || Math.abs(w.length - compact.length) > 2) continue;
        const d = levenshtein(w, compact);
        if (compact.length >= 4 && compact.length <= 5) {
          if (d === 1 && sameLatinLead(w, compact)) best = Math.max(best, 76);
        } else if (compact.length >= 6 && compact.length <= 9) {
          if (d === 1 || (d === 2 && w[0] === compact[0])) best = Math.max(best, 74);
        } else if (compact.length >= 10) {
          if (d <= 2 && w[0] === compact[0]) best = Math.max(best, 72);
        }
      }
    }
    return best;
  }

  private scoreMixedProbe(probe: string, features: TranscriptFeatures[]): number {
    const compact = compactMixed(probe);
    const cjkOnly = [...probe].filter(isCjkChar).join('');
    const latinOnly = probe.toLowerCase().replace(/[^a-z0-9]/g, '');
    let best = 0;
    for (const feat of features) {
      if (compact.length >= 3 && feat.compactAll.includes(compact)) {
        return 96;
      }
    }
    if (cjkOnly.length >= 2 && latinOnly.length >= 2) {
      const cjkScore = this.scoreCjkProbe(cjkOnly, features);
      if (cjkScore === 100 && features.some(f => f.latinWindows.has(latinOnly))) {
        best = Math.max(best, 88);
      }
    }
    return best;
  }

  private scoreProbe(probe: string, features: TranscriptFeatures[], isAlias: boolean): number {
    const clean = probe.trim();
    if (!clean) return 0;
    if (isAlias) {
      const hit = PURE_ASCII_RE.test(clean)
        ? features.some(f => containsBoundedTerm(f.raw, clean, true))
        : features.some(f => f.raw.includes(clean));
      if (hit) return 105;
    }
    let score = 0;
    const chars = [...clean];
    if (chars.every(isCjkChar)) {
      score = this.scoreCjkProbe(clean, features);
    } else if (PURE_ASCII_RE.test(clean)) {
      score = this.scoreLatinProbe(clean, features);
    } else {
      score = this.scoreMixedProbe(clean, features);
    }
    return score > 0 && isAlias ? score + 5 : score;
  }

  recall(transcripts: readonly string[], lexicon: readonly PhoneticLexiconEntry[], category?: string): string[] {
    const nonEmpty = transcripts.filter(t => t.trim().length > 0);
    if (nonEmpty.length === 0 || lexicon.length === 0) return [];

    const activeGroup = termGroup(category);
    const features = nonEmpty.map(t => this.extractFeatures(t));
    const bestByKey = new Map<string, CandidateMatch>();

    for (const entry of lexicon) {
      const term = (entry.term ?? '').trim();
      const key = termKey(term);
      if (!key) continue;
      if (this.isExactEverywhere(term, nonEmpty)) continue;

      let bestScore = this.scoreProbe(term, features, false);
      for (const alias of entry.aliases ?? []) {
        bestScore = Math.max(bestScore, this.scoreProbe(alias, features, true));
      }
      if (bestScore <= 0) continue;

      const entryGroup = termGroup(entry.group);
      const groupPriority = activeGroup !== 'global' && entryGroup === activeGroup
        ? 2
        : (entryGroup === 'global' ? 1 : 0);
      const matchCount = entry.matchCount ?? 0;
      const lastMatchedAt = entry.lastMatchedAt ?? 0;
      const createdAt = entry.createdAt ?? 0;

      const prev = bestByKey.get(key);
      if (
        !prev
        || bestScore > prev.score
        || (bestScore === prev.score && (
          groupPriority > prev.groupPriority
          || (groupPriority === prev.groupPriority && (
            matchCount > prev.matchCount
            || (matchCount === prev.matchCount && (
              lastMatchedAt > prev.lastMatchedAt
              || (lastMatchedAt === prev.lastMatchedAt && createdAt > prev.createdAt)
            ))
          ))
        ))
      ) {
        bestByKey.set(key, {
          term,
          key,
          score: bestScore,
          groupPriority,
          matchCount,
          lastMatchedAt,
          createdAt,
        });
      }
    }

    return [...bestByKey.values()]
      .sort((a, b) => (
        b.score - a.score
        || b.groupPriority - a.groupPriority
        || b.matchCount - a.matchCount
        || b.lastMatchedAt - a.lastMatchedAt
        || b.createdAt - a.createdAt
        || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      ))
      .slice(0, MAX_LEXICON_CANDIDATES)
      .map(item => item.term);
  }
}
