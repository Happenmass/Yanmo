import AppKit
import AVFoundation
import AudioToolbox
import CoreAudio
import YanmoCore

public struct AudioInput: Identifiable {
    public var id: String
    public var deviceID: AudioDeviceID
    public var name: String

    public static func available() -> [AudioInput] {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else { return [] }
        var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &devices) == noErr else { return [] }
        return devices.compactMap { device in
            var input = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioDevicePropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
            var streams: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(device, &input, 0, nil, &streams) == noErr, streams > 0 else { return nil }
            func string(_ selector: AudioObjectPropertySelector) -> String? {
                var property = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
                var value: Unmanaged<CFString>?
                var length = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
                guard AudioObjectGetPropertyData(device, &property, 0, nil, &length, &value) == noErr else { return nil }
                return value?.takeUnretainedValue() as String?
            }
            guard let uid = string(kAudioDevicePropertyDeviceUID), let name = string(kAudioObjectPropertyName) else { return nil }
            return AudioInput(id: uid, deviceID: device, name: name)
        }
    }
}

/// 16 kHz mono Float32 PCM (anti-aliased downmixed and 80 Hz high-pass filtered).
public struct RecordedWAV: Sendable {
    public let data: Data
    public let seconds: Double
    public let emittedSegments: Int
    public let tailData: Data?
    public let tailPreviewPcm16: Data?

    public init(
        data: Data,
        seconds: Double,
        emittedSegments: Int = 0,
        tailData: Data? = nil,
        tailPreviewPcm16: Data? = nil
    ) {
        self.data = data
        self.seconds = seconds
        self.emittedSegments = emittedSegments
        self.tailData = tailData
        self.tailPreviewPcm16 = tailPreviewPcm16
    }
}

/// Per-process input selection; never changes the computer's default microphone.
public final class AudioRecorder: @unchecked Sendable {
    public init() {}
    @MainActor private var session: RecordingSession?
    @MainActor private var generation = UUID()
    @MainActor public var level: Double { session?.capture.level ?? 0 }

    @MainActor public func start(
        deviceUID: String = "",
        onSegment: (@Sendable (Data, Int, Data?) -> Void)? = nil,
        onPreviewChunk: (@Sendable (Data, Int) -> Void)? = nil
    ) async throws {
        cancel()
        let ticket = generation
        let allowed = await AVCaptureDevice.requestAccess(for: .audio)
        guard generation == ticket, !Task.isCancelled else { throw EngineError(message: "录音已取消。") }
        guard allowed else { throw EngineError(message: "请在系统设置中允许言墨使用麦克风，或先导入音频体验。") }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        if !deviceUID.isEmpty {
            guard let selected = AudioInput.available().first(where: { $0.id == deviceUID }), let unit = input.audioUnit else {
                throw EngineError(message: "所选麦克风未连接，请在设置中重新选择。")
            }
            var deviceID = selected.deviceID
            let status = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
                                              &deviceID, UInt32(MemoryLayout<AudioDeviceID>.size))
            guard status == noErr else {
                throw EngineError(message: "无法使用所选麦克风（\(status)），请检查设备或选择跟随系统。")
            }
        }
        // Capture through an input tap only. An input-only device does not need
        // a mixer or output node, and the microphone never routes to speakers.
        let format = input.outputFormat(forBus: 0)
        let capture = try WAVCapture(format: format, onSegment: onSegment, onPreviewChunk: onPreviewChunk)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            capture.append(buffer)
        }
        let session = RecordingSession(engine: engine, input: input, capture: capture)
        let deviceAtStart = session.currentDeviceID
        self.session = session
        do {
            engine.prepare()
            try engine.start()
        } catch {
            cancel()
            throw error
        }
        session.configurationObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange,
                object: engine, queue: nil) { [weak self] _ in
            // Return to AVAudioEngine before stopping its graph.
            Task { @MainActor in
                guard let self, self.generation == ticket, let session = self.session else { return }
                // Selecting an input can deliver a queued configuration notification
                // after start, even while that same input is still recording.
                if session.isRunning, let deviceAtStart, session.currentDeviceID == deviceAtStart,
                   session.inputFormat == format { return }
                session.capture.fail("录音设备已断开或更改，请重新录音。")
                session.stop()
            }
        }
    }

    @MainActor public func finishWAV() throws -> RecordedWAV {
        generation = UUID()
        guard let session else { throw EngineError(message: "录音没有生成，请重试。") }
        self.session = nil
        if !session.isRunning {
            session.capture.fail("录音设备已断开或更改，请重新录音。")
        }
        session.stop()
        return try session.capture.finish()
    }

    @MainActor public func cancel() {
        generation = UUID()
        session?.capture.cancel()
        session?.stop()
        session = nil
    }
}

