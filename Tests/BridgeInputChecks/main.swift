import AVFoundation
import Foundation
import YanmoCore
import YanmoNative

@main
struct BridgeInputChecks {
    static func main() throws {
        if CommandLine.arguments.contains("--worker") {
            let reading = DispatchSemaphore(value: 0)
            Thread.detachNewThread { BridgeInput.readLines { _ in reading.signal() } }
            guard reading.wait(timeout: .now() + 2) == .success else { exit(2) }
            // Let the reader wait for the next command, as it does in the app.
            Thread.sleep(forTimeInterval: 0.05)
            let html = "<html><body><p><strong>Fixture</strong> selection.</p></body></html>"
            let markdown = SelectionMarkdown.fromCopiedText("Fixture selection.", html: html)
            guard markdown.contains("**Fixture**") else { exit(3) }
            FileHandle.standardOutput.write(Data("converted\n".utf8))
            return
        }

        if CommandLine.arguments.contains("--echo") {
            BridgeInput.readLines { FileHandle.standardOutput.write(Data(($0 + "\n").utf8)) }
            return
        }

        let child = Process(), input = Pipe(), output = Pipe()
        child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        child.arguments = ["--worker"]
        child.standardInput = input; child.standardOutput = output
        let finished = DispatchSemaphore(value: 0)
        child.terminationHandler = { _ in finished.signal() }
        try child.run()
        input.fileHandleForWriting.write(Data("start\n".utf8))
        // Keep stdin open: a request/reply bridge must not need EOF to parse HTML.
        guard finished.wait(timeout: .now() + 3) == .success else {
            child.terminate(); child.waitUntilExit()
            print("FAIL: HTML selection conversion stalled while the command reader waited on open stdin")
            exit(1)
        }
        let result = String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)
        guard child.terminationStatus == 0, result == "converted\n" else {
            print("FAIL: HTML selection conversion failed (exit \(child.terminationStatus))")
            exit(1)
        }
        print("PASS: HTML selection conversion completes while the bridge waits for its next command")

        let echo = Process(), fragmented = Pipe(), echoed = Pipe()
        echo.executableURL = child.executableURL; echo.arguments = ["--echo"]
        echo.standardInput = fragmented; echo.standardOutput = echoed
        let echoedResult = DispatchSemaphore(value: 0)
        echo.terminationHandler = { _ in echoedResult.signal() }
        try echo.run()
        let first = Data("{\"text\":\"中文选区\"}\n".utf8)
        // Split inside a Chinese character, then send multiple commands in one read.
        fragmented.fileHandleForWriting.write(first.prefix(11))
        Thread.sleep(forTimeInterval: 0.02)
        fragmented.fileHandleForWriting.write(first.dropFirst(11) + Data("{}\n{\"last\":true}".utf8))
        try fragmented.fileHandleForWriting.close()
        guard echoedResult.wait(timeout: .now() + 3) == .success else {
            echo.terminate(); echo.waitUntilExit(); print("FAIL: command framing stalled"); exit(1)
        }
        let commands = String(data: echoed.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)
        guard echo.terminationStatus == 0, commands == "{\"text\":\"中文选区\"}\n{}\n{\"last\":true}\n" else {
            print("FAIL: fragmented UTF-8 or EOF command was lost"); exit(1)
        }
        print("PASS: fragmented UTF-8, batched commands and a final command without newline survive pipe reads")

