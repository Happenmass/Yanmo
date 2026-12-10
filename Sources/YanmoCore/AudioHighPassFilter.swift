import Foundation

/// 2nd-order Butterworth high-pass biquad filter (Direct Form II Transposed, Double internal state)
/// for removing DC offset, mains hum, and sub-80 Hz rumble while preserving speech intelligibility.
public struct AudioHighPassFilter: Sendable {
    public static let defaultSampleRate = 16_000
    public static let defaultCutoffHz = 80.0
    public static let defaultOrder = 2

    public let sampleRate: Double
    public let cutoffHz: Double

    private let b0: Double
    private let b1: Double
    private let b2: Double
    private let a1: Double
    private let a2: Double
    private var z1: Double = 0.0
    private var z2: Double = 0.0

    public init(sampleRate: Double = Double(defaultSampleRate), cutoffHz: Double = defaultCutoffHz) {
        let safeRate = max(1.0, sampleRate)
        let safeCutoff = min(max(1.0, cutoffHz), safeRate * 0.45)
        self.sampleRate = safeRate
        self.cutoffHz = safeCutoff

        let w0 = 2.0 * Double.pi * safeCutoff / safeRate
        let cosW0 = cos(w0)
        let sinW0 = sin(w0)
        let alpha = sinW0 / sqrt(2.0) // Q = 1 / sqrt(2) for 2nd-order Butterworth
        let a0 = 1.0 + alpha

        self.b0 = (1.0 + cosW0) / (2.0 * a0)
        self.b1 = -(1.0 + cosW0) / a0
        self.b2 = self.b0
        self.a1 = (-2.0 * cosW0) / a0
        self.a2 = (1.0 - alpha) / a0
    }

    public mutating func reset() {
        z1 = 0.0
        z2 = 0.0
    }

    @inline(__always)
    public mutating func processSample(_ sample: Float) -> Float {
        let x = sample.isFinite ? Double(sample) : 0.0
        let y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        return Float(y)
    }

    public mutating func processInPlace(_ samples: inout [Float]) {
        guard !samples.isEmpty else { return }
        samples.withUnsafeMutableBufferPointer { buf in
            guard let base = buf.baseAddress else { return }
            processInPlace(base, count: buf.count)
        }
    }

    public mutating func processInPlace(_ samples: UnsafeMutablePointer<Float>, count: Int) {
        guard count > 0 else { return }
        for i in 0..<count {
            samples[i] = processSample(samples[i])
        }
    }

    public mutating func process(_ samples: [Float]) -> [Float] {
        var out = samples
        processInPlace(&out)
        return out
    }
}
