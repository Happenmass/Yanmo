import Foundation
import YanmoCore

struct CheckFailure: Error, CustomStringConvertible {
    let description: String
}

func require(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    if try !condition() { throw CheckFailure(description: message) }
}

@main
struct Checks {
    static func main() throws {
        let contractsDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("contracts")

        do {
            let appCatData = try Data(contentsOf: contractsDir.appendingPathComponent("app-categories.json"))
            struct AppCategoryContract: Decodable {
                struct TestCase: Decodable { let bundleId: String; let terminalTitle: String?; let expected: String }
                let lexiconGroups: [String]
                let macBundleGroups: [String: [String]]
                let macTerminals: [String]
                let terminalAiTitleRegex: String
                let cases: [TestCase]
            }
            let appContract = try JSONDecoder().decode(AppCategoryContract.self, from: appCatData)
            try require(appContract.lexiconGroups.count == 6, "contracts/app-categories.json must declare 6 lexicon groups")
            try require(!appContract.macBundleGroups.isEmpty && !appContract.macTerminals.isEmpty, "contracts/app-categories.json must declare macBundleGroups and macTerminals")
            for (group, bundleIds) in appContract.macBundleGroups {
                try require(!bundleIds.isEmpty, "contracts/app-categories.json group \(group) must not be empty")
                for bundleId in bundleIds {
                    try require(ApplicationCategory.detect(bundleID: bundleId) == group, "Contract macBundleGroups mismatch for \(bundleId)")
                }
            }
            for terminalId in appContract.macTerminals {
                try require(ApplicationCategory.detect(bundleID: terminalId) == "general", "Plain terminal \(terminalId) should resolve to general")
                try require(ApplicationCategory.detect(bundleID: terminalId, terminalTitle: "project — ✳ Claude Code — 80×24") == "ai_tools", "Terminal AI title should resolve to ai_tools for \(terminalId)")
            }
            let titleRegex = try NSRegularExpression(pattern: appContract.terminalAiTitleRegex)
            let sampleAi = "project — ✳ Claude Code — 80×24"
            let sampleDoc = "project — Claude Code.md"
            try require(titleRegex.firstMatch(in: sampleAi, range: NSRange(location: 0, length: sampleAi.utf16.count)) != nil, "terminalAiTitleRegex must match AI CLI title")
            try require(titleRegex.firstMatch(in: sampleDoc, range: NSRange(location: 0, length: sampleDoc.utf16.count)) == nil, "terminalAiTitleRegex must not match markdown filenames")
            try require(!appContract.cases.isEmpty, "contracts/app-categories.json must contain test cases")
            for item in appContract.cases {
                try require(ApplicationCategory.detect(bundleID: item.bundleId, terminalTitle: item.terminalTitle) == item.expected, "Contract app category for \(item.bundleId)")
            }

            let vadData = try Data(contentsOf: contractsDir.appendingPathComponent("vad-params.json"))
            struct VadContract: Decodable {
                let sampleRate: Int; let frameDurationMs: Int
                let minSpeechMs: Int; let postPadMs: Int; let shortUtteranceMs: Int; let longUtteranceMs: Int
                let pauseShortMs: Int; let pauseMediumMs: Int; let pauseLongMs: Int; let maxSegmentMs: Int
            }
            let vadContract = try JSONDecoder().decode(VadContract.self, from: vadData)
            try require(vadContract.sampleRate == 16_000 && vadContract.frameDurationMs == 20, "contracts/vad-params.json must match 16kHz/20ms sampling")
            try require(AdaptiveVad(sampleRate: vadContract.sampleRate).sampleRate == vadContract.sampleRate, "AdaptiveVad must preserve contracted sampleRate")
            try require(vadContract.minSpeechMs == AdaptiveVad.minSpeechMs
                && vadContract.postPadMs == AdaptiveVad.postPadMs
                && vadContract.shortUtteranceMs == AdaptiveVad.shortUtteranceMs
                && vadContract.longUtteranceMs == AdaptiveVad.longUtteranceMs
                && vadContract.pauseShortMs == AdaptiveVad.pauseShortMs
                && vadContract.pauseMediumMs == AdaptiveVad.pauseMediumMs
                && vadContract.pauseLongMs == AdaptiveVad.pauseLongMs
                && vadContract.maxSegmentMs == AdaptiveVad.maxSegmentMs, "contracts/vad-params.json must match AdaptiveVad thresholds")

            let preprocessData = try Data(contentsOf: contractsDir.appendingPathComponent("audio-preprocess-params.json"))
            struct AudioPreprocessContract: Decodable {
                let sampleRate: Int
                let channels: Int
                let highPassCutoffHz: Double
                let highPassOrder: Int
                let resampleAntiAliasCutoffHz: Double
                let resampleFirTaps: Int
            }
            let audioContract = try JSONDecoder().decode(AudioPreprocessContract.self, from: preprocessData)
            try require(audioContract.sampleRate == AudioHighPassFilter.defaultSampleRate
                && audioContract.sampleRate == LinearResampler16k.targetSampleRate
                && audioContract.channels == 1
                && audioContract.highPassCutoffHz == AudioHighPassFilter.defaultCutoffHz
                && audioContract.highPassOrder == AudioHighPassFilter.defaultOrder
                && audioContract.resampleAntiAliasCutoffHz == LinearResampler16k.antiAliasCutoffHz
                && audioContract.resampleFirTaps == LinearResampler16k.firTapCount,
                "contracts/audio-preprocess-params.json must match AudioHighPassFilter and LinearResampler16k constants")
            print("PASS: shared app-categories, vad-params, and audio-preprocess-params contracts")
        }

        for (bundleID, expected) in [
            ("com.openai.codex", "ai_tools"), ("com.anthropic.claudefordesktop", "ai_tools"),
            ("com.google.antigravity", "ai_tools"), ("com.claude-code-haha.desktop", "ai_tools"),
            ("com.microsoft.VSCode", "code_editor"), ("com.todesktop.230313mzl4w4u92", "code_editor"),
            ("com.tencent.xinWeChat", "messaging"), ("5ZSL2CJU2T.com.dingtalk.mac", "messaging"),
            ("com.apple.mail", "email"), ("com.readdle.SparkDesktop", "email"),
            ("abnerworks.Typora", "document"), ("md.obsidian", "document"),
            ("com.google.Chrome", "general"), ("com.example.passwordmanager", "general"),
            ("com.example.mailflow", "general"), ("com.example.untitledcursor", "general"),
            ("com.apple.Terminal", "general"), ("com.anthropic.claude-code-url-handler", "general"),
        ] {
            try require(ApplicationCategory.detect(bundleID: bundleID) == expected, "Application categorization for \(bundleID)")
        }
        try require(ApplicationCategory.detect(bundleID: "com.apple.Terminal", terminalTitle: "project — ✳ Claude Code — 80×24") == "ai_tools", "Explicit terminal session")
        try require(ApplicationCategory.detect(bundleID: "com.googlecode.iterm2", terminalTitle: "project — Claude Code.md") == "general", "A filename is not an AI session")
        try require(ApplicationCategory.detect(bundleID: "com.google.Chrome", terminalTitle: "Claude Code") == "general", "Browsers do not use terminal title rules")
        print("PASS: application context classification")

        let shortcuts = InputShortcut.defaults + [InputShortcut(keyCode: 2, modifiers: 4096 | 512, keyLabel: "D")]
        let decoded = try JSONDecoder().decode([InputShortcut].self, from: JSONEncoder().encode(shortcuts))
        try require(decoded == shortcuts && decoded[1].label == "Control + Shift + D", "Custom shortcuts must survive restart with readable modifier names")
        try require(InputShortcut(keyCode: 12, modifiers: 256, keyLabel: "Q").validationError != nil, "Do not capture Cmd-Q")
        try require(InputShortcut(keyCode: 0, modifiers: 0, keyLabel: "A").validationError != nil, "Do not capture ordinary typing")
        try require(shortcuts[1].validationError == nil && InputShortcut.fn.validationError == nil, "Explicit dictation shortcuts must be allowed")
        print("PASS: shortcut persistence and editing/system-key protection")

        var chord = ModifierChord()
        try require(chord.update(key: 59, down: true) == nil, "Do not trigger before release")
        let leftControl = chord.update(key: 59, down: false)!
        try require(leftControl.modifierKeys == [59] && leftControl.validationError == nil, "Single left Control must record")
        try require(leftControl.id != InputShortcut.modifierOnly([62]).id, "Left and right Control are distinct")
        try require(JSONDecoder().decode(InputShortcut.self, from: JSONEncoder().encode(leftControl)) == leftControl, "Modifier-only shortcuts must persist")
        _ = chord.update(key: 59, down: true); _ = chord.update(key: 56, down: true)
        try require(chord.update(key: 59, down: false) == nil, "Wait until the entire chord is released")
        try require(chord.update(key: 56, down: false)?.modifierKeys == [56, 59], "Control + Shift must record as one chord")
        _ = chord.update(key: 59, down: true); chord.cancel()
        try require(chord.update(key: 59, down: false) == nil, "Control+C or a mouse click must not start recording")
        _ = chord.update(key: 59, down: true); _ = chord.update(key: 62, down: true)
        _ = chord.update(key: 59, down: false)
        try require(chord.update(key: 62, down: false)?.modifierKeys == [59, 62], "Both Controls preserve physical key identity")
        _ = chord.update(key: 59, down: true); _ = chord.update(key: 56, down: true)
        _ = chord.update(key: 56, down: false); _ = chord.update(key: 58, down: true)
        _ = chord.update(key: 58, down: false)
        try require(chord.update(key: 59, down: false) == nil, "Changing a chord mid-release must not trigger")
        print("PASS: modifier-only capture, release, persistence and typing suppression")

        let bindings = InputAction.allCases.flatMap { action in action.defaults.map { ShortcutBinding(action: action, shortcut: $0) } }
        try require(bindings.map { $0.shortcut.label } == ["FN", "FN + Shift", "FN + 空格"] && bindings.allSatisfy { $0.shortcut.validationError == nil && $0.shortcut.needsEventTap }, "All three FN defaults must validate, show explicit key names and use the event tap")
        try require(InputShortcut(keyCode: 63, modifiers: 0, keyLabel: "Fn").isFn, "Existing Fn labels must remain compatible")
        try require(ShortcutBinding.conflict(in: bindings) == nil, "Default action shortcuts must not collide")
        try require(ShortcutBinding.conflict(in: bindings + [ShortcutBinding(action: .selectionTranslation, shortcut: .fn)]) != nil, "Cross-action duplicate must be rejected")
        print("PASS: independent shortcut conflict detection")

        let controlSpace = InputShortcut(keyCode: 49, modifiers: 4096, keyLabel: "Space")
        try require(controlSpace.validationError == nil && controlSpace.needsEventTap, "Control+Space must bypass Carbon/system hotkey interception through the event tap")
        try require(ShortcutBinding.conflict(in: [
            ShortcutBinding(action: .dictation, shortcut: .modifierOnly([59])),
            ShortcutBinding(action: .voiceTranslation, shortcut: .modifierOnly([56, 59])),
            ShortcutBinding(action: .selectionTranslation, shortcut: controlSpace)
        ]) == nil, "Control+Space must coexist with bare Control and Control+Shift")
        try require(!InputShortcut.standard.needsEventTap, "Unrelated Control+Option+Space must retain Carbon registration")
        print("PASS: Control+Space routing and modifier-only coexistence")

        let copiedHTML = """
        <meta charset="utf-8"><h2>Setup &amp; usage</h2><p>Use <strong>local mode</strong> and <em>check</em> <code>retry_count</code>.</p>
        <ol start="3"><li>Install<ul><li>Keep data local</li></ul></li><li>Run</li></ol>
        <blockquote><p>Remember the configuration.</p></blockquote>
        <pre><code class="language-python"><span>def</span> greet():
            return &quot;Hello&quot;

        # keep blank line
        </code></pre>
        <table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody><tr><td>Retries</td><td>3</td></tr></tbody></table>
        <p><a href="https://example.com/docs">Docs</a></p>
        """
        let converted = SelectionMarkdown.fromHTML(copiedHTML) ?? ""
        try require(converted.contains("## Setup & usage") && converted.contains("**local mode**") && converted.contains("*check*") && converted.contains("`retry_count`"), "Copied HTML must retain heading, emphasis and inline code")
        try require(converted.contains("[Docs](https://example.com/docs)"), "Link labels and addresses retained")
        try require(converted.contains("    return \"Hello\"\n\n# keep blank line"), "Highlighted code must preserve exact whitespace and decoded entities")
        print("PASS: copied rich HTML becomes structured Markdown with literal code")
        let fragment = SelectionMarkdown.fromHTML("<div>outside<!--StartFragment--><h3>Selected</h3><p><b>Only this</b></p><!--EndFragment-->outside</div>") ?? ""
        try require(fragment.contains("### Selected") && !fragment.contains("outside"), "Copy context outside selection must be excluded")
        try require(SelectionMarkdown.fromHTML("<p>Literal *star* _name_ [label]</p>")?.contains("\\*star\\*") == true, "Literal punctuation must not create new Markdown formatting")
        print("PASS: selection fragment boundary and literal text escaping")
        try require(SelectionMarkdown.fromCopiedText("# Title **bold**", html: "<p># Title **bold**</p>") == "# Title **bold**", "Plain HTML wrappers must not escape existing Markdown source")
        try require(SelectionMarkdown.fromCopiedText("Plain fallback", html: nil) == "Plain fallback", "Applications without HTML must retain the plain-text path")
        try require(SelectionMarkdown.fromHTML("<!DOCTYPE html [<!ENTITY file SYSTEM 'file:///etc/passwd'>]><p>&file;</p>") == nil, "External entity declarations must not be read")
        let inert = SelectionMarkdown.fromHTML("<h1>Safe</h1><script>secret()</script><img src='https://example.com/pixel'><button>Copy</button><a href='javascript:alert(1)'>Label</a>") ?? ""
        try require(inert == "# Safe\n\nLabel", "Scripts, controls, remote resources and unsafe link targets must be dropped")
        print("PASS: inert HTML conversion and entity/resource exclusion")

        // AdaptiveVad Balanced Tier checks
        do {
            let sr = 16_000
            let step = 320 // 20 ms
            func feedFrames(_ vad: AdaptiveVad, startSample: inout Int, count: Int, rms: Double) -> [VadSegment] {
                var out: [VadSegment] = []
                for _ in 0..<count {
                    if let s = vad.feed(frameRms: rms, frameStartSample: startSample, frameEndSample: startSample + step) {
                        out.append(s)
                    }
                    startSample += step
                }
                return out
            }

            // 1. Transient (<260ms) noise burst ignored on silence
            let v1 = AdaptiveVad(sampleRate: sr)
            var pos1 = 0
            try require(feedFrames(v1, startSample: &pos1, count: 5, rms: 0.003).isEmpty, "calibration silence")
            try require(feedFrames(v1, startSample: &pos1, count: 8, rms: 0.08).isEmpty, "160ms burst must not emit")
            try require(feedFrames(v1, startSample: &pos1, count: 70, rms: 0.003).isEmpty, "1400ms silence after short burst must discard it")

            // 2. Short utterance (<2.5s) requires 1200ms pause (not 800ms)
            let v2 = AdaptiveVad(sampleRate: sr)
            var pos2 = 0
            _ = feedFrames(v2, startSample: &pos2, count: 4, rms: 0.003)
            _ = feedFrames(v2, startSample: &pos2, count: 50, rms: 0.08) // 1.0s speech
            try require(feedFrames(v2, startSample: &pos2, count: 45, rms: 0.003).isEmpty, "900ms pause on 1s utterance must wait until 1200ms")
            let segs2 = feedFrames(v2, startSample: &pos2, count: 20, rms: 0.003)
            try require(segs2.count == 1 && segs2[0].speechMs == 1000, "1200ms pause emits short utterance with contiguous post-pad")
            try require(segs2[0].startFrame == 0 && segs2[0].endFrame == 4 * step + 50 * step + Int(0.32 * Double(sr)), "contiguous padding bounds")

            // 3. Medium utterance (2.5-15s) splits at 800ms; long utterance (>=15s) splits at 400ms; 24s hard cap
            let v3 = AdaptiveVad(sampleRate: sr)
            var pos3 = 0
            _ = feedFrames(v3, startSample: &pos3, count: 4, rms: 0.003)
            _ = feedFrames(v3, startSample: &pos3, count: 200, rms: 0.08) // 4.0s speech
            try require(feedFrames(v3, startSample: &pos3, count: 35, rms: 0.003).isEmpty, "700ms silence on 4s utterance waits for 800ms")
            let segs3 = feedFrames(v3, startSample: &pos3, count: 10, rms: 0.003)
            try require(segs3.count == 1, "medium utterance splits at 800ms")

            let v4 = AdaptiveVad(sampleRate: sr)
            var pos4 = 0
            _ = feedFrames(v4, startSample: &pos4, count: 4, rms: 0.003)
            _ = feedFrames(v4, startSample: &pos4, count: 800, rms: 0.08) // 16.0s speech
            let segs4 = feedFrames(v4, startSample: &pos4, count: 22, rms: 0.003) // 440ms pause >= 400ms
            try require(segs4.count == 1, "long >=15s utterance splits at 400ms")

            let v5 = AdaptiveVad(sampleRate: sr)
            var pos5 = 0
            _ = feedFrames(v5, startSample: &pos5, count: 4, rms: 0.003)
            let segs5 = feedFrames(v5, startSample: &pos5, count: 1250, rms: 0.08) // 25s continuous speech
            try require(segs5.count == 1 && segs5[0].endFrame - segs5[0].startFrame == 24 * sr, "24s hard cap splits cleanly")

            // 4. Quiet fallback when emittedCount == 0
            let v6 = AdaptiveVad(sampleRate: sr)
            var pos6 = 0
            _ = feedFrames(v6, startSample: &pos6, count: 20, rms: 0.002)
            let fallback = v6.finish(totalFrames: pos6)
            try require(fallback == VadSegment(startFrame: 0, endFrame: pos6, speechMs: 400), "zero-emitted finish falls back to full clip")

            // 5. Quiet mic speech (0.0045 tapering to 0.003) must stay intact without mid-sentence dropout
            let v7 = AdaptiveVad(sampleRate: sr)
            var pos7 = 0
            _ = feedFrames(v7, startSample: &pos7, count: 5, rms: 0.0008)
            var quietOut = feedFrames(v7, startSample: &pos7, count: 40, rms: 0.0045)
            quietOut.append(contentsOf: feedFrames(v7, startSample: &pos7, count: 30, rms: 0.0030))
            quietOut.append(contentsOf: feedFrames(v7, startSample: &pos7, count: 25, rms: 0.0042))
            try require(quietOut.isEmpty, "quiet MacBook Pro speech must not split prematurely mid-sentence")
            let quietFinish = v7.finish(totalFrames: pos7)
            try require(quietFinish?.startFrame == 0 && quietFinish?.endFrame == pos7, "quiet speech flushes whole clip intact")

            // 6. Contiguous zero-drop split across pause + soft short tail (<260ms), vs silent tail
            let v8 = AdaptiveVad(sampleRate: sr)
            var pos8 = 0
            var all8: [VadSegment] = []
            all8.append(contentsOf: feedFrames(v8, startSample: &pos8, count: 10, rms: 0.0008))
            all8.append(contentsOf: feedFrames(v8, startSample: &pos8, count: 50, rms: 0.005)) // 1.0s speech
            all8.append(contentsOf: feedFrames(v8, startSample: &pos8, count: 65, rms: 0.0008)) // 1.3s pause -> seg 0
            all8.append(contentsOf: feedFrames(v8, startSample: &pos8, count: 6, rms: 0.005)) // 120ms soft short tail (<260ms)
            if let tail8 = v8.finish(totalFrames: pos8) {
                all8.append(tail8)
            }
            try require(all8.count == 2, "contiguous split plus soft short tail emits two segments")
            try require(all8[0].startFrame == 0 && all8[1].startFrame == all8[0].endFrame && all8[1].endFrame == pos8,
                        "zero dropped frames across contiguous segments and short tail")

            let v9 = AdaptiveVad(sampleRate: sr)
            var pos9 = 0
            var emitted9: [VadSegment] = []
            emitted9.append(contentsOf: feedFrames(v9, startSample: &pos9, count: 5, rms: 0.0007))
            emitted9.append(contentsOf: feedFrames(v9, startSample: &pos9, count: 50, rms: 0.008))
            emitted9.append(contentsOf: feedFrames(v9, startSample: &pos9, count: 65, rms: 0.0007))
            emitted9.append(contentsOf: feedFrames(v9, startSample: &pos9, count: 20, rms: 0.0006))
            try require(emitted9.count == 1 && v9.finish(totalFrames: pos9) == nil, "dead-silence tail after pause returns nil")

            print("PASS: AdaptiveVad balanced thresholds, contiguous split, quiet tracking and tail flush")
        }

        do {
            // 7. LinearResampler16k & AdaptiveVad.hasActiveSpeech
            var resampler48 = LinearResampler16k(inputSampleRate: 48000)
            let ramp48 = (0..<4800).map { Float($0) / 4800.0 }
            let out48A = resampler48.process(Array(ramp48[..<2400]))
            let out48B = resampler48.process(Array(ramp48[2400...]))
            try require(out48A.count + out48B.count == 1600, "48kHz -> 16kHz exact 3:1 output sample count")
            try require(abs((out48B[0] - out48A.last!) - (3.0 / 4800.0)) < 0.0005, "48kHz chunk boundary preserves continuous slope")
            try require(abs(out48B[0] - (0.5 - Float(15) / 4800.0)) < 0.001, "48kHz chunk boundary reflects exact 15-sample FIR group delay")

            // Anti-aliasing check: 12 kHz tone at 48 kHz must be attenuated >40 dB; 1 kHz tone preserved
            var aliasTest = LinearResampler16k(inputSampleRate: 48000)
            let high48 = (0..<4800).map { sinf(2.0 * Float.pi * 12000.0 * Float($0) / 48000.0) }
            let highOut = aliasTest.process(Array(high48[..<2400])) + aliasTest.process(Array(high48[2400...]))
            let highSteady = Array(highOut.dropFirst(40))
            let highRms = sqrt(highSteady.reduce(0.0) { $0 + Double($1 * $1) } / Double(highSteady.count))
            try require(highRms < 0.01, "12 kHz tone above Nyquist must be attenuated (<0.01 RMS), got \(highRms)")

            aliasTest.reset()
            let pass48 = (0..<4800).map { sinf(2.0 * Float.pi * 1000.0 * Float($0) / 48000.0) }
            let passOut = aliasTest.process(Array(pass48[..<2400])) + aliasTest.process(Array(pass48[2400...]))
            let passSteady = Array(passOut.dropFirst(40))
            let passRms = sqrt(passSteady.reduce(0.0) { $0 + Double($1 * $1) } / Double(passSteady.count))
            let expectedSineRms = 1.0 / sqrt(2.0)
            try require((expectedSineRms * 0.95 ... expectedSineRms * 1.05).contains(passRms), "1 kHz passband tone RMS must be preserved, got \(passRms)")

            var resampler441 = LinearResampler16k(inputSampleRate: 44100)
            let sig441 = (0..<4410).map { sin(Float($0) * 0.01) }
            let out441 = resampler441.process(Array(sig441[..<1024])) + resampler441.process(Array(sig441[1024...]))
            try require((1598...1601).contains(out441.count), "44.1kHz -> 16kHz expected sample count")

            let vad = AdaptiveVad(sampleRate: 16000)
            try require(!vad.hasActiveSpeech, "idle VAD starts inactive")
            _ = vad.feed(frameRms: 0.0007, frameStartSample: 0, frameEndSample: 320)
            try require(!vad.hasActiveSpeech, "silence does not activate speech preview")
            _ = vad.feed(frameRms: 0.02, frameStartSample: 320, frameEndSample: 640)
            try require(vad.hasActiveSpeech, "speech onset activates speech preview")

            var alloc48 = LinearResampler16k(inputSampleRate: 48000)
            var scratch48 = LinearResampler16k(inputSampleRate: 48000)
            var scratchOut: [Float] = []
            let chunks48 = [Array(pass48[..<1024]), Array(pass48[1024..<2777]), Array(pass48[2777...])]
            for chunk in chunks48 {
                let expected = alloc48.process(chunk)
                chunk.withUnsafeBufferPointer { buf in
                    scratch48.process(buf.baseAddress!, count: buf.count, stride: 1, into: &scratchOut)
                }
                try require(scratchOut == expected, "LinearResampler16k into: output must match process(_:) at 48 kHz")
            }

            let pass8 = (0..<1600).map { sinf(2.0 * Float.pi * 1000.0 * Float($0) / 8000.0) }
            var alloc8 = LinearResampler16k(inputSampleRate: 8000)
            var scratch8 = LinearResampler16k(inputSampleRate: 8000)
            for chunk in [Array(pass8[..<512]), Array(pass8[512...])] {
                let expected = alloc8.process(chunk)
                chunk.withUnsafeBufferPointer { buf in
                    scratch8.process(buf.baseAddress!, count: buf.count, stride: 1, into: &scratchOut)
                }
                try require(scratchOut == expected, "LinearResampler16k into: output must match process(_:) at 8 kHz")
            }

            print("PASS: LinearResampler16k and AdaptiveVad.hasActiveSpeech")
        }

        do {
            // 7b. AudioHighPassFilter (80 Hz 2nd-order Butterworth)
            var dcFilter = AudioHighPassFilter(sampleRate: 16000, cutoffHz: 80)
            let dcInput = [Float](repeating: 0.3, count: 8000) // 0.5 s
            let dcOut = dcFilter.process(dcInput)
            let dcTailMax = dcOut.suffix(1600).map { abs($0) }.max() ?? 1.0
            try require(dcTailMax < 0.001, "80 Hz HPF must reject DC offset (<0.001), got \(dcTailMax)")

            var rumbleFilter = AudioHighPassFilter(sampleRate: 16000, cutoffHz: 80)
            let rumbleIn = (0..<16000).map { sinf(2.0 * Float.pi * 20.0 * Float($0) / 16000.0) }
            let rumbleOut = rumbleFilter.process(rumbleIn)
            let rumbleTail = Array(rumbleOut.suffix(8000))
            let rumbleRms = sqrt(rumbleTail.reduce(0.0) { $0 + Double($1 * $1) } / Double(rumbleTail.count))
            try require(rumbleRms < (1.0 / sqrt(2.0)) * 0.1, "20 Hz rumble must be attenuated >20 dB, got RMS \(rumbleRms)")

            var cutoffFilter = AudioHighPassFilter(sampleRate: 16000, cutoffHz: 80)
            let cutoffIn = (0..<16000).map { sinf(2.0 * Float.pi * 80.0 * Float($0) / 16000.0) }
            let cutoffOut = cutoffFilter.process(cutoffIn)
            let cutoffTail = Array(cutoffOut.suffix(8000))
            let cutoffGain = sqrt(cutoffTail.reduce(0.0) { $0 + Double($1 * $1) } / Double(cutoffTail.count)) / (1.0 / sqrt(2.0))
            try require((0.66...0.75).contains(cutoffGain), "80 Hz cutoff gain must be ~0.707 (-3 dB), got \(cutoffGain)")

            var passFilter = AudioHighPassFilter(sampleRate: 16000, cutoffHz: 80)
            let passIn = (0..<16000).map { sinf(2.0 * Float.pi * 1000.0 * Float($0) / 16000.0) }
            let passOut = passFilter.process(passIn)
            let passTail = Array(passOut.suffix(8000))
            let passGain = sqrt(passTail.reduce(0.0) { $0 + Double($1 * $1) } / Double(passTail.count)) / (1.0 / sqrt(2.0))
            try require((0.98...1.02).contains(passGain), "1 kHz speech passband gain must stay unity, got \(passGain)")

            // Streaming chunked call must match single-shot output, and reset() must reproduce identical output.
            var chunkFilter = AudioHighPassFilter(sampleRate: 16000, cutoffHz: 80)
            let mixed = (0..<2048).map { i in
                0.2 + 0.3 * sinf(2.0 * Float.pi * 30.0 * Float(i) / 16000.0) + 0.25 * sinf(2.0 * Float.pi * 1000.0 * Float(i) / 16000.0)
            }
            let chunkA = chunkFilter.process(Array(mixed[..<600]))
            let chunkB = chunkFilter.process(Array(mixed[600...]))
            chunkFilter.reset()
            let singleShot = chunkFilter.process(mixed)
            try require(chunkA + chunkB == singleShot, "chunked AudioHighPassFilter output must equal single-shot after reset")

            // Non-finite inputs must be sanitized to 0 without poisoning recursive biquad state.
            var nonFiniteFilter = AudioHighPassFilter(sampleRate: 16000, cutoffHz: 80)
            let poisoned = nonFiniteFilter.process([Float.nan, Float.infinity, -Float.infinity] + passIn)
            try require(poisoned.allSatisfy { $0.isFinite }, "AudioHighPassFilter output must remain finite after NaN/Inf")
            let poisonedTail = Array(poisoned.suffix(8000))
            let poisonedGain = sqrt(poisonedTail.reduce(0.0) { $0 + Double($1 * $1) } / Double(poisonedTail.count)) / (1.0 / sqrt(2.0))
            try require((0.98...1.02).contains(poisonedGain), "1 kHz steady-state gain after NaN/Inf must recover, got \(poisonedGain)")

            print("PASS: AudioHighPassFilter DC, 20 Hz, 80 Hz -3 dB, 1 kHz passband, and streaming parity")
        }

        do {
            // 8. CorrectionDiff normalization, safe-boundary containment, and shared contract cases
            let diffData = try Data(contentsOf: contractsDir.appendingPathComponent("correction-diff-cases.json"))
            struct DiffContract: Decodable {
                struct Case: Decodable { let name: String; let original: String; let draft: String; let substantive: Bool }
                let cases: [Case]
            }
            let diffContract = try JSONDecoder().decode(DiffContract.self, from: diffData)
            try require(diffContract.cases.count >= 10, "contracts/correction-diff-cases.json must hold cases")
            for item in diffContract.cases {
                try require(CorrectionDiff.hasSubstantiveChange(original: item.original, draft: item.draft) == item.substantive, "Contract CorrectionDiff case failed: \(item.name)")
            }

            print("PASS: CorrectionDiff normalization, substantive edit guards, and shared contract")
        }

        print("core checks passed")
    }
}