private final class RecordingSession {
    private var engine: AVAudioEngine?
    private let input: AVAudioInputNode
    let capture: WAVCapture
    var configurationObserver: NSObjectProtocol?

    init(engine: AVAudioEngine, input: AVAudioInputNode, capture: WAVCapture) {
        self.engine = engine
        self.input = input
        self.capture = capture
    }

    var isRunning: Bool { engine?.isRunning == true }

    var inputFormat: AVAudioFormat { input.outputFormat(forBus: 0) }

    var currentDeviceID: AudioDeviceID? {
        guard let unit = input.audioUnit else { return nil }
        var id = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout.size(ofValue: id))
        let status = AudioUnitGetProperty(unit, kAudioOutputUnitProperty_CurrentDevice,
                                          kAudioUnitScope_Global, 0, &id, &size)
        return status == noErr && id != kAudioObjectUnknown ? id : nil
    }

    func stop() {
        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver)
            self.configurationObserver = nil
        }
        if let engine {
            engine.stop()
            input.removeTap(onBus: 0)
            self.engine = nil
        }
    }

    deinit { stop() }
}

/// The audio tap and the main thread share this buffer. Incoming buffers are downmixed
/// to mono, resampled with anti-aliasing to 16 kHz, high-pass filtered at 80 Hz, and
/// written with an in-place header so the WAV leaves without another PCM copy.
package final class WAVCapture: @unchecked Sendable {
    package static let outputSampleRate: UInt32 = UInt32(LinearResampler16k.targetSampleRate)
    package static let outputChannels = 1
    private static let headerSize = 58

    private let lock = NSLock()
    private let levelLock = NSLock()
    private let inputSampleRate: UInt32
    private let inputChannels: Int
    private let framesLimit: Int
    private let bytesLimit = 120 * 1024 * 1024
    private let vad: AdaptiveVad
    private let onSegment: (@Sendable (Data, Int, Data?) -> Void)?
    private let onPreviewChunk: (@Sendable (Data, Int) -> Void)?
    private let emitQueue = DispatchQueue(label: "yanmo.audio.emit", qos: .userInitiated)
    private static let previewPreRollMaxSamples = 5760
    private static let previewChunkSamples = 5120
    private var resampler: LinearResampler16k
    private var highPass: AudioHighPassFilter
    private var previewPreRoll = [Float]()
    private var previewPending = [Float]()
    private var previewWasSpeaking = false
    private let segmentFrameSamples: Int
    private var vadAccumSq = 0.0
    private var vadAccumCount = 0
    private var vadFrameStartSample = 0
    private var segmentIndex = 0
    private var data: Data
    private var monoScratch = [Float]()
    private var mono16kScratch = [Float]()
    private var frames = 0
    private var failure: EngineError?
    private var closed = false
    private var cancelled = false
    private var power = 0.0

    package init(
        format: AVAudioFormat,
        onSegment: (@Sendable (Data, Int, Data?) -> Void)? = nil,
        onPreviewChunk: (@Sendable (Data, Int) -> Void)? = nil
    ) throws {
        let sampleRate = format.sampleRate.rounded()
        let channels = Int(format.channelCount)
        guard sampleRate.isFinite, sampleRate >= 1, sampleRate <= Double(UInt32.max),
              channels > 0, channels <= Int(UInt16.max) / MemoryLayout<Float>.size,
              sampleRate * Double(channels * MemoryLayout<Float>.size) <= Double(UInt32.max),
              format.commonFormat == .pcmFormatFloat32 else {
            throw EngineError(message: "麦克风没有可用的音频通道或采样格式。")
        }
        self.inputSampleRate = UInt32(sampleRate.rounded())
        self.inputChannels = channels
        self.framesLimit = 300 * Int(Self.outputSampleRate)
        self.vad = AdaptiveVad(sampleRate: Int(Self.outputSampleRate))
        self.onSegment = onSegment
        self.onPreviewChunk = onPreviewChunk
        self.resampler = LinearResampler16k(inputSampleRate: Double(self.inputSampleRate))
        self.highPass = AudioHighPassFilter(sampleRate: Double(Self.outputSampleRate))
        self.segmentFrameSamples = max(1, Int((Double(Self.outputSampleRate) * 0.02).rounded()))
        var initialData = Data(capacity: Self.headerSize + 10 * Int(Self.outputSampleRate) * MemoryLayout<Float>.size)
        initialData.append(contentsOf: repeatElement(UInt8(0), count: Self.headerSize))
        self.data = initialData
    }

    package var level: Double { levelLock.withLock { power } }

    private enum CaptureEvent {
        case segment(Data, Int, Data?)
        case previewChunk(Data, Int)
    }

    package func append(_ buffer: AVAudioPCMBuffer) {
        var computedLevel: Double?
        lock.withLock {
            guard failure == nil, !closed, frames < framesLimit, buffer.frameLength > 0 else { return }
            guard Int(buffer.format.channelCount) == inputChannels,
                  buffer.format.sampleRate.rounded() == Double(inputSampleRate),
                  let samples = buffer.floatChannelData else {
                failure = EngineError(message: "录音设备的音频格式已更改，请重新录音。")
                computedLevel = 0
                return
            }
            let inputCount = Int(buffer.frameLength)
            if inputChannels == 1 {
                resampler.process(samples[0], count: inputCount, stride: 1, into: &mono16kScratch)
            } else {
                if monoScratch.count < inputCount {
                    monoScratch = [Float](repeating: 0, count: inputCount)
                }
                let ok = monoScratch.withUnsafeMutableBufferPointer { buf -> Bool in
                    guard let base = buf.baseAddress else { return false }
                    guard downmixBufferToMonoFloat(buffer, into: base, frameCount: inputCount) else { return false }
                    resampler.process(base, count: inputCount, stride: 1, into: &mono16kScratch)
                    return true
                }
                if !ok {
                    failure = EngineError(message: "录音设备的音频格式已更改，请重新录音。")
                    computedLevel = 0
                    return
                }
            }
            guard !mono16kScratch.isEmpty else { return }

            let outCount = min(mono16kScratch.count, framesLimit - frames)
            guard outCount > 0 else { return }
            let byteCount = outCount * MemoryLayout<Float>.size
            guard byteCount <= bytesLimit - data.count else {
                failure = EngineError(message: "音频过大，请分段录音。")
                computedLevel = 0
                return
            }

            mono16kScratch.withUnsafeMutableBufferPointer { buf in
                guard let base = buf.baseAddress else { return }
                highPass.processInPlace(base, count: outCount)
                data.append(UnsafeBufferPointer(start: base, count: outCount))
            }
            let bufferStartSample = frames
            frames += outCount

            var square = 0.0
            for i in 0..<outCount {
                let s = Double(mono16kScratch[i])
                square += s * s
            }
            computedLevel = min(1, pow(sqrt(square / Double(outCount)), 0.65) * 2)

            var pendingEvents: [CaptureEvent] = []
            if onSegment != nil || onPreviewChunk != nil {
                var previewCursor = 0
                for frame in 0..<outCount {
                    let sample = Double(mono16kScratch[frame])
                    vadAccumSq += sample * sample
                    vadAccumCount += 1
                    if vadAccumCount >= segmentFrameSamples {
                        let rms = sqrt(vadAccumSq / Double(segmentFrameSamples))
                        let endSample = vadFrameStartSample + segmentFrameSamples
                        let frameEndIdx = frame + 1
                        if let seg = vad.feed(frameRms: rms, frameStartSample: vadFrameStartSample, frameEndSample: endSample) {
                            let segEndInBuf = max(previewCursor, min(frameEndIdx, seg.endFrame - bufferStartSample))
                            if onPreviewChunk != nil && segEndInBuf > previewCursor {
                                if !previewWasSpeaking && !previewPreRoll.isEmpty {
                                    previewPending.append(contentsOf: previewPreRoll)
                                    previewPreRoll.removeAll(keepingCapacity: true)
                                }
                                previewPending.append(contentsOf: mono16kScratch[previewCursor..<segEndInBuf])
                            }
                            let segTailPcm: Data? = (onPreviewChunk != nil && !previewPending.isEmpty)
                                ? Self.encodePCM16LE(previewPending[...])
                                : nil
                            previewPending.removeAll(keepingCapacity: true)
                            previewPreRoll.removeAll(keepingCapacity: true)
                            previewWasSpeaking = false
                            if onSegment != nil, let segWav = sliceWAV(startFrame: seg.startFrame, endFrame: seg.endFrame) {
                                let idx = segmentIndex
                                segmentIndex += 1
                                pendingEvents.append(.segment(segWav, idx, segTailPcm))
                            } else if onSegment == nil {
                                segmentIndex += 1
                            }
                            if onPreviewChunk != nil && segEndInBuf < frameEndIdx {
                                feedPreviewSamples(mono16kScratch[segEndInBuf..<frameEndIdx], pendingEvents: &pendingEvents)
                            }
                            previewCursor = frameEndIdx
                        } else if onPreviewChunk != nil {
                            feedPreviewSamples(mono16kScratch[previewCursor..<frameEndIdx], pendingEvents: &pendingEvents)
                            previewCursor = frameEndIdx
                        }
                        vadFrameStartSample = endSample
                        vadAccumSq = 0
                        vadAccumCount = 0
                    }
                }
                if onPreviewChunk != nil && previewCursor < outCount {
                    feedPreviewSamples(mono16kScratch[previewCursor..<outCount], pendingEvents: &pendingEvents)
                }
            }

            if !pendingEvents.isEmpty {
                let events = pendingEvents
                let onSegment = self.onSegment
                let onPreviewChunk = self.onPreviewChunk
                emitQueue.async {
                    for event in events {
                        let shouldStop = self.lock.withLock { self.cancelled || self.failure != nil }
                        if shouldStop { return }
                        switch event {
                        case .segment(let wav, let idx, let tailPcm):
                            onSegment?(wav, idx, tailPcm)
                        case .previewChunk(let pcm, let idx):
                            onPreviewChunk?(pcm, idx)
                        }
                    }
                }
            }
        }
        if let computedLevel {
            levelLock.withLock { power = computedLevel }
        }
    }

    private func feedPreviewSamples(_ slice: ArraySlice<Float>, pendingEvents: inout [CaptureEvent]) {
        guard !slice.isEmpty else { return }
        if vad.hasActiveSpeech {
            if !previewWasSpeaking {
                previewWasSpeaking = true
                if !previewPreRoll.isEmpty {
                    previewPending.append(contentsOf: previewPreRoll)
                    previewPreRoll.removeAll(keepingCapacity: true)
                }
            }
            previewPending.append(contentsOf: slice)
            while previewPending.count >= Self.previewChunkSamples {
                let chunk = previewPending.prefix(Self.previewChunkSamples)
                previewPending.removeFirst(Self.previewChunkSamples)
                pendingEvents.append(.previewChunk(Self.encodePCM16LE(chunk), segmentIndex))
            }
        } else {
            previewWasSpeaking = false
            previewPreRoll.append(contentsOf: slice)
            if previewPreRoll.count > Self.previewPreRollMaxSamples {
                previewPreRoll.removeFirst(previewPreRoll.count - Self.previewPreRollMaxSamples)
            }
        }
    }

    private static func encodePCM16LE(_ samples: ArraySlice<Float>) -> Data {
        var pcm = Data(count: samples.count * 2)
        pcm.withUnsafeMutableBytes { rawBuffer in
            guard let dst = rawBuffer.bindMemory(to: UInt8.self).baseAddress else { return }
            var offset = 0
            for sample in samples {
                let clamped = max(-1.0 as Float, min(1.0 as Float, sample))
                let scaled = Int16((clamped * 32767.0).rounded())
                let bits = UInt16(bitPattern: scaled)
                dst[offset] = UInt8(bits & 0xff)
                dst[offset + 1] = UInt8((bits >> 8) & 0xff)
                offset += 2
            }
        }
        return pcm
    }

    package func fail(_ message: String) {
        lock.withLock {
            failure = EngineError(message: message)
            cancelled = true
            previewPending.removeAll(keepingCapacity: true)
            previewPreRoll.removeAll(keepingCapacity: true)
            previewWasSpeaking = false
        }
        levelLock.withLock { power = 0 }
    }

    package func cancel() {
        lock.withLock {
            closed = true
            cancelled = true
            previewPending.removeAll(keepingCapacity: true)
            previewPreRoll.removeAll(keepingCapacity: true)
            previewWasSpeaking = false
        }
        levelLock.withLock { power = 0 }
    }

    package func finish() throws -> RecordedWAV {
        let recorded: RecordedWAV = try lock.withLock {
            guard !closed else { throw EngineError(message: "录音已经结束。") }
            closed = true
            let emitted = vad.emittedCount
            if onPreviewChunk != nil && !previewPreRoll.isEmpty {
                if !previewPending.isEmpty {
                    previewPending.append(contentsOf: previewPreRoll)
                } else if previewWasSpeaking || (emitted == 0 && (vad.hasActiveSpeech || frames > 0)) {
                    previewPending = previewPreRoll
                }
            }
            let tailPreviewPcm16: Data? = (onPreviewChunk != nil && !previewPending.isEmpty)
                ? Self.encodePCM16LE(previewPending[...])
                : nil
            previewPending.removeAll()
            previewPreRoll.removeAll()
            previewWasSpeaking = false
            defer { data = Data() }
            if let failure { throw failure }
            guard frames > 0 else { throw EngineError(message: "录音没有生成，请重试。") }
            var tailData: Data?
            if onSegment != nil && emitted > 0, let tail = vad.finish(totalFrames: frames) {
                tailData = sliceWAV(startFrame: tail.startFrame, endFrame: tail.endFrame)
            }
            let header = makeHeader(frameCount: frames, pcmByteCount: data.count - Self.headerSize)
            data.replaceSubrange(0..<Self.headerSize, with: header)
            return RecordedWAV(
                data: data,
                seconds: Double(frames) / Double(Self.outputSampleRate),
                emittedSegments: emitted,
                tailData: tailData,
                tailPreviewPcm16: tailPreviewPcm16
            )
        }
        emitQueue.sync {}
        return recorded
    }

    private func sliceWAV(startFrame: Int, endFrame: Int) -> Data? {
        let clampedStart = max(0, min(frames, startFrame))
        let clampedEnd = max(clampedStart, min(frames, endFrame))
        let frameCount = clampedEnd - clampedStart
        guard frameCount > 0 else { return nil }
        let frameBytes = Self.outputChannels * MemoryLayout<Float>.size
        let startByte = Self.headerSize + clampedStart * frameBytes
        let endByte = Self.headerSize + clampedEnd * frameBytes
        guard endByte <= data.count, endByte > startByte else { return nil }
        let pcmByteCount = endByte - startByte
        var wav = Data(capacity: Self.headerSize + pcmByteCount)
        wav.append(makeHeader(frameCount: frameCount, pcmByteCount: pcmByteCount))
        wav.append(data[startByte..<endByte])
        return wav
    }

    private func makeHeader(frameCount: Int, pcmByteCount: Int) -> Data {
        var header = Data()
        func integer<T: FixedWidthInteger>(_ number: T) {
            var littleEndian = number.littleEndian
            withUnsafeBytes(of: &littleEndian) { header.append(contentsOf: $0) }
        }
        let block = UInt16(Self.outputChannels * MemoryLayout<Float>.size)
        header.append(contentsOf: "RIFF".utf8)
        integer(UInt32(Self.headerSize + pcmByteCount - 8))
        header.append(contentsOf: "WAVEfmt ".utf8)
        integer(UInt32(18))
        integer(UInt16(3))
        integer(UInt16(Self.outputChannels))
        integer(Self.outputSampleRate)
        integer(Self.outputSampleRate * UInt32(block))
        integer(block)
        integer(UInt16(32))
        integer(UInt16(0))
        header.append(contentsOf: "fact".utf8)
        integer(UInt32(4))
        integer(UInt32(frameCount))
        header.append(contentsOf: "data".utf8)
        integer(UInt32(pcmByteCount))
        return header
    }
}

