import Foundation

/// Stateful anti-aliased linear resampler from an arbitrary input sample rate to 16 kHz mono Float32 PCM.
public struct LinearResampler16k: Sendable {
    public let inputSampleRate: Double
    private let step: Double
    private let firCoeffs: [Float]
    private var history: [Float] = []
    private var sourcePosition: Double = 0.0
    private var lastSample: Float = 0.0
    private var hasLastSample = false

    public init(inputSampleRate: Double) {
        let safeRate = max(1.0, inputSampleRate)
        self.inputSampleRate = safeRate
        self.step = safeRate / 16000.0
        if safeRate > 16000.0 + 1e-6 {
            let halfLength = 15
            let tapCount = halfLength * 2 + 1
            let fc = min(7200.0, 0.45 * 16000.0)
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
        } else {
            self.firCoeffs = []
        }
    }

    public mutating func reset() {
        history.removeAll(keepingCapacity: true)
        sourcePosition = 0.0
        lastSample = 0.0
        hasLastSample = false
    }

    public mutating func process(_ input: [Float]) -> [Float] {
        input.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return [] }
            return process(base, count: buf.count, stride: 1)
        }
    }

    public mutating func process(_ input: UnsafePointer<Float>, count: Int, stride: Int = 1) -> [Float] {
        guard count > 0, stride >= 1 else { return [] }
        if firCoeffs.isEmpty && abs(step - 1.0) < 1e-6 {
            var out = [Float](repeating: 0, count: count)
            for i in 0..<count {
                out[i] = input[i * stride]
            }
            lastSample = input[(count - 1) * stride]
            hasLastSample = true
            return out
        }

        if firCoeffs.isEmpty {
            var out: [Float] = []
            out.reserveCapacity(max(1, Int(Double(count) / step) + 4))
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
                out.append(s0 + (s1 - s0) * frac)
                pos += step
            }
            sourcePosition = pos - Double(count)
            lastSample = input[(count - 1) * stride]
            hasLastSample = true
            return out
        }

        let historyLen = firCoeffs.count - 1 // 30 for 31-tap FIR
        if history.isEmpty {
            history = [Float](repeating: 0, count: historyLen)
        }
        var filtered = [Float](repeating: 0, count: count)
        let tapCount = firCoeffs.count
        for i in 0..<count {
            var acc: Float = 0.0
            let baseIdx = i - historyLen
            for k in 0..<tapCount {
                let srcIdx = baseIdx + k
                let sample = srcIdx < 0 ? history[historyLen + srcIdx] : input[srcIdx * stride]
                acc += sample * firCoeffs[k]
            }
            filtered[i] = acc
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

        var out: [Float] = []
        out.reserveCapacity(max(1, Int(Double(count) / step) + 4))
        var pos = sourcePosition
        while pos < Double(count) {
            let idx = Int(floor(pos))
            let s1Idx = idx + 1
            if s1Idx >= count {
                break
            }
            let frac = Float(pos - Double(idx))
            let s0: Float = idx < 0 ? (hasLastSample ? lastSample : filtered[0]) : filtered[idx]
            let s1 = filtered[s1Idx]
            out.append(s0 + (s1 - s0) * frac)
            pos += step
        }
        sourcePosition = pos - Double(count)
        lastSample = filtered[count - 1]
        hasLastSample = true
        return out
    }
}
