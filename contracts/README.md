# Yanmo Cross-Platform Contracts (`contracts/`)

This directory holds machine-readable protocol contracts shared between:
- **Mac Desktop / Electron + Swift Native Bridge** (`desktop/`, `Sources/`)
- **Android IME** (Stage 2 integration)

Every contract file is exercised directly by automated tests on both runtimes (`desktop/tests/contracts.test.ts` and `Tests/YanmoCoreTests/Checks.swift`) so platform implementations stay aligned without duplicating brittle constants across languages.

## Files

- `app-categories.json`: Canonical application categories (`ai_tools`, `code_editor`, `messaging`, `email`, `document`, `general`), macOS bundle IDs, terminal detection rules, auto-polish style routing, and classification test cases.
- `vad-params.json`: Balanced-tier `AdaptiveVad` thresholds and timing parameters (`16 kHz`, `20 ms` frames, pause breakpoints, and `24 s` max segment cap).
- `correction-diff-cases.json`: Golden test cases for invisible AX/editor artifact normalization, trailing punctuation stripping, and safe-boundary containment in post-paste correction learning.
- `sync-vectors.json`: Deterministic E2EE sync cryptography vectors (HKDF space key derivation, `YM1-` recovery code, HMAC blind lexicon keys, Blob IDs, and AES-GCM AAD encoding).