/// Equal-weight multi-channel to mono Float32 downmix covering both interleaved and non-interleaved Float32/Int16 buffers.
private func downmixBufferToMonoFloat(_ input: AVAudioPCMBuffer, into dst: UnsafeMutablePointer<Float>, frameCount: Int) -> Bool {
    guard frameCount >= 0, frameCount <= Int(input.frameLength) else { return false }
    if frameCount == 0 { return true }
    let channels = Int(input.format.channelCount)
    guard channels > 0 else { return false }

    switch input.format.commonFormat {
    case .pcmFormatFloat32:
        guard let channelData = input.floatChannelData else { return false }
        if channels == 1 {
            dst.update(from: channelData[0], count: frameCount)
            return true
        }
        let invChannels = 1.0 / Float(channels)
        if input.format.isInterleaved {
            let interleaved = channelData[0]
            for frame in 0..<frameCount {
                let base = frame * channels
                var sum: Float = 0.0
                for channel in 0..<channels {
                    sum += interleaved[base + channel]
                }
                dst[frame] = sum * invChannels
            }
        } else {
            for frame in 0..<frameCount { dst[frame] = 0.0 }
            for channel in 0..<channels {
                let source = channelData[channel]
                for frame in 0..<frameCount {
                    dst[frame] += source[frame]
                }
            }
            for frame in 0..<frameCount {
                dst[frame] *= invChannels
            }
        }
        return true

    case .pcmFormatInt16:
        guard let channelData = input.int16ChannelData else { return false }
        let invScale = 1.0 / (Float(channels) * 32768.0)
        if channels == 1 {
            let source = channelData[0]
            for frame in 0..<frameCount {
                dst[frame] = Float(source[frame]) * invScale
            }
            return true
        }
        if input.format.isInterleaved {
            let interleaved = channelData[0]
            for frame in 0..<frameCount {
                let base = frame * channels
                var sum: Float = 0.0
                for channel in 0..<channels {
                    sum += Float(interleaved[base + channel])
                }
                dst[frame] = sum * invScale
            }
        } else {
            for frame in 0..<frameCount { dst[frame] = 0.0 }
            for channel in 0..<channels {
                let source = channelData[channel]
                for frame in 0..<frameCount {
                    dst[frame] += Float(source[frame])
                }
            }
            for frame in 0..<frameCount {
                dst[frame] *= invScale
            }
        }
        return true

    default:
        return false
    }
}

