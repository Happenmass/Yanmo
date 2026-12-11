import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fuzzySyllable, MAX_LEXICON_CANDIDATES, PhoneticLexiconEntry, PhoneticMatcher } from '../phonetic';

const promptsDir = join(dirname(fileURLToPath(import.meta.url)), '../../engine');

test('fuzzySyllable 覆盖常见平翘舌、l/n 与前后鼻音混淆类', () => {
  assert.equal(fuzzySyllable('zh'), 'z');
  assert.equal(fuzzySyllable('zhang'), 'zan');
  assert.equal(fuzzySyllable('cheng'), 'cen');
  assert.equal(fuzzySyllable('lin'), 'nin');
  assert.equal(fuzzySyllable('ping'), 'pin');
  assert.equal(fuzzySyllable('shi'), 'si');
});

test('PhoneticMatcher 稀疏召回支持同音多音别名、英文切分拼写与双路互补，且常规句子零触发', () => {
  const matcher = PhoneticMatcher.fromPromptsDir(promptsDir);
  const lexicon: PhoneticLexiconEntry[] = [
    { term: '言墨', group: 'ai_tools', matchCount: 20, lastMatchedAt: 200, createdAt: 100 },
    { term: 'CutFlow', group: 'ai_tools', matchCount: 15, lastMatchedAt: 150, createdAt: 100 },
    { term: 'Claude Code', aliases: ['克劳德'], group: 'ai_tools', matchCount: 12 },
    { term: '校圆', group: 'document', matchCount: 4 },
    { term: 'Omux', group: 'ai_tools', matchCount: 3 },
  ];

  // 1. User regression: 研墨 / 研磨 -> 言墨
  assert.deepEqual(
    matcher.recall(['我觉得我们研墨这个效果还需要再继续优化一下。', '我觉得我们研磨这个效果还需要再继续优化一下。'], lexicon, 'ai_tools'),
    ['言墨'],
  );

  // 2. Spaced / typo Latin recall
  assert.deepEqual(matcher.recall(['在 Cut Flow 里打开 Omax 日志。'], lexicon, 'ai_tools'), ['CutFlow', 'Omux']);

  // 3. Alias hit
  assert.deepEqual(matcher.recall(['让克劳德看一下这段逻辑。'], lexicon, 'ai_tools'), ['Claude Code']);

  // 4. Polyphone + already exact skip
  assert.deepEqual(matcher.recall(['筒体先教员。'], lexicon, 'document'), ['校圆']);
  assert.deepEqual(matcher.recall(['我觉得我们言墨效果不错。'], lexicon, 'ai_tools'), []);

  // 5. Normal unrelated utterances -> empty
  assert.deepEqual(matcher.recall(['今天天气不错，下午去买咖啡。'], lexicon, 'general'), []);
  assert.equal(MAX_LEXICON_CANDIDATES, 5);
});
