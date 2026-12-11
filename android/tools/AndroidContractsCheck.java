package dev.yanmo.ime;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import java.util.concurrent.LinkedBlockingQueue;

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

    private static void checkAudioPreprocessContract(Path contractsDir) throws Exception {
        JSONObject audio = new JSONObject(Files.readString(
                contractsDir.resolve("audio-preprocess-params.json"), StandardCharsets.UTF_8));
        require(AudioHighPassFilter.SAMPLE_RATE == audio.getInt("sampleRate"), "audio sampleRate mismatch");
        require(1 == audio.getInt("channels"), "audio channels mismatch");
        require(AudioHighPassFilter.DEFAULT_CUTOFF_HZ == audio.getDouble("highPassCutoffHz"), "highPassCutoffHz mismatch");
        require(AudioHighPassFilter.DEFAULT_ORDER == audio.getInt("highPassOrder"), "highPassOrder mismatch");

        // 1. DC rejection (<0.001 after 0.5s @ 16kHz)
        AudioHighPassFilter dcFilter = new AudioHighPassFilter();
        double dcTailMax = 0.0;
        for (int i = 0; i < 8000; i++) {
            double y = dcFilter.processSample(0.3);
            if (i >= 6400) dcTailMax = Math.max(dcTailMax, Math.abs(y));
        }
        require(dcTailMax < 0.001, "80 Hz HPF must reject DC offset, got " + dcTailMax);

        // 2. 20 Hz rumble attenuation (>20 dB)
        AudioHighPassFilter rumbleFilter = new AudioHighPassFilter();
        double rumbleSq = 0.0;
        int tailLen = 8000;
        for (int i = 0; i < 16000; i++) {
            double y = rumbleFilter.processSample(Math.sin(2.0 * Math.PI * 20.0 * i / 16000.0));
            if (i >= 8000) rumbleSq += y * y;
        }
        double rumbleRms = Math.sqrt(rumbleSq / tailLen);
        require(rumbleRms < (1.0 / Math.sqrt(2.0)) * 0.1, "20 Hz attenuation < 20 dB: " + rumbleRms);

        // 3. 80 Hz cutoff (~ -3 dB)
        AudioHighPassFilter cutoffFilter = new AudioHighPassFilter();
        double cutoffSq = 0.0;
        for (int i = 0; i < 16000; i++) {
            double y = cutoffFilter.processSample(Math.sin(2.0 * Math.PI * 80.0 * i / 16000.0));
            if (i >= 8000) cutoffSq += y * y;
        }
        double cutoffGain = Math.sqrt(cutoffSq / tailLen) / (1.0 / Math.sqrt(2.0));
        require(cutoffGain >= 0.66 && cutoffGain <= 0.75, "80 Hz gain out of range: " + cutoffGain);

        // 4. 1 kHz speech passband (~ 1.0)
        AudioHighPassFilter passFilter = new AudioHighPassFilter();
        double passSq = 0.0;
        for (int i = 0; i < 16000; i++) {
            double y = passFilter.processSample(Math.sin(2.0 * Math.PI * 1000.0 * i / 16000.0));
            if (i >= 8000) passSq += y * y;
        }
        double passGain = Math.sqrt(passSq / tailLen) / (1.0 / Math.sqrt(2.0));
        require(passGain >= 0.98 && passGain <= 1.02, "1 kHz passband gain out of range: " + passGain);

        // 5. PCM16 in-place processing preserves 1 kHz tone while removing +0.25 DC offset
        AudioHighPassFilter pcmFilter = new AudioHighPassFilter();
        int nSamples = 8000;
        byte[] pcm = new byte[nSamples * 2];
        for (int i = 0; i < nSamples; i++) {
            double v = 0.25 + 0.25 * Math.sin(2.0 * Math.PI * 1000.0 * i / 16000.0);
            short q = (short) Math.round(v * 32767.0);
            pcm[i * 2] = (byte) (q & 0xff);
            pcm[i * 2 + 1] = (byte) ((q >> 8) & 0xff);
        }
        pcmFilter.processPcm16InPlace(pcm, 0, pcm.length);
        double tailSum = 0.0;
        double tailSq = 0.0;
        int checkCount = 1600;
        for (int i = nSamples - checkCount; i < nSamples; i++) {
            short s = (short) ((pcm[i * 2] & 0xff) | (pcm[i * 2 + 1] << 8));
            double f = s / 32768.0;
            tailSum += f;
            tailSq += f * f;
        }
        double pcmDc = Math.abs(tailSum / checkCount);
        double pcmRms = Math.sqrt(tailSq / checkCount);
        double expectedPcmRms = 0.25 / Math.sqrt(2.0);
        require(pcmDc < 0.002, "PCM16 in-place DC removal failed: " + pcmDc);
        require(pcmRms >= expectedPcmRms * 0.95 && pcmRms <= expectedPcmRms * 1.05,
                "PCM16 in-place 1 kHz RMS mismatch: " + pcmRms);

        // 6. Non-finite samples must sanitize to 0 without poisoning recursive biquad state
        AudioHighPassFilter nanFilter = new AudioHighPassFilter();
        nanFilter.processSample(Double.NaN);
        nanFilter.processSample(Double.POSITIVE_INFINITY);
        nanFilter.processSample(Double.NEGATIVE_INFINITY);
        double recoverySq = 0.0;
        for (int i = 0; i < 16000; i++) {
            double y = nanFilter.processSample(Math.sin(2.0 * Math.PI * 1000.0 * i / 16000.0));
            require(Double.isFinite(y), "HPF output became non-finite after NaN/Inf recovery");
            if (i >= 8000) recoverySq += y * y;
        }
        double recoveryGain = Math.sqrt(recoverySq / tailLen) / (1.0 / Math.sqrt(2.0));
        require(recoveryGain >= 0.98 && recoveryGain <= 1.02,
                "HPF 1 kHz gain did not recover after NaN/Inf: " + recoveryGain);

        System.out.println("PASS: android contracts/audio-preprocess-params.json & AudioHighPassFilter DSP");
    }

    private static void writeInChunks(java.io.ByteArrayOutputStream stream, byte[] data, int[] chunkSizes) {
        int pos = 0;
        int idx = 0;
        while (pos < data.length) {
            int size = Math.min(chunkSizes[idx % chunkSizes.length], data.length - pos);
            stream.write(data, pos, size);
            pos += size;
            idx++;
        }
    }

    private static void checkStreamingAudioStreamHighPass() {
        // 1. Partial WAV header (<44 bytes) + odd-sized DC chunks must not trigger VAD or false speech.
        AdaptiveVad dcVad = new AdaptiveVad(16_000);
        LinkedBlockingQueue<VoiceSession.StreamEvent> dcQueue = new LinkedBlockingQueue<>();
        VoiceSession.StreamingAudioStream dcStream = new VoiceSession.StreamingAudioStream(
                dcVad, dcQueue, new AudioHighPassFilter());
        byte[] header = new byte[44];
        dcStream.write(header, 0, 20);
        dcStream.write(header, 20, 24);

        byte[] dcPcm = new byte[16_000 * 2 * 2]; // 2.0 s @ +0.25 DC
        short dcSample = (short) Math.round(0.25 * 32767.0);
        for (int i = 0; i < dcPcm.length; i += 2) {
            dcPcm[i] = (byte) (dcSample & 0xff);
            dcPcm[i + 1] = (byte) ((dcSample >> 8) & 0xff);
        }
        writeInChunks(dcStream, dcPcm, new int[] {17, 333, 1001});
        for (VoiceSession.StreamEvent ev : dcQueue) {
            require(ev.kind != VoiceSession.EventKind.SEGMENT_BOUNDARY,
                    "Pure DC must not trigger VAD SEGMENT_BOUNDARY after 80 Hz HPF");
        }
        require(!dcVad.hasActiveSpeech(), "Pure DC must not leave VAD active after 80 Hz HPF");
        byte[] dcWav = dcStream.toByteArray();
        int tailSamples = 3200; // last 0.2 s
        int tailByteStart = dcWav.length - tailSamples * 2;
        double dcTailSum = 0.0;
        double dcTailSq = 0.0;
        for (int i = tailByteStart; i < dcWav.length; i += 2) {
            short s = (short) ((dcWav[i] & 0xff) | (dcWav[i + 1] << 8));
            double f = s / 32768.0;
            dcTailSum += f;
            dcTailSq += f * f;
        }
        require(Math.abs(dcTailSum / tailSamples) < 0.002, "DC tail mean exceeded threshold");
        require(Math.sqrt(dcTailSq / tailSamples) < 0.002, "DC tail RMS exceeded threshold");

        // 2. 1.0 s (DC + 25 Hz rumble + 1 kHz tone) in odd-sized chunks emits CHUNK + fallbackWav and matches single-shot HPF.
        AdaptiveVad toneVad = new AdaptiveVad(16_000);
        LinkedBlockingQueue<VoiceSession.StreamEvent> toneQueue = new LinkedBlockingQueue<>();
        VoiceSession.StreamingAudioStream toneStream = new VoiceSession.StreamingAudioStream(
                toneVad, toneQueue, new AudioHighPassFilter());
        toneStream.write(header, 0, 44);
        int toneSamples = 16_000;
        byte[] rawTone = new byte[toneSamples * 2];
        for (int i = 0; i < toneSamples; i++) {
            double t = i / 16000.0;
            double v = 0.25 + 0.30 * Math.sin(2.0 * Math.PI * 25.0 * t) + 0.25 * Math.sin(2.0 * Math.PI * 1000.0 * t);
            short q = (short) Math.round(v * 32767.0);
            rawTone[i * 2] = (byte) (q & 0xff);
            rawTone[i * 2 + 1] = (byte) ((q >> 8) & 0xff);
        }
        byte[] expectedTone = Arrays.copyOf(rawTone, rawTone.length);
        new AudioHighPassFilter().processPcm16InPlace(expectedTone, 0, expectedTone.length);
        writeInChunks(toneStream, rawTone, new int[] {19, 321, 777});
        VoiceSession.StreamEvent toneFinish = toneStream.finishTail();
        boolean sawChunk = false;
        for (VoiceSession.StreamEvent ev : toneQueue) {
            if (ev.kind == VoiceSession.EventKind.CHUNK) sawChunk = true;
        }
        require(sawChunk, "1.0 s 1 kHz tone did not emit streaming CHUNK events");
        require(toneFinish.fallbackWav != null && toneFinish.fallbackWav.length > 44,
                "1.0 s finishTail() did not emit fallbackWav");
        byte[] toneWav = toneStream.toByteArray();
        require(Arrays.equals(Arrays.copyOfRange(toneWav, 44, toneWav.length), expectedTone),
                "StreamingAudioStream odd-chunk HPF output differs from single-shot HPF");

        // 3. SpeechWireProbeService pseudo-random PCM splits at exact 768,000 + 2,014 windows with byte-exact HPF output.
        int firstBytes = 16_000 * 2 * 24;
        int tailBytes = 2_014;
        byte[] probeRaw = new byte[firstBytes + tailBytes];
        for (int i = 0; i < probeRaw.length; i++) {
            int value = i * 0x6d2b79f5;
            probeRaw[i] = (byte) (value ^ (value >>> 16));
        }
        byte[] expectedProbe = Arrays.copyOf(probeRaw, probeRaw.length);
        new AudioHighPassFilter().processPcm16InPlace(expectedProbe, 0, expectedProbe.length);

        AdaptiveVad probeVad = new AdaptiveVad(16_000);
        LinkedBlockingQueue<VoiceSession.StreamEvent> probeQueue = new LinkedBlockingQueue<>();
        VoiceSession.StreamingAudioStream probeStream = new VoiceSession.StreamingAudioStream(
                probeVad, probeQueue, new AudioHighPassFilter());
        probeStream.write(header, 0, 44);
        writeInChunks(probeStream, probeRaw, new int[] {3200});
        VoiceSession.StreamEvent probeFinish = probeStream.finishTail();
        List<byte[]> windowWavs = new ArrayList<>();
        for (VoiceSession.StreamEvent ev : probeQueue) {
            if (ev.kind == VoiceSession.EventKind.SEGMENT_BOUNDARY && ev.fallbackWav != null) {
                windowWavs.add(ev.fallbackWav);
            }
        }
        if (probeFinish.fallbackWav != null) {
            windowWavs.add(probeFinish.fallbackWav);
        }
        require(windowWavs.size() == 2, "Expected 2 probe windows after HPF, got " + windowWavs.size());
        byte[] win0 = windowWavs.get(0);
        byte[] win1 = windowWavs.get(1);
        require(win0.length == 44 + firstBytes && win1.length == 44 + tailBytes,
                "Unexpected probe window lengths: " + (win0.length - 44) + ", " + (win1.length - 44));
        require(Arrays.equals(Arrays.copyOfRange(win0, 44, win0.length), Arrays.copyOfRange(expectedProbe, 0, firstBytes)),
                "Window 0 HPF PCM mismatch");
        require(Arrays.equals(Arrays.copyOfRange(win1, 44, win1.length), Arrays.copyOfRange(expectedProbe, firstBytes, probeRaw.length)),
                "Window 1 HPF PCM mismatch");

        System.out.println("PASS: VoiceSession.StreamingAudioStream HPF integration (partial headers, odd chunks, DC rejection, 2-window split)");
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

    private static void checkPhoneticRecallContract(Path contractsDir) throws Exception {
        JSONObject contract = new JSONObject(Files.readString(
                contractsDir.resolve("phonetic-recall-cases.json"), StandardCharsets.UTF_8));
        require(contract.getInt("maxCandidates") == PhoneticMatcher.MAX_LEXICON_CANDIDATES,
                "maxCandidates mismatch");
        PhoneticMatcher matcher;
        try (var input = Files.newInputStream(Path.of("engine/pinyin-map.json"))) {
            matcher = PhoneticMatcher.fromStream(input);
        }
        JSONArray cases = contract.getJSONArray("cases");
        require(cases.length() >= 20, "Expected at least 20 phonetic recall cases");
        for (int i = 0; i < cases.length(); i++) {
            JSONObject item = cases.getJSONObject(i);
            String name = item.getString("name");
            String category = item.optString("category", Lexicon.GLOBAL);
            JSONArray tArr = item.getJSONArray("transcripts");
            List<String> transcripts = new ArrayList<>(tArr.length());
            for (int j = 0; j < tArr.length(); j++) transcripts.add(tArr.getString(j));

            JSONArray lArr = item.getJSONArray("lexicon");
            List<Lexicon.Entry> lexicon = new ArrayList<>(lArr.length());
            for (int j = 0; j < lArr.length(); j++) {
                JSONObject e = lArr.getJSONObject(j);
                List<String> aliases = new ArrayList<>();
                JSONArray aArr = e.optJSONArray("aliases");
                if (aArr != null) {
                    for (int k = 0; k < aArr.length(); k++) aliases.add(aArr.getString(k));
                }
                lexicon.add(new Lexicon.Entry(
                        String.valueOf(j),
                        e.getString("term"),
                        "",
                        aliases,
                        e.optString("group", Lexicon.GLOBAL),
                        e.optLong("matchCount", 0),
                        e.optLong("lastMatchedAt", 0),
                        e.optLong("createdAt", 0)));
            }

            JSONArray eArr = item.getJSONArray("expected");
            List<String> expected = new ArrayList<>(eArr.length());
            for (int j = 0; j < eArr.length(); j++) expected.add(eArr.getString(j));

            List<String> actual = matcher.recall(transcripts, lexicon, category);
            require(expected.equals(actual),
                    "PhoneticMatcher contract failed for " + name + ": expected " + expected + ", got " + actual);
        }
        System.out.println("PASS: android contracts/phonetic-recall-cases.json (" + cases.length() + " cases)");
    }

    public static void main(String[] args) throws Exception {
        Path contractsDir = Path.of(args.length > 0 ? args[0] : "contracts");
        checkAppCategories(contractsDir);
        checkVadParams(contractsDir);
        checkAudioPreprocessContract(contractsDir);
        checkStreamingAudioStreamHighPass();
        checkSyncVectors(contractsDir);
        checkCorrectionDiffSubset(contractsDir);
        checkLexiconGroupContract();
        checkPhoneticRecallContract(contractsDir);
    }
}