public enum AudioArchiver {
    private static func convertChunksTo16kMonoFloat(
        inputFormat: AVAudioFormat,
        readChunk: (AVAudioFrameCount) throws -> AVAudioPCMBuffer?,
        consume: (AVAudioPCMBuffer) throws -> Void
    ) throws -> AVAudioFrameCount {
        let targetSampleRate = Double(WAVCapture.outputSampleRate)
        let targetChannels = AVAudioChannelCount(WAVCapture.outputChannels)
        guard inputFormat.sampleRate.isFinite, inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            throw EngineError(message: "音频格式无法读取。")
        }
        guard let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: targetSampleRate, channels: targetChannels, interleaved: false) else {
            throw EngineError(message: "音频转换初始化失败。")
        }
        let chunkFrames: AVAudioFrameCount = 32768
        let converterInputFormat: AVAudioFormat
        let downmixBuffer: AVAudioPCMBuffer?
        if inputFormat.channelCount > targetChannels {
            guard let monoFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputFormat.sampleRate, channels: targetChannels, interleaved: false),
                  let monoBuf = AVAudioPCMBuffer(pcmFormat: monoFmt, frameCapacity: chunkFrames) else {
                throw EngineError(message: "音频转换初始化失败。")
            }
            converterInputFormat = monoFmt
            downmixBuffer = monoBuf
        } else {
            converterInputFormat = inputFormat
            downmixBuffer = nil
        }
        guard let converter = AVAudioConverter(from: converterInputFormat, to: pcmFormat),
              let convertBuffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: chunkFrames) else {
            throw EngineError(message: "音频转换缓冲区分配失败。")
        }

        var totalFramesWritten: AVAudioFrameCount = 0
        var eof = false
        while true {
            convertBuffer.frameLength = 0
            var conversionError: NSError?
            var readFailure: Error?
            let status = converter.convert(to: convertBuffer, error: &conversionError) { requestedFrames, outStatus in
                if eof {
                    outStatus.pointee = .endOfStream
                    return nil
                }
                do {
                    if let chunk = try readChunk(min(chunkFrames, requestedFrames)), chunk.frameLength > 0 {
                        if let downmixBuffer, let dst = downmixBuffer.floatChannelData?[0] {
                            let count = Int(chunk.frameLength)
                            guard downmixBufferToMonoFloat(chunk, into: dst, frameCount: count) else {
                                readFailure = EngineError(message: "不支持的音频通道或采样格式。")
                                eof = true
                                outStatus.pointee = .endOfStream
                                return nil
                            }
                            downmixBuffer.frameLength = chunk.frameLength
                            outStatus.pointee = .haveData
                            return downmixBuffer
                        }
                        outStatus.pointee = .haveData
                        return chunk
                    }
                } catch {
                    readFailure = error
                }
                eof = true
                outStatus.pointee = .endOfStream
                return nil
            }
            if let readFailure { throw readFailure }
            if status == .error, let conversionError { throw conversionError }
            if convertBuffer.frameLength > 0 {
                try consume(convertBuffer)
                totalFramesWritten += convertBuffer.frameLength
            }
            if status == .endOfStream || (eof && convertBuffer.frameLength == 0) {
                break
            }
        }
        return totalFramesWritten
    }

    private static func writeFLAC(
        inputFormat: AVAudioFormat,
        totalInputFrames: AVAudioFramePosition,
        readChunk: (AVAudioFrameCount) throws -> AVAudioPCMBuffer?
    ) throws -> Data {
        guard totalInputFrames > 0 else {
            throw EngineError(message: "录音没有音频帧。")
        }
        let outputURL = FileManager.default.temporaryDirectory.appendingPathComponent("yanmo-archive-\(UUID().uuidString).flac")
        defer { try? FileManager.default.removeItem(at: outputURL) }

        let flacSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatFLAC,
            AVSampleRateKey: Double(WAVCapture.outputSampleRate),
            AVNumberOfChannelsKey: WAVCapture.outputChannels,
            AVLinearPCMBitDepthKey: 16,
        ]

        var totalFramesWritten: AVAudioFrameCount = 0
        do {
            // Scope AVAudioFile so it deallocates and flushes the FLAC STREAMINFO header before reading.
            let output = try AVAudioFile(forWriting: outputURL, settings: flacSettings)
            totalFramesWritten = try convertChunksTo16kMonoFloat(inputFormat: inputFormat, readChunk: readChunk) { chunk in
                try output.write(from: chunk)
            }
        }
        guard totalFramesWritten > 0 else {
            throw EngineError(message: "音频压缩未产生音频帧。")
        }
        return try Data(contentsOf: outputURL)
    }

    /// Normalize an imported audio file in chunks to 16 kHz mono Float32 WAV with equal-weight downmix and 80 Hz HPF.
    public static func normalizeImportWAV(from inputURL: URL, to outputURL: URL) throws {
        let input = try AVAudioFile(forReading: inputURL)
        guard input.length > 0,
              input.processingFormat.sampleRate.isFinite,
              input.processingFormat.sampleRate > 0,
              input.processingFormat.channelCount > 0 else {
            throw EngineError(message: "音频格式无法读取，请换一个音频文件。")
        }
        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Double(WAVCapture.outputSampleRate),
            channels: AVAudioChannelCount(WAVCapture.outputChannels),
            interleaved: false
        ) else {
            throw EngineError(message: "音频转换失败。")
        }
        let chunkFrames: AVAudioFrameCount = 32768
        guard let readBuffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: chunkFrames) else {
            throw EngineError(message: "音频转换缓冲区分配失败。")
        }
        var highPass = AudioHighPassFilter(sampleRate: targetFormat.sampleRate)
        var totalFramesWritten: AVAudioFrameCount = 0
        do {
            let output = try AVAudioFile(forWriting: outputURL, settings: targetFormat.settings)
            totalFramesWritten = try convertChunksTo16kMonoFloat(
                inputFormat: input.processingFormat,
                readChunk: { requested in
                    if input.framePosition >= input.length { return nil }
                    let remaining = AVAudioFrameCount(max(0, input.length - input.framePosition))
                    let toRead = min(readBuffer.frameCapacity, min(requested, remaining))
                    guard toRead > 0 else { return nil }
                    readBuffer.frameLength = 0
                    try input.read(into: readBuffer, frameCount: toRead)
                    return readBuffer.frameLength > 0 ? readBuffer : nil
                },
                consume: { chunk in
                    if let channelData = chunk.floatChannelData?[0] {
                        highPass.processInPlace(channelData, count: Int(chunk.frameLength))
                    }
                    try output.write(from: chunk)
                }
            )
            guard totalFramesWritten > 0 else {
                throw EngineError(message: "音频转换失败。")
            }
        } catch {
            try? FileManager.default.removeItem(at: outputURL)
            throw error
        }
    }

    /// Normalize any AVAudioFile-readable audio into 16 kHz mono 16-bit FLAC for persistent history.
    public static func encodeFLAC(from inputURL: URL) throws -> Data {
        let input = try AVAudioFile(forReading: inputURL)
        let chunkFrames: AVAudioFrameCount = 32768
        guard let readBuffer = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: chunkFrames) else {
            throw EngineError(message: "音频压缩缓冲区分配失败。")
        }
        return try writeFLAC(inputFormat: input.processingFormat, totalInputFrames: input.length) { requested in
            if input.framePosition >= input.length { return nil }
            let remaining = AVAudioFrameCount(max(0, input.length - input.framePosition))
            let toRead = min(readBuffer.frameCapacity, min(requested, remaining))
            guard toRead > 0 else { return nil }
            readBuffer.frameLength = 0
            try input.read(into: readBuffer, frameCount: toRead)
            return readBuffer.frameLength > 0 ? readBuffer : nil
        }
    }

    /// Normalize an in-memory RIFF/WAVE buffer into 16 kHz mono 16-bit FLAC without writing a source WAV to disk.
    public static func encodeFLAC(wavData: Data) throws -> Data {
        let base = wavData.startIndex
        let end = wavData.endIndex
        guard wavData.count >= 12,
              String(data: wavData[base..<(base + 4)], encoding: .ascii) == "RIFF",
              String(data: wavData[(base + 8)..<(base + 12)], encoding: .ascii) == "WAVE" else {
            throw EngineError(message: "音频格式无法读取。")
        }
        func u16(_ offset: Int) -> UInt16 {
            UInt16(wavData[offset]) | (UInt16(wavData[offset + 1]) << 8)
        }
        func u32(_ offset: Int) -> UInt32 {
            UInt32(wavData[offset]) | (UInt32(wavData[offset + 1]) << 8)
                | (UInt32(wavData[offset + 2]) << 16) | (UInt32(wavData[offset + 3]) << 24)
        }

        var offset = base + 12
        var formatTag: UInt16 = 0
        var channels = 0
        var sampleRate = 0
        var bitsPerSample = 0
        var dataRange: Range<Int>?

        while offset + 8 <= end {
            let chunkId = String(data: wavData[offset..<(offset + 4)], encoding: .ascii)
            let chunkSize = Int(u32(offset + 4))
            let bodyStart = offset + 8
            let bodyEnd = min(end, bodyStart + chunkSize)
            if chunkId == "fmt ", bodyEnd - bodyStart >= 16 {
                formatTag = u16(bodyStart)
                channels = Int(u16(bodyStart + 2))
                sampleRate = Int(u32(bodyStart + 4))
                bitsPerSample = Int(u16(bodyStart + 14))
                if formatTag == 0xFFFE, bodyEnd - bodyStart >= 40 {
                    formatTag = u16(bodyStart + 24)
                }
            } else if chunkId == "data" {
                dataRange = bodyStart..<bodyEnd
            }
            let padded = chunkSize + (chunkSize & 1)
            offset = bodyStart + padded
        }

        guard let range = dataRange, channels > 0, sampleRate > 0 else {
            throw EngineError(message: "录音没有音频帧。")
        }
        let commonFormat: AVAudioCommonFormat
        if formatTag == 3, bitsPerSample == 32 {
            commonFormat = .pcmFormatFloat32
        } else if formatTag == 1, bitsPerSample == 16 {
            commonFormat = .pcmFormatInt16
        } else {
            throw EngineError(message: "不支持的音频采样格式。")
        }
        let inputFormat: AVAudioFormat?
        if channels > 2, let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(channels)) {
            inputFormat = AVAudioFormat(commonFormat: commonFormat, sampleRate: Double(sampleRate), interleaved: true, channelLayout: layout)
        } else {
            inputFormat = AVAudioFormat(commonFormat: commonFormat, sampleRate: Double(sampleRate), channels: AVAudioChannelCount(channels), interleaved: true)
        }
        guard let inputFormat else {
            throw EngineError(message: "音频压缩初始化失败。")
        }
        let bytesPerFrame = channels * (bitsPerSample / 8)
        guard bytesPerFrame > 0 else { throw EngineError(message: "音频压缩初始化失败。") }
        let totalFrames = range.count / bytesPerFrame
        guard totalFrames > 0 else { throw EngineError(message: "录音没有音频帧。") }

        let chunkFrames: AVAudioFrameCount = 32768
        guard let readBuffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: chunkFrames) else {
            throw EngineError(message: "音频压缩缓冲区分配失败。")
        }
        var frameOffset = 0
        return try writeFLAC(inputFormat: inputFormat, totalInputFrames: AVAudioFramePosition(totalFrames)) { requested in
            guard frameOffset < totalFrames else { return nil }
            let count = min(Int(readBuffer.frameCapacity), min(Int(requested), totalFrames - frameOffset))
            guard count > 0 else { return nil }
            let byteStart = range.lowerBound + frameOffset * bytesPerFrame
            let byteCount = count * bytesPerFrame
            readBuffer.frameLength = AVAudioFrameCount(count)
            let audioBuffer = readBuffer.mutableAudioBufferList.pointee.mBuffers
            if let dst = audioBuffer.mData {
                wavData.copyBytes(to: dst.assumingMemoryBound(to: UInt8.self), from: byteStart..<(byteStart + byteCount))
            }
            frameOffset += count
            return readBuffer
        }
    }
}