        // Verify 48kHz stereo PCM WAV -> 16kHz mono FLAC archival produces a valid playable FLAC file.
        let tempDir = FileManager.default.temporaryDirectory
        let wavURL = tempDir.appendingPathComponent("yanmo-check-\(UUID().uuidString).wav")
        let flacURL = tempDir.appendingPathComponent("yanmo-check-\(UUID().uuidString).flac")
        defer {
            try? FileManager.default.removeItem(at: wavURL)
            try? FileManager.default.removeItem(at: flacURL)
        }
        let stereoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, channels: 2, interleaved: false)!
        do {
            let wavFile = try AVAudioFile(forWriting: wavURL, settings: stereoFormat.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
            let frames: AVAudioFrameCount = 24000
            let buffer = AVAudioPCMBuffer(pcmFormat: stereoFormat, frameCapacity: frames)!
            buffer.frameLength = frames
            for i in 0..<Int(frames) {
                let sample = sin(Float(i) * 0.04) * 0.25
                buffer.floatChannelData![0][i] = sample
                buffer.floatChannelData![1][i] = sample
            }
            try wavFile.write(from: buffer)
        }
        let flacData = try AudioArchiver.encodeFLAC(from: wavURL)
        guard flacData.prefix(4) == Data("fLaC".utf8) else {
            print("FAIL: encoded archive does not start with fLaC magic")
            exit(1)
        }
        try flacData.write(to: flacURL, options: .atomic)
        let decoded = try AVAudioFile(forReading: flacURL)
        guard decoded.fileFormat.sampleRate == 16000, decoded.fileFormat.channelCount == 1, decoded.length > 7000 else {
            print("FAIL: decoded FLAC metadata invalid: rate=\(decoded.fileFormat.sampleRate), ch=\(decoded.fileFormat.channelCount), len=\(decoded.length)")
            exit(1)
        }
        let wavBytes = try Data(contentsOf: wavURL)
        let flacFromMemory = try AudioArchiver.encodeFLAC(wavData: wavBytes)
        guard flacFromMemory.prefix(4) == Data("fLaC".utf8) else {
            print("FAIL: in-memory encoded FLAC does not start with fLaC magic")
            exit(1)
        }
        try flacFromMemory.write(to: flacURL, options: .atomic)
        let decodedMem = try AVAudioFile(forReading: flacURL)
        guard decodedMem.fileFormat.sampleRate == 16000, decodedMem.fileFormat.channelCount == 1, decodedMem.length == decoded.length else {
            print("FAIL: in-memory decoded FLAC mismatch: len=\(decodedMem.length) expected=\(decoded.length)")
            exit(1)
        }
        print("PASS: AudioArchiver encodes 48kHz stereo WAV (file & memory) into valid 16kHz mono FLAC (\(flacData.count) / \(flacFromMemory.count) bytes)")

        // Verify WAVCapture downmixes right-channel-only 48 kHz stereo input, resamples to 16 kHz mono Float32,
        // strips DC + 25 Hz rumble via 80 Hz HPF, activates VAD preview, and archives cleanly to FLAC.
        final class PreviewCounter: @unchecked Sendable {
            private let lock = NSLock()
            private var bytes = 0
            func add(_ count: Int) { lock.withLock { bytes += count } }
            var total: Int { lock.withLock { bytes } }
        }
        let previewCounter = PreviewCounter()
        let capture = try WAVCapture(
            format: stereoFormat,
            onSegment: { _, _, _ in },
            onPreviewChunk: { pcm, _ in
                previewCounter.add(pcm.count)
            }
        )
        let totalStereoFrames = 28_800 // 0.6 s @ 48 kHz
        let stepFrames = 1024
        var cursor = 0
        while cursor < totalStereoFrames {
            let chunkLen = min(stepFrames, totalStereoFrames - cursor)
            let buf = AVAudioPCMBuffer(pcmFormat: stereoFormat, frameCapacity: AVAudioFrameCount(chunkLen))!
            buf.frameLength = AVAudioFrameCount(chunkLen)
            let ch0 = buf.floatChannelData![0]
            let ch1 = buf.floatChannelData![1]
            for i in 0..<chunkLen {
                let sampleIndex = cursor + i
                let t = Float(sampleIndex) / 48000.0
                ch0[i] = 0.0
                ch1[i] = 0.20 + 0.30 * sin(2.0 * Float.pi * 25.0 * t) + 0.25 * sin(2.0 * Float.pi * 1000.0 * t)
            }
            capture.append(buf)
            cursor += chunkLen
        }
        let recorded = try capture.finish()
        let totalPreviewBytes = previewCounter.total + (recorded.tailPreviewPcm16?.count ?? 0)
        guard totalPreviewBytes > 0 else {
            print("FAIL: right-channel-only stereo input did not produce preview PCM16 audio")
            exit(1)
        }
        let wav = recorded.data
        func wavU16(_ offset: Int) -> UInt16 {
            UInt16(wav[offset]) | (UInt16(wav[offset + 1]) << 8)
        }
        func wavU32(_ offset: Int) -> UInt32 {
            UInt32(wav[offset]) | (UInt32(wav[offset + 1]) << 8)
                | (UInt32(wav[offset + 2]) << 16) | (UInt32(wav[offset + 3]) << 24)
        }
        guard wav.count > 58,
              String(data: wav[0..<4], encoding: .ascii) == "RIFF",
              String(data: wav[8..<12], encoding: .ascii) == "WAVE",
              wavU16(20) == 3,
              wavU16(22) == 1,
              wavU32(24) == 16000,
              wavU16(34) == 32,
              String(data: wav[50..<54], encoding: .ascii) == "data" else {
            print("FAIL: WAVCapture output header is not 16 kHz mono Float32 WAV")
            exit(1)
        }
        let pcmByteCount = Int(wavU32(54))
        let outSampleCount = pcmByteCount / MemoryLayout<Float>.size
        guard abs(outSampleCount - 9600) <= 32, abs(recorded.seconds - 0.6) < 0.02 else {
            print("FAIL: unexpected WAVCapture 16 kHz output length: samples=\(outSampleCount), seconds=\(recorded.seconds)")
            exit(1)
        }
        var tailSamples: [Float] = []
        let tailCount = min(3200, outSampleCount)
        let tailOffset = 58 + (outSampleCount - tailCount) * MemoryLayout<Float>.size
        for i in 0..<tailCount {
            let bits = wavU32(tailOffset + i * 4)
            tailSamples.append(Float(bitPattern: bits))
        }
        let tailDc = abs(tailSamples.reduce(0.0) { $0 + Double($1) } / Double(tailSamples.count))
        let tailRms = sqrt(tailSamples.reduce(0.0) { $0 + Double($1 * $1) } / Double(tailSamples.count))
        let expectedToneRms = 0.125 / sqrt(2.0) // 0.25 amplitude / 2 channels / sqrt(2)
        guard tailDc < 0.005, (expectedToneRms * 0.85 ... expectedToneRms * 1.15).contains(tailRms) else {
            print("FAIL: WAVCapture HPF/downmix steady-state invalid: dc=\(tailDc), rms=\(tailRms), expected=\(expectedToneRms)")
            exit(1)
        }
        let capturedFlac = try AudioArchiver.encodeFLAC(wavData: wav)
        guard capturedFlac.prefix(4) == Data("fLaC".utf8) else {
            print("FAIL: WAVCapture output failed FLAC archival")
            exit(1)
        }
        print("PASS: WAVCapture downmixes stereo right-channel input to 16 kHz mono Float32 WAV with 80 Hz HPF & FLAC archival")

        func decodeAudioTailStats(from url: URL, tailSamples: Int = 3200) throws -> (rate: Double, channels: AVAudioChannelCount, frames: Int, dc: Double, rms: Double) {
            let audioFile = try AVAudioFile(forReading: url)
            let totalFrames = Int(audioFile.length)
            let buf = AVAudioPCMBuffer(pcmFormat: audioFile.processingFormat, frameCapacity: AVAudioFrameCount(max(1, totalFrames)))!
            if totalFrames > 0 {
                try audioFile.read(into: buf)
            }
            let count = Int(buf.frameLength)
            let start = max(0, count - tailSamples)
            let used = max(1, count - start)
            let ptr = buf.floatChannelData![0]
            var sum = 0.0
            var sq = 0.0
            for i in start..<count {
                let s = Double(ptr[i])
                sum += s
                sq += s * s
            }
            return (
                audioFile.fileFormat.sampleRate,
                audioFile.fileFormat.channelCount,
                count,
                abs(sum / Double(used)),
                sqrt(sq / Double(used))
            )
        }

        // Verify right-channel-only stereo WAV (with DC + 25 Hz rumble + 1 kHz tone) preserves signal in AudioArchiver FLAC & normalizeImportWAV.
        let rightOnlyWavURL = tempDir.appendingPathComponent("yanmo-right-only-\(UUID().uuidString).wav")
        let importedStereoURL = tempDir.appendingPathComponent("yanmo-import-stereo-\(UUID().uuidString).wav")
        let flacStereoCheckURL = tempDir.appendingPathComponent("yanmo-flac-stereo-\(UUID().uuidString).flac")
        defer {
            try? FileManager.default.removeItem(at: rightOnlyWavURL)
            try? FileManager.default.removeItem(at: importedStereoURL)
            try? FileManager.default.removeItem(at: flacStereoCheckURL)
        }
        do {
            let wavFile = try AVAudioFile(forWriting: rightOnlyWavURL, settings: stereoFormat.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
            let frames: AVAudioFrameCount = 28_800
            let buf = AVAudioPCMBuffer(pcmFormat: stereoFormat, frameCapacity: frames)!
            buf.frameLength = frames
            let ch0 = buf.floatChannelData![0]
            let ch1 = buf.floatChannelData![1]
            for i in 0..<Int(frames) {
                let t = Float(i) / 48000.0
                ch0[i] = 0.0
                ch1[i] = 0.20 + 0.30 * sin(2.0 * Float.pi * 25.0 * t) + 0.25 * sin(2.0 * Float.pi * 1000.0 * t)
            }
            try wavFile.write(from: buf)
        }
        let stereoFileFlac = try AudioArchiver.encodeFLAC(from: rightOnlyWavURL)
        try stereoFileFlac.write(to: flacStereoCheckURL, options: .atomic)
        let stereoFileStats = try decodeAudioTailStats(from: flacStereoCheckURL)
        guard stereoFileStats.rate == 16000, stereoFileStats.channels == 1, stereoFileStats.rms > 0.05 else {
            print("FAIL: right-channel-only stereo FLAC from file lost audio: \(stereoFileStats)")
            exit(1)
        }
        let stereoMemFlac = try AudioArchiver.encodeFLAC(wavData: Data(contentsOf: rightOnlyWavURL))
        try stereoMemFlac.write(to: flacStereoCheckURL, options: .atomic)
        let stereoMemStats = try decodeAudioTailStats(from: flacStereoCheckURL)
        guard stereoMemStats.rate == 16000, stereoMemStats.channels == 1, stereoMemStats.rms > 0.05 else {
            print("FAIL: right-channel-only stereo FLAC from memory lost audio: \(stereoMemStats)")
            exit(1)
        }
        try AudioArchiver.normalizeImportWAV(from: rightOnlyWavURL, to: importedStereoURL)
        let importStereoStats = try decodeAudioTailStats(from: importedStereoURL)
        guard importStereoStats.rate == 16000, importStereoStats.channels == 1,
              importStereoStats.dc < 0.005,
              (expectedToneRms * 0.85 ... expectedToneRms * 1.15).contains(importStereoStats.rms) else {
            print("FAIL: normalizeImportWAV dropped right channel or failed HPF: \(importStereoStats)")
            exit(1)
        }
        print("PASS: Stereo right-channel-only downmix preserved in FLAC archival and normalizeImportWAV with 80 Hz HPF")

        // Verify 4-channel DiscreteInOrder WAV preserves ch2 signal across FLAC archival (file & memory) and normalizeImportWAV.
        let quadLayout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 4)!
        let quadFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, interleaved: false, channelLayout: quadLayout)
        let quadWavURL = tempDir.appendingPathComponent("yanmo-quad-\(UUID().uuidString).wav")
        let importedQuadURL = tempDir.appendingPathComponent("yanmo-import-quad-\(UUID().uuidString).wav")
        let flacQuadCheckURL = tempDir.appendingPathComponent("yanmo-flac-quad-\(UUID().uuidString).flac")
        defer {
            try? FileManager.default.removeItem(at: quadWavURL)
            try? FileManager.default.removeItem(at: importedQuadURL)
            try? FileManager.default.removeItem(at: flacQuadCheckURL)
        }
        do {
            let wavFile = try AVAudioFile(forWriting: quadWavURL, settings: quadFormat.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
            let frames: AVAudioFrameCount = 24_000
            let buf = AVAudioPCMBuffer(pcmFormat: quadFormat, frameCapacity: frames)!
            buf.frameLength = frames
            for ch in 0..<4 {
                let ptr = buf.floatChannelData![ch]
                for i in 0..<Int(frames) {
                    if ch == 2 {
                        let t = Float(i) / 48000.0
                        ptr[i] = 0.40 * sin(2.0 * Float.pi * 1000.0 * t)
                    } else {
                        ptr[i] = 0.0
                    }
                }
            }
            try wavFile.write(from: buf)
        }
        let expectedQuadRms = 0.10 / sqrt(2.0) // 0.40 / 4 channels / sqrt(2)
        let quadFileFlac = try AudioArchiver.encodeFLAC(from: quadWavURL)
        try quadFileFlac.write(to: flacQuadCheckURL, options: .atomic)
        let quadFileStats = try decodeAudioTailStats(from: flacQuadCheckURL)
        guard quadFileStats.rate == 16000, quadFileStats.channels == 1,
              (expectedQuadRms * 0.85 ... expectedQuadRms * 1.15).contains(quadFileStats.rms) else {
            print("FAIL: 4-channel DiscreteInOrder FLAC from file silenced or mismatched: \(quadFileStats)")
            exit(1)
        }
        let quadMemFlac = try AudioArchiver.encodeFLAC(wavData: Data(contentsOf: quadWavURL))
        try quadMemFlac.write(to: flacQuadCheckURL, options: .atomic)
        let quadMemStats = try decodeAudioTailStats(from: flacQuadCheckURL)
        guard quadMemStats.rate == 16000, quadMemStats.channels == 1,
              (expectedQuadRms * 0.85 ... expectedQuadRms * 1.15).contains(quadMemStats.rms) else {
            print("FAIL: 4-channel DiscreteInOrder FLAC from memory silenced or mismatched: \(quadMemStats)")
            exit(1)
        }
        try AudioArchiver.normalizeImportWAV(from: quadWavURL, to: importedQuadURL)
        let importQuadStats = try decodeAudioTailStats(from: importedQuadURL)
        guard importQuadStats.rate == 16000, importQuadStats.channels == 1,
              (expectedQuadRms * 0.85 ... expectedQuadRms * 1.15).contains(importQuadStats.rms) else {
            print("FAIL: 4-channel DiscreteInOrder normalizeImportWAV silenced or mismatched: \(importQuadStats)")
            exit(1)
        }
        print("PASS: 4-channel DiscreteInOrder WAV preserves channel 2 signal across FLAC archival and normalizeImportWAV")

        // Verify 8 kHz HFP multi-VAD-frame 24 s hard-cap split preserves exact preview continuity without drop or duplication,
        // and emits segment callbacks strictly before finish() returns.
        final class StreamSplitRecorder: @unchecked Sendable {
            private let lock = NSLock()
            var finishReturned = false
            var segments: [(index: Int, wavBytes: Int, tailPcmBytes: Int, beforeFinish: Bool)] = []
            var previewBytes: [Int: Int] = [:]

            func recordSegment(index: Int, wavBytes: Int, tailPcmBytes: Int) {
                lock.withLock {
                    segments.append((index, wavBytes, tailPcmBytes, !finishReturned))
                }
            }

            func recordPreview(segmentIndex: Int, pcmBytes: Int) {
                lock.withLock {
                    previewBytes[segmentIndex, default: 0] += pcmBytes
                }
            }

            func markFinishReturned() {
                lock.withLock { finishReturned = true }
            }

            func snapshot() -> (segments: [(index: Int, wavBytes: Int, tailPcmBytes: Int, beforeFinish: Bool)], previewBytes: [Int: Int]) {
                lock.withLock { (segments: segments, previewBytes: previewBytes) }
            }
        }
        let hfpFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 8000, channels: 1, interleaved: false)!
        let splitRecorder = StreamSplitRecorder()
        let hfpCapture = try WAVCapture(
            format: hfpFormat,
            onSegment: { wav, idx, tailPcm in
                splitRecorder.recordSegment(index: idx, wavBytes: wav.count, tailPcmBytes: tailPcm?.count ?? 0)
            },
            onPreviewChunk: { pcm, idx in
                splitRecorder.recordPreview(segmentIndex: idx, pcmBytes: pcm.count)
            }
        )
        let totalHfpFrames = 200_000 // 25 s @ 8 kHz -> ~400,000 samples @ 16 kHz
        var hfpCursor = 0
        while hfpCursor < totalHfpFrames {
            let chunkLen = min(1024, totalHfpFrames - hfpCursor)
            let buf = AVAudioPCMBuffer(pcmFormat: hfpFormat, frameCapacity: AVAudioFrameCount(chunkLen))!
            buf.frameLength = AVAudioFrameCount(chunkLen)
            let ptr = buf.floatChannelData![0]
            for i in 0..<chunkLen {
                let t = Float(hfpCursor + i) / 8000.0
                ptr[i] = 0.30 * sin(2.0 * Float.pi * 1000.0 * t)
            }
            hfpCapture.append(buf)
            hfpCursor += chunkLen
        }
        let hfpRecorded = try hfpCapture.finish()
        splitRecorder.markFinishReturned()
        let splitSnap = splitRecorder.snapshot()
        guard hfpRecorded.emittedSegments == 1, splitSnap.segments.count == 1, splitSnap.segments[0].beforeFinish else {
            print("FAIL: 8 kHz HFP 25 s capture did not emit exactly 1 segment before finish() returned: \(splitSnap)")
            exit(1)
        }
        let seg0TotalPreviewBytes = (splitSnap.previewBytes[0] ?? 0) + splitSnap.segments[0].tailPcmBytes
        let seg1TotalPreviewBytes = (splitSnap.previewBytes[1] ?? 0) + (hfpRecorded.tailPreviewPcm16?.count ?? 0)
        let totalRecordedPcm16Bytes = (hfpRecorded.data.count - 58) / 2
        let expectedSeg0Bytes = 24 * 16_000 * 2
        let expectedSeg1Bytes = totalRecordedPcm16Bytes - expectedSeg0Bytes
        guard seg0TotalPreviewBytes == expectedSeg0Bytes,
              seg1TotalPreviewBytes == expectedSeg1Bytes else {
            print("FAIL: 8 kHz HFP multi-VAD-frame preview byte mismatch: seg0=\(seg0TotalPreviewBytes) (exp \(expectedSeg0Bytes)), seg1=\(seg1TotalPreviewBytes) (exp \(expectedSeg1Bytes))")
            exit(1)
        }
        print("PASS: 8 kHz HFP multi-VAD-frame 24 s split preserves zero-drop/zero-dup preview continuity")

        // Verify fail() cancels pending/subsequent callbacks and causes finish() to throw.
        let failCounter = PreviewCounter()
        let failingCapture = try WAVCapture(
            format: hfpFormat,
            onSegment: { _, _, _ in failCounter.add(1) },
            onPreviewChunk: { _, _ in failCounter.add(1) }
        )
        let failBuf = AVAudioPCMBuffer(pcmFormat: hfpFormat, frameCapacity: 4096)!
        failBuf.frameLength = 4096
        for i in 0..<4096 {
            failBuf.floatChannelData![0][i] = 0.3 * sin(Float(i) * 0.5)
        }
        failingCapture.append(failBuf)
        failingCapture.fail("simulated disconnect")
        let countAtFail = failCounter.total
        failingCapture.append(failBuf)
        var didThrowOnFail = false
        do {
            _ = try failingCapture.finish()
        } catch {
            didThrowOnFail = true
        }
        guard didThrowOnFail, failCounter.total == countAtFail else {
            print("FAIL: WAVCapture.fail() did not throw on finish() or leaked callbacks")
            exit(1)
        }
        print("PASS: WAVCapture.fail() suppresses further callbacks and throws on finish()")
    }
}
