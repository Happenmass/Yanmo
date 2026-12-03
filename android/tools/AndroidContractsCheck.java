package dev.yanmo.ime;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;

/**
 * Verifies Android lexicon groups, app categorization, style routing, AdaptiveVad thresholds,
 * CorrectionWindow span rules, and E2EE sync vectors against shared files in {@code contracts/}.
 */
public final class AndroidContractsCheck {
    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }

    private static byte[] hexDecode(String hex) {
        int len = hex.length();
        byte[] out = new byte[len / 2];
        for (int i = 0; i < len; i += 2) {
            out[i / 2] = (byte) Integer.parseInt(hex.substring(i, i + 2), 16);
        }
        return out;
    }

    private static void checkAppCategories(Path contractsDir) throws Exception {
        JSONObject contract = new JSONObject(Files.readString(
                contractsDir.resolve("app-categories.json"), StandardCharsets.UTF_8));
        JSONArray groups = contract.getJSONArray("lexiconGroups");
        require(groups.length() == 6, "Expected 6 canonical lexicon groups");
        for (int i = 0; i < groups.length(); i++) {
            String g = groups.getString(i);
            require(Lexicon.isValidGroup(g), "Lexicon.isValidGroup rejected: " + g);
            require(!Lexicon.groupLabel(g).isEmpty(), "Lexicon.groupLabel empty for: " + g);
            require(SyncCrypto.normalizeTermGroup(g).equals(g),
                    "SyncCrypto.normalizeTermGroup dropped canonical group: " + g);
        }
        require(!Lexicon.isValidGroup("invalid_group"), "Lexicon.isValidGroup accepted invalid_group");
        require("global".equals(SyncCrypto.normalizeTermGroup("unknown")),
                "Unknown sync group must fall back to global");

        JSONObject autoRoute = contract.getJSONObject("styleRoutes").getJSONObject(Polish.STYLE_AUTO);
        require(autoRoute.getString("messaging").equals(
                Polish.resolveEffectiveStyle(Polish.STYLE_AUTO, "messaging")), "messaging route mismatch");
        require(autoRoute.getString("document").equals(
                Polish.resolveEffectiveStyle(Polish.STYLE_AUTO, "document")), "document route mismatch");
        require(autoRoute.getString("default").equals(
                Polish.resolveEffectiveStyle(Polish.STYLE_AUTO, "general")), "default route mismatch");

        JSONObject pkgGroups = contract.getJSONObject("androidPackageGroups");
        Iterator<String> keys = pkgGroups.keys();
        while (keys.hasNext()) {
            String group = keys.next();
            JSONArray pkgs = pkgGroups.getJSONArray(group);
            for (int i = 0; i < pkgs.length(); i++) {
                String pkg = pkgs.getString(i);
                require(group.equals(Polish.applicationCategory(pkg)),
                        "Polish.applicationCategory mismatch for " + pkg + " (expected " + group + ")");
                require(group.equals(Lexicon.applicationGroup(pkg)),
                        "Lexicon.applicationGroup mismatch for " + pkg + " (expected " + group + ")");
            }
        }
        require(Lexicon.GLOBAL.equals(Lexicon.applicationGroup("com.unknown.app")),
                "Lexicon.applicationGroup must fall back to global for unknown packages");

        JSONArray cases = contract.getJSONArray("androidCases");
        require(cases.length() >= 4, "androidCases missing");
        for (int i = 0; i < cases.length(); i++) {
            JSONObject c = cases.getJSONObject(i);
            String pkg = c.getString("packageName");
            String expected = c.getString("expected");
            require(expected.equals(Polish.applicationCategory(pkg)),
                    "androidCases mismatch for " + pkg + ": expected " + expected);
        }
        System.out.println("PASS: android contracts/app-categories.json & 6-group parity");
    }

    private static void checkVadParams(Path contractsDir) throws Exception {
        JSONObject vad = new JSONObject(Files.readString(
                contractsDir.resolve("vad-params.json"), StandardCharsets.UTF_8));
        require(AdaptiveVad.SAMPLE_RATE == vad.getInt("sampleRate"), "SAMPLE_RATE mismatch");
        require(AdaptiveVad.FRAME_MS == vad.getInt("frameDurationMs"), "FRAME_MS mismatch");
        require(AdaptiveVad.MIN_SPEECH_MS == vad.getInt("minSpeechMs"), "MIN_SPEECH_MS mismatch");
        require(AdaptiveVad.POST_PAD_MS == vad.getInt("postPadMs"), "POST_PAD_MS mismatch");
        require(AdaptiveVad.SHORT_UTTERANCE_MS == vad.getInt("shortUtteranceMs"), "SHORT_UTTERANCE_MS mismatch");
        require(AdaptiveVad.LONG_UTTERANCE_MS == vad.getInt("longUtteranceMs"), "LONG_UTTERANCE_MS mismatch");
        require(AdaptiveVad.PAUSE_SHORT_MS == vad.getInt("pauseShortMs"), "PAUSE_SHORT_MS mismatch");
        require(AdaptiveVad.PAUSE_MEDIUM_MS == vad.getInt("pauseMediumMs"), "PAUSE_MEDIUM_MS mismatch");
        require(AdaptiveVad.PAUSE_LONG_MS == vad.getInt("pauseLongMs"), "PAUSE_LONG_MS mismatch");
        require(AdaptiveVad.MAX_SEGMENT_MS == vad.getInt("maxSegmentMs"), "MAX_SEGMENT_MS mismatch");
        System.out.println("PASS: android contracts/vad-params.json");
    }

    private static void checkSyncVectors(Path contractsDir) throws Exception {
        JSONObject vec = new JSONObject(Files.readString(
                contractsDir.resolve("sync-vectors.json"), StandardCharsets.UTF_8));
        byte[] rootSeed = hexDecode(vec.getString("rootSeedHex"));
        String expectedCode = vec.getString("recoveryCode");
        require(expectedCode.equals(SyncCrypto.encodeRecoveryCode(rootSeed)), "Recovery code mismatch");
        require(Arrays.equals(rootSeed, SyncCrypto.decodeRecoveryCode(expectedCode)), "Recovery decode mismatch");

        SyncCrypto.SpaceKeys keys = SyncCrypto.deriveSpaceKeys(rootSeed);
        require(vec.getString("vaultId").equals(keys.vaultId), "vaultId mismatch");
        require(vec.getString("ownerPublicKeyB64").equals(keys.ownerPublicKeyB64), "ownerPublicKeyB64 mismatch");
        require(vec.getString("dataEncKeyHex").equals(SyncCrypto.hexLower(keys.dataEncKey)), "dataEncKey mismatch");
        require(vec.getString("keyMacKeyHex").equals(SyncCrypto.hexLower(keys.keyMacKey)), "keyMacKey mismatch");

        JSONObject lexSample = vec.getJSONObject("lexiconKeySample");
        String rkA = SyncCrypto.computeLexiconRecordKey(keys.keyMacKey, lexSample.getString("termA"), null);
        String rkB = SyncCrypto.computeLexiconRecordKey(keys.keyMacKey, lexSample.getString("termB"), "global");
        require(lexSample.getString("recordKey").equals(rkA), "lexiconKeySample termA mismatch");
        require(lexSample.getString("recordKey").equals(rkB), "lexiconKeySample termB mismatch");

        JSONObject grouped = vec.getJSONObject("lexiconKeyGroupedSample");
        String rkGrouped = SyncCrypto.computeLexiconRecordKey(
                keys.keyMacKey, grouped.getString("term"), grouped.getString("group"));
        require(grouped.getString("recordKey").equals(rkGrouped),
                "lexiconKeyGroupedSample mismatch (got " + rkGrouped + ")");

        JSONObject blobSample = vec.getJSONObject("blobIdSample");
        String blobId = SyncCrypto.computeBlobId(keys.keyMacKey, blobSample.getString("sha256Hex"));
        require(blobSample.getString("blobId").equals(blobId), "blobId mismatch");
        require(blobSample.getString("blobAadUtf8").equals(
                new String(SyncCrypto.blobAad(keys.vaultId, blobId), StandardCharsets.UTF_8)),
                "blobAad mismatch");

        String recAad = new String(SyncCrypto.recordAad(
                keys.vaultId, "lexicon", "rk-1", "01795584812345-0000-dev1", false, ""), StandardCharsets.UTF_8);
        require(vec.getString("recordAadSample").equals(recAad), "recordAadSample mismatch");
        System.out.println("PASS: android contracts/sync-vectors.json");
    }

    private static void checkCorrectionDiffSubset(Path contractsDir) throws Exception {
        // Android CorrectionWindow isolates the inserted span and requires at least one letter to differ
        // inside original itself; AX invisible chars, editor prefixes, and pure-suffix continuations are skipped.
        Set<String> macSpecificCases = new HashSet<>(Arrays.asList(
                "invisible AX chars ignored",
                "line ending and NBSP normalized",
                "pre-existing prefix untouched original",
                "pre-existing CJK prefix longer sentence",
                "correction inside prefixed draft",
                "Latin word completion",
                "short CJK phrase completion",
                "version suffix edit"
        ));
        JSONObject diffContract = new JSONObject(Files.readString(
                contractsDir.resolve("correction-diff-cases.json"), StandardCharsets.UTF_8));
        JSONArray cases = diffContract.getJSONArray("cases");
        int checked = 0;
        for (int i = 0; i < cases.length(); i++) {
            JSONObject item = cases.getJSONObject(i);
            String name = item.getString("name");
            if (macSpecificCases.contains(name)) continue;
            boolean expected = item.getBoolean("substantive");
            boolean actual = CorrectionWindow.replacement(item.getString("original"), item.getString("draft")) != null;
            require(actual == expected, "CorrectionWindow contract case failed: " + name);
            checked++;
        }
        require(checked >= 6, "Expected at least 6 CorrectionWindow contract cases");
        System.out.println("PASS: android contracts/correction-diff-cases.json (" + checked + " span cases)");
    }

    private static void checkLexiconGroupContract() {
        if (Lexicon.ALL_GROUPS.length != 6) {
            throw new AssertionError("expected 6 canonical lexicon groups, got " + Lexicon.ALL_GROUPS.length);
        }
        String globalKey = Lexicon.dedupKey("global", "言墨");
        String messagingKey = Lexicon.dedupKey("messaging", "言墨");
        if (globalKey.equals(messagingKey)) {
            throw new AssertionError("expected per-group lexicon dedupKey to distinguish global and messaging");
        }
        java.util.List<Lexicon.Entry> entries = Arrays.asList(
                new Lexicon.Entry("1", "全局词", Lexicon.GLOBAL, 1, 0, 0),
                new Lexicon.Entry("2", "微信群词", Lexicon.MESSAGING, 1, 0, 0),
                new Lexicon.Entry("3", "文档专用词", Lexicon.DOCUMENT, 5, 0, 0)
        );
        java.util.List<String> words = Lexicon.hotwords(entries, Lexicon.MESSAGING);
        require(words.contains("微信群词") && words.contains("全局词") && !words.contains("文档专用词"),
                "Lexicon.hotwords failed 6-group runtime scoping for messaging: " + words);

        java.util.List<Lexicon.Entry> displayInput = Arrays.asList(
                new Lexicon.Entry("legacy", "旧词", Lexicon.GLOBAL, 99, 999, 0),
                new Lexicon.Entry("older", "高频旧词", Lexicon.GLOBAL, 50, 500, 100),
                new Lexicon.Entry("tie-b", "Beta", Lexicon.GLOBAL, 1, 0, 150),
                new Lexicon.Entry("tie-a", "Alpha", Lexicon.GLOBAL, 1, 0, 150),
                new Lexicon.Entry("tie-hit", "高命中同刻", Lexicon.GLOBAL, 3, 0, 150),
                new Lexicon.Entry("newest", "最新词", Lexicon.GLOBAL, 0, 0, 200)
        );
        java.util.List<String> beforeIds = new java.util.ArrayList<>();
        for (Lexicon.Entry e : displayInput) beforeIds.add(e.id);
        java.util.List<Lexicon.Entry> sorted = Lexicon.sortNewestFirst(displayInput);
        java.util.List<String> sortedIds = new java.util.ArrayList<>();
        for (Lexicon.Entry e : sorted) sortedIds.add(e.id);
        java.util.List<String> afterIds = new java.util.ArrayList<>();
        for (Lexicon.Entry e : displayInput) afterIds.add(e.id);
        require(sortedIds.equals(Arrays.asList("newest", "tie-hit", "tie-a", "tie-b", "older", "legacy")),
                "Lexicon.sortNewestFirst order mismatch: " + sortedIds);
        require(afterIds.equals(beforeIds), "Lexicon.sortNewestFirst mutated input list");
    }

    public static void main(String[] args) throws Exception {
        Path contractsDir = Path.of(args.length > 0 ? args[0] : "contracts");
        checkAppCategories(contractsDir);
        checkVadParams(contractsDir);
        checkSyncVectors(contractsDir);
        checkCorrectionDiffSubset(contractsDir);
        checkLexiconGroupContract();
    }
}
