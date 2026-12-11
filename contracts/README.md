# Yanmo Cross-Platform Contracts (`contracts/`)

This directory holds machine-readable protocol contracts shared between:
- **Mac Desktop / Electron + Swift Native Bridge** (`desktop/`, `Sources/`)
- **Android IME** (`android/`, verified on host JVM via `android/check-contracts.sh`)

Every contract file is exercised directly by automated tests across runtimes (`desktop/tests/contracts.test.ts`, `Tests/YanmoCoreTests/Checks.swift`, and `android/tools/AndroidContractsCheck.java`) so platform implementations stay aligned without duplicating brittle constants across languages.

## Files

- `app-categories.json`: Canonical application categories (`ai_tools`, `code_editor`, `messaging`, `email`, `document`, `general`), macOS bundle IDs, Android package groups (`androidPackageGroups`), terminal detection rules, auto-polish style routing, and classification test cases (`cases` and `androidCases`).
- `vad-params.json`: Balanced-tier `AdaptiveVad` thresholds and timing parameters (`16 kHz`, `20 ms` frames, pause breakpoints, and `24 s` max segment cap).
- `audio-preprocess-params.json`: Shared audio frontend preprocessing parameters (`16 kHz` mono target, `80 Hz` 2nd-order Butterworth high-pass filter, and `7200 Hz` / `31-tap` Blackman FIR anti-aliasing resampler).
- `correction-diff-cases.json`: Golden test cases for Mac AX (`CorrectionDiff.swift` + `desktop/prompts.ts`) invisible artifact normalization, trailing punctuation stripping, and safe-boundary containment. Note: Android `CorrectionWindow` isolates only the newly inserted substring around the IME cursor via `InputConnection.getExtractedText` and checks `CorrectionWindow.replacement(original, updated)` (requiring at least one changed letter in `original` and `updated`), so it verifies substitution, trailing-punctuation, whitespace, and continuation guards rather than AX invisible-character, prefix-containment, or pure-suffix append cases.
- `sync-vectors.json`: Deterministic E2EE sync cryptography vectors (HKDF space key derivation, `YM1-` recovery code, HMAC blind lexicon keys including non-`global` grouped keys, Blob IDs, and AES-GCM AAD encoding).
- `phonetic-recall-cases.json`: Golden test cases for sparse local phonetic/spelling lexicon recall (`PhoneticMatcher` in `desktop/phonetic.ts` + `android/.../PhoneticMatcher.java`) using `engine/pinyin-map.json`, verifying exact/fuzzy Mandarin homophones, polyphones, aliases, spaced/typo Latin tokens, exact-everywhere skipping, cross-group fallback, and Top-5 ranking.
