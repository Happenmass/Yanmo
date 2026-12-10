package dev.yanmo.ime;

/**
 * 2nd-order Butterworth high-pass biquad filter (Direct Form II Transposed, double internal state)
 * matching Mac's {@code AudioHighPassFilter.swift} and {@code contracts/audio-preprocess-params.json}.
 */
final class AudioHighPassFilter {
    static final int SAMPLE_RATE = 16_000;
    static final double DEFAULT_CUTOFF_HZ = 80.0;
    static final int DEFAULT_ORDER = 2;

    final double sampleRate;
    final double cutoffHz;

    private final double b0;
    private final double b1;
    private final double b2;
    private final double a1;
    private final double a2;
    private double z1 = 0.0;
    private double z2 = 0.0;

    AudioHighPassFilter() {
        this(SAMPLE_RATE, DEFAULT_CUTOFF_HZ);
    }

    AudioHighPassFilter(double sampleRate, double cutoffHz) {
        double safeRate = Math.max(1.0, sampleRate);
        double safeCutoff = Math.min(Math.max(1.0, cutoffHz), safeRate * 0.45);
        this.sampleRate = safeRate;
        this.cutoffHz = safeCutoff;

        double w0 = 2.0 * Math.PI * safeCutoff / safeRate;
        double cosW0 = Math.cos(w0);
        double sinW0 = Math.sin(w0);
        double alpha = sinW0 / Math.sqrt(2.0); // Q = 1 / sqrt(2) for 2nd-order Butterworth
        double a0 = 1.0 + alpha;

        this.b0 = (1.0 + cosW0) / (2.0 * a0);
        this.b1 = -(1.0 + cosW0) / a0;
        this.b2 = this.b0;
        this.a1 = (-2.0 * cosW0) / a0;
        this.a2 = (1.0 - alpha) / a0;
    }

    void reset() {
        z1 = 0.0;
        z2 = 0.0;
    }

    double processSample(double x) {
        double safeX = Double.isFinite(x) ? x : 0.0;
        double y = b0 * safeX + z1;
        z1 = b1 * safeX - a1 * y + z2;
        z2 = b2 * safeX - a2 * y;
        return y;
    }

    void processPcm16InPlace(byte[] pcm, int offset, int length) {
        int samples = length / 2;
        for (int i = 0; i < samples; i++) {
            int idx = offset + i * 2;
            short raw = (short) ((pcm[idx] & 0xff) | (pcm[idx + 1] << 8));
            double y = processSample(raw / 32768.0);
            double clamped = Math.max(-1.0, Math.min(1.0, y));
            int quantized = (int) Math.round(clamped * 32767.0);
            if (quantized > 32767) quantized = 32767;
            else if (quantized < -32768) quantized = -32768;
            short out = (short) quantized;
            pcm[idx] = (byte) (out & 0xff);
            pcm[idx + 1] = (byte) ((out >> 8) & 0xff);
        }
    }
}
