#!/usr/bin/env bash
# Verify the Android text API contract on a host JVM against the Desktop TypeScript reference,
# without an emulator or API key.
set -euo pipefail
cd "$(dirname "$0")/.."
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Library/Android/sdk}}"
platform="$sdk/platforms/android-36/android.jar"
java_bin="${JAVA_HOME:+$JAVA_HOME/bin/}"
test -f "$platform"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

version=0.0.20131108.vaadin1
jar_path="com/vaadin/external/google/android-json/$version/android-json-$version.jar"
json_jar="$HOME/.m2/repository/$jar_path"
if [[ ! -f "$json_jar" ]]; then
    json_jar="$work/android-json.jar"
    curl -fsSL --retry 2 "https://repo.maven.apache.org/maven2/$jar_path" -o "$json_jar"
fi
printf '%s  %s\n' dfb7bae2f404cfe0b72b4d23944698cb716b7665171812a0a4d0f5926c0fac79 "$json_jar" | shasum -a 256 -c >/dev/null

original='我想约周四下午三点，please book Room 2A。'
application='contract.editor'
"${java_bin}javac" --release 17 -encoding UTF-8 -classpath "$json_jar:$platform" -d "$work" \
    android/src/main/java/dev/yanmo/ime/{Lexicon,PhoneticMatcher,Polish,EditorContext,CorrectionWindow}.java android/tools/PolishContract.java
"${java_bin}java" -classpath "$work:$json_jar:$platform" dev.yanmo.ime.PolishContract "$work" "$original" "$application"

node --import tsx --input-type=module - "$work" "$original" "$application" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyOnlineProviderBodyOptions } from './desktop/online-providers.ts';
import { buildPolishPayload, loadPromptTemplates } from './desktop/prompts.ts';

const [work, original, application] = process.argv.slice(2);
const templates = loadPromptTemplates(join(process.cwd(), 'engine'));

for (const [label, baseURL] of [
  ['generic', 'https://text.example.test/v1'],
  ['deepseek', 'https://api.deepseek.com/v1'],
]) {
  const payload = buildPolishPayload({
    text: original,
    application,
    category: label === 'generic' ? 'ai_tools' : 'general',
    ...(label === 'generic' ? { before: '前'.repeat(310), after: '后'.repeat(310) } : {}),
  });
  const expected = {
    model: 'contract-fixture',
    messages: [
      { role: 'system', content: templates.polish },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    temperature: 0,
    max_tokens: 4096,
  };
  applyOnlineProviderBodyOptions(baseURL, 'contract-fixture', expected);

  const actual = JSON.parse(readFileSync(join(work, `${label}.json`), 'utf8'));
  const expectedMsgs = expected.messages;
  assert.deepEqual(actual.messages[0], expectedMsgs[0], `${label} system prompt changed`);

  const actualContent = JSON.parse(actual.messages[1].content);
  const expectedContent = JSON.parse(expectedMsgs[1].content);
  assert.deepEqual(Object.keys(actualContent), Object.keys(payload), `${label} payload key order changed`);
  actual.messages[1].content = actualContent;
  expectedMsgs[1].content = expectedContent;
  assert.deepEqual(actual, expected, `${label} request differs from desktop TS reference`);
}
{
  const payload = buildPolishPayload({
    text: '我觉得我们研墨这个效果还需要优化。',
    application,
    category: 'ai_tools',
    lexicon_candidates: ['言墨'],
  });
  const expected = {
    model: 'contract-fixture',
    messages: [
      { role: 'system', content: templates.polish },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    temperature: 0,
    max_tokens: 4096,
  };
  const actual = JSON.parse(readFileSync(join(work, 'recalled.json'), 'utf8'));
  const actualContent = JSON.parse(actual.messages[1].content);
  const expectedContent = JSON.parse(expected.messages[1].content);
  assert.deepEqual(Object.keys(actualContent), Object.keys(payload), 'recalled payload key order changed');
  assert.deepEqual(
    Object.keys(actualContent.AUDIO_CONTEXT),
    Object.keys(expectedContent.AUDIO_CONTEXT),
    'recalled AUDIO_CONTEXT key order changed',
  );
  actual.messages[1].content = actualContent;
  expected.messages[1].content = expectedContent;
  assert.deepEqual(actual, expected, 'recalled request differs from desktop TS reference');
}
console.log('PASS: disabled API, desktop TS request parity (incl. lexicon_candidates), exact Chinese/mixed-language output, failure without fallback');
NODE
