import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasCorrectionDiff } from '../prompts';
import { PhoneticLexiconEntry, PhoneticMatcher } from '../phonetic';
import { AUTO_STYLE, resolveEffectiveStyle, TERM_GROUPS } from '../shared';
import {
  blobAad,
  computeBlobId,
  computeLexiconRecordKey,
  decodeRecoveryCode,
  deriveSpaceKeys,
  encodeRecoveryCode,
  recordAad,
} from '../sync-crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const readContract = <T>(name: string): T => JSON.parse(readFileSync(join(root, 'contracts', name), 'utf8')) as T;

test('contracts/app-categories.json matches shared TERM_GROUPS and resolveEffectiveStyle', () => {
  const contract = readContract<{
    lexiconGroups: string[];
    styleRoutes: Record<string, Record<string, string>>;
    androidPackageGroups: Record<string, string[]>;
    androidCases: Array<{ packageName: string; expected: string }>;
  }>('app-categories.json');
  assert.deepEqual(Object.keys(TERM_GROUPS), contract.lexiconGroups);
  assert.ok(contract.androidCases.length > 0);
  for (const key of Object.keys(contract.androidPackageGroups)) {
    assert.ok(contract.lexiconGroups.includes(key));
  }
  const autoRoutes = contract.styleRoutes[AUTO_STYLE];
  assert.ok(autoRoutes);
  assert.equal(resolveEffectiveStyle(AUTO_STYLE, 'messaging'), autoRoutes.messaging);
  assert.equal(resolveEffectiveStyle(AUTO_STYLE, 'document'), autoRoutes.document);
  assert.equal(resolveEffectiveStyle(AUTO_STYLE, 'general'), autoRoutes.default);
  assert.equal(resolveEffectiveStyle(AUTO_STYLE, 'ai_tools'), autoRoutes.default);
  assert.equal(resolveEffectiveStyle(AUTO_STYLE, 'code_editor'), autoRoutes.default);
});

test('contracts/correction-diff-cases.json matches hasCorrectionDiff', () => {
  const contract = readContract<{
    cases: Array<{ name: string; original: string; draft: string; substantive: boolean }>;
  }>('correction-diff-cases.json');
  assert.ok(contract.cases.length >= 10);
  for (const item of contract.cases) {
    assert.equal(hasCorrectionDiff(item.original, item.draft), item.substantive, item.name);
  }
});

test('contracts/vad-params.json holds positive valid Balanced-Tier thresholds', () => {
  const vad = readContract<Record<string, number>>('vad-params.json');
  assert.equal(vad.sampleRate, 16000);
  assert.equal(vad.frameDurationMs, 20);
  assert.ok(vad.minSpeechMs > 0 && vad.postPadMs > 0 && vad.maxSegmentMs > vad.longUtteranceMs);
  assert.ok(vad.pauseShortMs > vad.pauseMediumMs && vad.pauseMediumMs > vad.pauseLongMs);
});

test('contracts/audio-preprocess-params.json holds valid 16 kHz mono, 80 Hz HPF, and FIR resampler contract', () => {
  const audio = readContract<Record<string, number>>('audio-preprocess-params.json');
  assert.equal(audio.sampleRate, 16000);
  assert.equal(audio.channels, 1);
  assert.equal(audio.highPassCutoffHz, 80);
  assert.equal(audio.highPassOrder, 2);
  assert.equal(audio.resampleAntiAliasCutoffHz, 7200);
  assert.equal(audio.resampleFirTaps, 31);
});

test('contracts/sync-vectors.json matches sync-crypto derivation and encoding', () => {
  const vec = readContract<{
    rootSeedHex: string;
    recoveryCode: string;
    vaultId: string;
    ownerPublicKeyB64: string;
    dataEncKeyHex: string;
    keyMacKeyHex: string;
    lexiconKeySample: { termA: string; termB: string; recordKey: string };
    lexiconKeyGroupedSample: { term: string; group: string; recordKey: string };
    blobIdSample: { sha256Hex: string; blobId: string; blobAadUtf8: string };
    recordAadSample: string;
  }>('sync-vectors.json');

  const seed = Buffer.from(vec.rootSeedHex, 'hex');
  assert.equal(encodeRecoveryCode(seed), vec.recoveryCode);
  assert.deepEqual(decodeRecoveryCode(vec.recoveryCode), seed);

  const keys = deriveSpaceKeys(seed);
  assert.equal(keys.vaultId, vec.vaultId);
  assert.equal(keys.ownerPublicKeyB64, vec.ownerPublicKeyB64);
  assert.equal(keys.dataEncKey.toString('hex'), vec.dataEncKeyHex);
  assert.equal(keys.keyMacKey.toString('hex'), vec.keyMacKeyHex);

  assert.equal(computeLexiconRecordKey(keys.keyMacKey, vec.lexiconKeySample.termA), vec.lexiconKeySample.recordKey);
  assert.equal(computeLexiconRecordKey(keys.keyMacKey, vec.lexiconKeySample.termB), vec.lexiconKeySample.recordKey);
  assert.equal(
    computeLexiconRecordKey(keys.keyMacKey, vec.lexiconKeyGroupedSample.term, vec.lexiconKeyGroupedSample.group),
    vec.lexiconKeyGroupedSample.recordKey,
  );

  const blobId = computeBlobId(keys.keyMacKey, vec.blobIdSample.sha256Hex);
  assert.equal(blobId, vec.blobIdSample.blobId);
  assert.equal(blobAad(keys.vaultId, blobId).toString('utf8'), vec.blobIdSample.blobAadUtf8);
  assert.equal(recordAad(keys.vaultId, 'lexicon', 'rk-1', '01795584812345-0000-dev1', false).toString('utf8'), vec.recordAadSample);
});

test('contracts/phonetic-recall-cases.json 与 PhoneticMatcher 结果严格一致', () => {
  const contract = readContract<{
    maxCandidates: number;
    cases: Array<{
      name: string;
      category: string;
      transcripts: string[];
      lexicon: PhoneticLexiconEntry[];
      expected: string[];
    }>;
  }>('phonetic-recall-cases.json');
  const matcher = PhoneticMatcher.fromPromptsDir(join(root, 'engine'));
  assert.equal(contract.maxCandidates, 5);
  assert.ok(contract.cases.length >= 20);
  for (const item of contract.cases) {
    assert.deepEqual(
      matcher.recall(item.transcripts, item.lexicon, item.category),
      item.expected,
      item.name,
    );
  }
});
