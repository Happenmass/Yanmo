import Foundation

/// Stateful anti-aliased linear resampler from an arbitrary input sample rate to 16 kHz mono Float32 PCM.
public struct LinearResampler16k: Sendable {
    public static let targetSampleRate = 16_000
    public static let antiAliasCutoffHz = 7_200.0
    public static let firTapCount = 31

    public let inputSampleRate: Double
    private let step: Double
    private let firCoeffs: [Float]
    private var history: [Float]
    private var filteredScratch: [Float] = []
    private var sourcePosition: Double = 0.0
    private var lastSample: Float = 0.0
    private var hasLastSample = false

    public init(inputSampleRate: Double) {
        let safeRate = max(1.0, inputSampleRate)
        let targetRate = Double(Self.targetSampleRate)
        self.inputSampleRate = safeRate
        self.step = safeRate / targetRate
        if safeRate > targetRate + 1e-6 {
            let tapCount = Self.firTapCount
            let halfLength = (tapCount - 1) / 2
            let fc = min(Self.antiAliasCutoffHz, 0.45 * targetRate)
            let normalizedFc = fc / safeRate
            var coeffs = [Double](repeating: 0.0, count: tapCount)
            var sum = 0.0
            for i in 0..<tapCount {
                let n = Double(i - halfLength)
                let sinc: Double = n == 0.0
                    ? 2.0 * normalizedFc
                    : sin(2.0 * Double.pi * normalizedFc * n) / (Double.pi * n)
                let phase = 2.0 * Double.pi * Double(i) / Double(tapCount - 1)
                let blackman = 0.42 - 0.5 * cos(phase) + 0.08 * cos(2.0 * phase)
                let w = sinc * blackman
                coeffs[i] = w
                sum += w
            }
            let invSum = sum > 0.0 ? 1.0 / sum : 1.0
            self.firCoeffs = coeffs.map { Float($0 * invSum) }
            self.history = [Float](repeating: 0.0, count: tapCount - 1)
        } else {
            self.firCoeffs = []
            self.history = []
        }
    }

    public mutating func reset() {
        if !firCoeffs.isEmpty {
            for i in 0..<history.count {
                history[i] = 0.0
            }
        } else {
            history.removeAll(keepingCapacity: true)
        }
        sourcePosition = 0.0
        lastSample = 0.0
        hasLastSample = false
    }

    public mutating func process(_ input: [Float]) -> [Float] {
        var out: [Float] = []
        input.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return }
            process(base, count: buf.count, stride: 1, into: &out)
        }
        return out
    }

    public mutating func process(_ input: UnsafePointer<Float>, count: Int, stride: Int = 1) -> [Float] {
        var out: [Float] = []
        process(input, count: count, stride: stride, into: &out)
        return out
    }

    public mutating func process(_ input: UnsafePointer<Float>, count: Int, stride: Int = 1, into output: inout [Float]) {
        output.removeAll(keepingCapacity: true)
        guard count > 0, stride >= 1 else { return }
        if firCoeffs.isEmpty && abs(step - 1.0) < 1e-6 {
            output.reserveCapacity(count)
            for i in 0..<count {
                output.append(input[i * stride])
            }
            lastSample = input[(count - 1) * stride]
            hasLastSample = true
            return
        }

        if firCoeffs.isEmpty {
            output.reserveCapacity(max(1, Int(Double(count) / step) + 4))
            var pos = sourcePosition
            while pos < Double(count) {
                let idx = Int(floor(pos))
                let s1Idx = idx + 1
                if s1Idx >= count {
                    break
                }
                let frac = Float(pos - Double(idx))
                let s0: Float = idx < 0 ? (hasLastSample ? lastSample : input[0]) : input[idx * stride]
                let s1 = input[s1Idx * stride]
                output.append(s0 + (s1 - s0) * frac)
                pos += step
            }
            sourcePosition = pos - Double(count)
            lastSample = input[(count - 1) * stride]
            hasLastSample = true
            return
        }

        let tapCount = firCoeffs.count
        let historyLen = tapCount - 1 // 30 for 31-tap FIR
        if history.count != historyLen {
            history = [Float](repeating: 0.0, count: historyLen)
        }
        if filteredScratch.count < count {
            filteredScratch = [Float](repeating: 0.0, count: count)
        }
        let boundaryCount = min(count, historyLen)
        for i in 0..<boundaryCount {
            var acc: Float = 0.0
            let baseIdx = i - historyLen
            for k in 0..<tapCount {
                let srcIdx = baseIdx + k
                let sample = srcIdx < 0 ? history[historyLen + srcIdx] : input[srcIdx * stride]
                acc += sample * firCoeffs[k]
            }
            filteredScratch[i] = acc
        }
        if count > historyLen {
            for i in historyLen..<count {
                var acc: Float = 0.0
                let baseIdx = i - historyLen
                for k in 0..<tapCount {
                    acc += input[(baseIdx + k) * stride] * firCoeffs[k]
                }
                filteredScratch[i] = acc
            }
        }
        if count >= historyLen {
            let start = count - historyLen
            for i in 0..<historyLen {
                history[i] = input[(start + i) * stride]
            }
        } else {
            let keep = historyLen - count
            for i in 0..<keep {
                history[i] = history[i + count]
            }
            for i in 0..<count {
                history[keep + i] = input[i * stride]
            }
        }

        output.reserveCapacity(max(1, Int(Double(count) / step) + 4))
        var pos = sourcePosition
        while pos < Double(count) {
            let idx = Int(floor(pos))
            let s1Idx = idx + 1
            if s1Idx >= count {
                break
            }
            let frac = Float(pos - Double(idx))
            let s0: Float = idx < 0 ? (hasLastSample ? lastSample : filteredScratch[0]) : filteredScratch[idx]
            let s1 = filteredScratch[s1Idx]
            output.append(s0 + (s1 - s0) * frac)
            pos += step
        }
        sourcePosition = pos - Double(count)
        lastSample = filteredScratch[count - 1]
        hasLastSample = true
    }
}
