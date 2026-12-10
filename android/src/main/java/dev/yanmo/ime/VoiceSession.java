package dev.yanmo.ime;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.inputmethodservice.InputMethodService;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.util.Log;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** One dictation at a time. The main thread owns the editor and session state. */
public final class VoiceSession {
    public static final int IDLE = 0;
    public static final int RECORDING = 1;
    public static final int PROCESSING = 2;
    public static final int POLISHING = 3;
    private static final String TAG = "YanmoVoice";

    private static final int SAMPLE_RATE = 16_000;
    private static final int FRAME_BYTES = 2;
    private static final int WAV_HEADER = 44;
    private static final int WINDOW_BYTES = SAMPLE_RATE * FRAME_BYTES * 24;
    static final int PRE_ROLL_BYTES = SAMPLE_RATE * FRAME_BYTES * 200 / 1000;
    static final int STREAM_CHUNK_BYTES = SAMPLE_RATE * FRAME_BYTES * 320 / 1000;

    public interface Listener {
        void onVoiceState(int state);
        default void onVoicePreview(String text) {}
        default void onVoicePreview(String confirmed, String provisional) {
            String safeConfirmed = confirmed == null ? "" : confirmed;
            String safeProvisional = provisional == null ? "" : provisional;
            onVoicePreview(safeProvisional.isEmpty() ? safeConfirmed : safeConfirmed + safeProvisional);
        }
    }

    interface Recorder {
        void record(ByteArrayOutputStream pcm, BooleanSupplier stopped) throws IOException;
    }

    interface Transcriber {
        String transcribe(byte[] wav, Consumer<String> saveRaw) throws Exception;
    }

    private final InputMethodService host;
    private final Context app;
    private final String speechPackage;
    private final Listener listener;
    private final Recorder recorder;
    private final BooleanSupplier composing;
    private final Transcriber transcriber;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService asrWorker = Executors.newSingleThreadExecutor();
    private final ExecutorService learning = Executors.newSingleThreadExecutor();
    private final Runnable correctionTimeout = this::finishCorrection;
    private CorrectionWindow correction;
    private Recording active;
    private volatile boolean destroyed;

    public VoiceSession(InputMethodService host, String speechPackage, Listener listener) {
        this(host, speechPackage, listener, VoiceSession::record, null, () -> false);
    }

    VoiceSession(InputMethodService host, String speechPackage, Listener listener, BooleanSupplier composing) {
        this(host, speechPackage, listener, VoiceSession::record, null, composing);
    }

    VoiceSession(InputMethodService host, String speechPackage, Listener listener, Recorder recorder,
                 Transcriber transcriber) {
        this(host, speechPackage, listener, recorder, transcriber, () -> false);
    }

    private VoiceSession(InputMethodService host, String speechPackage, Listener listener, Recorder recorder,
                         Transcriber transcriber, BooleanSupplier composing) {
        this.host = host;
        this.app = host.getApplicationContext();
        this.speechPackage = speechPackage;
        this.listener = listener;
        this.recorder = recorder;
        this.transcriber = transcriber;
        this.composing = composing;
    }

    public boolean isRecording() {
        return getState() == RECORDING;
    }

    public int getState() {
        if (active == null) return IDLE;
        if (active.polishing) return POLISHING;
        return active.stopped ? PROCESSING : RECORDING;
    }

    public boolean start() {
        if (active != null || destroyed) return false;
        InputConnection editor = host.getCurrentInputConnection();
        EditorInfo info = host.getCurrentInputEditorInfo();
        if (editor == null || info == null || info.inputType == InputType.TYPE_NULL || passwordField(info)) {
            Log.i(TAG, "start rejected: editor unavailable or password");
            notice("当前输入框无法使用语音输入");
            return false;
        }
        if (host.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            Log.i(TAG, "start rejected: microphone permission");
            VoiceFailureHistory.record(app, 0, "录音", "MICROPHONE_PERMISSION_DENIED", "");
            notice("请先为言墨开启麦克风权限");
            return false;
        }
        clearCorrection();
        try {
            boolean privateEditor = EditorContext.privateEditor(info);
            EditorContext context = !privateEditor && EditorContext.enabled(app)
                    ? EditorContext.capture(editor) : EditorContext.EMPTY;
            Recording recording = new Recording(Manuscripts.begin(app), editor, info.packageName, context, privateEditor);
            active = recording;
            recording.event("录音开始");
            worker.execute(() -> process(recording));
            listener.onVoicePreview("", "");
            listener.onVoiceState(RECORDING);
            return true;
        } catch (RuntimeException error) {
            Log.w(TAG, "start failed: manuscript");
            VoiceFailureHistory.record(app, 0, "开始听写", "DICTATION_START_FAILED", error.getClass().getSimpleName());
            notice("无法创建文稿");
            return false;
        }
    }

    public void stop() {
        Recording recording = active;
        if (recording == null || recording.stopped) return;
        recording.stopped = true;
        recording.finishRecording = true;
        recording.event("松手，开始处理");
        try {
            Manuscripts.capture(app, recording.id);
        } catch (RuntimeException ignored) {
            // A screenshot failure must not discard the recording or prevent transcription.
        } finally {
            recording.readyToSave.countDown();
        }
        if (Polish.enabled(app) && recording.streamingActive) {
            recording.polishing = true;
            listener.onVoicePreview(recording.lastConfirmedPreview, "");
            listener.onVoiceState(POLISHING);
        } else {
            listener.onVoiceState(PROCESSING);
        }
    }

    public void cancel() {
        Recording recording = active;
        if (recording == null) return;
        recording.editor = null;
        recording.event(recording.stopped ? "处理期间输入连接失效" : "录音取消");
        if (recording.stopped) return;
        recording.stopped = true;
        recording.cancelled = true;
        recording.polishing = false;
        recording.finishRecording = true;
        recording.readyToSave.countDown();
        listener.onVoiceState(PROCESSING);
    }

    public void editorEnded() {
        clearCorrection();
        cancel();
    }

    void editorEnded(String event) {
        if (active != null) active.event(event);
        editorEnded();
    }

    void manualCommit(InputConnection editor, String text) {
        if (correction == null) return;
        long now = SystemClock.uptimeMillis();
        if (now >= correction.deadline) clearCorrection();
        else correction.manualCommit(editor, text, now);
    }

    void submitCorrection(InputConnection editor) {
        if (correction != null && correction.editor == editor && SystemClock.uptimeMillis() < correction.deadline) {
            finishCorrection();
        }
    }

    private void clearCorrection() {
        correction = null;
        main.removeCallbacks(correctionTimeout);
    }

    private void finishCorrection() {
        CorrectionWindow completed = correction;
        clearCorrection();
        if (completed == null || destroyed || composing.getAsBoolean() || !Polish.enabled(app)
                || completed.editor != host.getCurrentInputConnection()) return;
        String edited = completed.corrected();
        if (edited == null) return;
        learning.execute(() -> {
            try {
                List<String> terms = Polish.correctionTerms(app, completed.original, edited, completed.raw);
                if (destroyed || !Polish.enabled(app)) return;
                List<String> added = Lexicon.learn(app, terms, completed.group);
                if (!added.isEmpty()) main.post(() -> {
                    if (!destroyed) notice("已加入词库：" + String.join("、", added));
                });
            } catch (Exception ignored) {
                // An extraction or save failure must not interrupt typing.
            }
        });
    }

    public void destroy() {
        destroyed = true;
        editorEnded();
        worker.shutdown();
        asrWorker.shutdownNow();
        learning.shutdownNow();
    }

    private void process(Recording recording) {
        String textToCommit = null;
        String failure = null;
        String stage = "录音";
        try {
            List<Lexicon.Entry> entries = Collections.emptyList();
            if (!recording.privateEditor) {
                try {
                    entries = Lexicon.list(app);
                } catch (IOException ignored) {
                    // A damaged lexicon must not prevent dictation.
                }
            }
            recording.terms = Lexicon.scoped(entries, recording.group);
            List<String> hotwords = Lexicon.hotwords(entries, recording.group);
            Consumer<String> saveRaw = text -> Manuscripts.raw(app, recording.id, text);
            boolean polishEnabled = Polish.enabled(app);

            String raw;
            byte[] wav;
            if (transcriber == null) {
                LinkedBlockingQueue<StreamEvent> segmentQueue = new LinkedBlockingQueue<>();
                Future<String> asrFuture = asrWorker.submit(
                        () -> transcribeStreamQueue(recording, segmentQueue, hotwords, polishEnabled, saveRaw));
                wav = collectStreaming(recording, segmentQueue);
                if (recording.cancelled) {
                    asrFuture.cancel(true);
                    failure = "录音已取消";
                    raw = "";
                } else if (wav.length <= WAV_HEADER) {
                    asrFuture.cancel(true);
                    failure = "未采集到音频";
                    recording.failure(stage, "EMPTY_AUDIO", "");
                    raw = "";
                } else {
                    stage = "语音识别";
                    raw = awaitAsr(asrFuture);
                }
            } else {
                wav = collect(recording);
                if (recording.cancelled) {
                    failure = "录音已取消";
                    raw = "";
                } else if (wav.length <= WAV_HEADER) {
                    failure = "未采集到音频";
                    recording.failure(stage, "EMPTY_AUDIO", "");
                    raw = "";
                } else {
                    stage = "语音识别";
                    raw = transcriber.transcribe(wav, saveRaw);
                }
            }

            if (failure == null) {
                recording.raw = raw;
                if (raw.trim().isEmpty()) {
                    failure = "未识别到语音";
                    recording.failure(stage, "EMPTY_TRANSCRIPT", "wavBytes=" + wav.length);
                } else if (!polishEnabled) {
                    textToCommit = raw;
                } else {
                    stage = "文字整理";
                    recording.event("开始文字整理");
                    main.post(() -> {
                        if (active == recording && !destroyed && !recording.cancelled && !recording.polishing) {
                            recording.polishing = true;
                            listener.onVoiceState(POLISHING);
                        }
                    });
                    String polished = Polish.generate(app, raw, recording.application,
                            Polish.applicationCategory(recording.application),
                            recording.context, Collections.emptyList());
                    if (polished.trim().isEmpty()) {
                        failure = "文字 API 返回空结果";
                        recording.failure(stage, "EMPTY_POLISH_REPLY", "");
                    } else {
                        stage = "保存成文";
                        Manuscripts.polished(app, recording.id, polished);
                        textToCommit = polished;
                    }
                }
            }
        } catch (LocalAsr.Failure error) {
            failure = asrFailure(error.reason);
            recording.failure(stage, error.reason, error.details.isEmpty() ? "stage=BINDER_BIND" : error.details);
        } catch (Polish.Failure error) {
            failure = error.getMessage();
            recording.failure(stage, "POLISH_FAILED", error.getMessage());
        } catch (Exception error) {
            // Preserve only stage-level diagnostics. Remote exceptions may contain request data.
            failure = stage + "失败";
            recording.failure(stage, "DICTATION_STAGE_FAILED", error.getClass().getSimpleName());
        }
        String result = textToCommit;
        String error = failure;
        main.post(() -> complete(recording, result, error));
    }

    private void complete(Recording recording, String text, String failure) {
        try {
            if (text != null) {
                InputConnection target = recording.editor;
                if (destroyed || target == null || target != host.getCurrentInputConnection()) {
                    failure = "输入框已切换，文字已保存到文稿";
                    recording.failure("写入", "EDITOR_CHANGED", "");
                } else {
                    String committedPrefix;
                    synchronized (recording) {
                        committedPrefix = recording.committedStream.toString();
                    }
                    String remainingToCommit;
                    if (!committedPrefix.isEmpty() && !Polish.enabled(app) && text.startsWith(committedPrefix)) {
                        remainingToCommit = text.substring(committedPrefix.length());
                    } else {
                        remainingToCommit = text;
                    }
                    CorrectionWindow observation = !recording.privateEditor && Polish.enabled(app) && !composing.getAsBoolean()
                            ? CorrectionWindow.beforeWrite(target, text, recording.raw, recording.group,
                                    SystemClock.uptimeMillis()) : null;
                    if (!remainingToCommit.isEmpty() && !target.commitText(remainingToCommit, 1)) {
                        failure = "无法写入输入框，文字已保存到文稿";
                        recording.failure("写入", "EDITOR_COMMIT_REJECTED", "");
                    } else {
                        if (!recording.terms.isEmpty()) worker.execute(() -> {
                            try {
                                Lexicon.recordMatches(app, recording.terms, text);
                            } catch (IOException ignored) {
                                // Frequency updates do not affect delivered text.
                            }
                        });
                        if (observation != null && observation.confirmWrite()) {
                            correction = observation;
                            main.postAtTime(correctionTimeout, observation.deadline);
                        }
                    }
                }
            }
        } catch (RuntimeException error) {
            failure = "无法写入输入框，文字已保存到文稿";
            recording.failure("写入", "EDITOR_COMMIT_FAILED", error.getClass().getSimpleName());
        } finally {
            recording.event(failure == null ? "已写入输入框" : failure);
            try {
                if (!recording.cancelled && recording.failureCode != null) {
                    VoiceFailureHistory.record(app, SystemClock.elapsedRealtime() - recording.startedAt,
                            recording.failureStage, recording.failureCode, recording.failureDetail);
                }
                if (failure != null) Manuscripts.fail(app, recording.id, failure);
                Manuscripts.setMetadata(app, recording.id, recording.application, recording.durationSeconds);
                Manuscripts.saveDiagnostics(app, recording.id, recording.diagnostics.toString());
            } catch (RuntimeException error) {
                // Always release the session when the storage layer reports an error.
                VoiceFailureHistory.record(app, SystemClock.elapsedRealtime() - recording.startedAt,
                        "保存文稿", "MANUSCRIPT_SAVE_FAILED", error.getClass().getSimpleName());
            } finally {
                Manuscripts.end(app, recording.id);
                active = null;
                if (!destroyed) {
                    listener.onVoicePreview("", "");
                    listener.onVoiceState(IDLE);
                }
            }
        }
        if (failure != null && !destroyed && !recording.cancelled) notice(failure);
    }

    private byte[] collect(Recording recording) throws IOException, InterruptedException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        output.write(new byte[WAV_HEADER], 0, WAV_HEADER);
        recorder.record(output, () -> recording.finishRecording);
        if (!recording.finishRecording) {
            main.post(() -> {
                if (active == recording && !recording.stopped) {
                    stop();
                    notice("录音已达到当前可用内存上限，正在处理");
                }
            });
        }
        // Wait until the end of the take has requested its screenshot.
        recording.readyToSave.await();
        byte[] wav = output.toByteArray();
        if (wav.length > WAV_HEADER) {
            new AudioHighPassFilter(SAMPLE_RATE, AudioHighPassFilter.DEFAULT_CUTOFF_HZ)
                    .processPcm16InPlace(wav, WAV_HEADER, wav.length - WAV_HEADER);
        }
        return saveAudio(recording, wav);
    }

    private byte[] collectStreaming(Recording recording, BlockingQueue<StreamEvent> segmentQueue)
            throws IOException, InterruptedException {
        AdaptiveVad vad = new AdaptiveVad(SAMPLE_RATE);
        AudioHighPassFilter highPass = new AudioHighPassFilter(SAMPLE_RATE, AudioHighPassFilter.DEFAULT_CUTOFF_HZ);
        StreamingAudioStream output = new StreamingAudioStream(vad, segmentQueue, highPass);
        output.write(new byte[WAV_HEADER], 0, WAV_HEADER);
        boolean finishSent = false;
        try {
            recorder.record(output, () -> recording.finishRecording);
            if (!recording.finishRecording) {
                main.post(() -> {
                    if (active == recording && !recording.stopped) {
                        stop();
                        notice("录音已达到当前可用内存上限，正在处理");
                    }
                });
            }
            if (!recording.cancelled) {
                segmentQueue.offer(output.finishTail());
                finishSent = true;
            }
        } finally {
            if (!finishSent) {
                segmentQueue.offer(StreamEvent.finish(null, null));
            }
        }
        recording.readyToSave.await();
        return saveAudio(recording, output);
    }

    private String transcribeStreamQueue(
            Recording recording,
            BlockingQueue<StreamEvent> segmentQueue,
            List<String> hotwords,
            boolean polishEnabled,
            Consumer<String> saveRaw
    ) throws Exception {
        StringBuilder raw = new StringBuilder();
        try (LocalAsr client = openReadyAsr(recording, hotwords)) {
            boolean streaming = client.supportsStream();
            String sessionId = null;
            boolean streamClosed = false;
            if (streaming) {
                try {
                    sessionId = client.startStream(hotwords, recording.context);
                    recording.streamingActive = true;
                    recording.event("本地识别就绪 · 流式开启");
                } catch (LocalAsr.Failure error) {
                    streaming = false;
                    recording.streamingActive = false;
                    recording.event("流式开启失败，回退分段识别 · " + error.reason);
                }
            }
            boolean fedAnyInSegment = false;
            try {
                while (!recording.cancelled && !destroyed) {
                    StreamEvent event = segmentQueue.take();
                    if (event.kind == EventKind.CHUNK) {
                        if (!streaming) continue;
                        ByteArrayOutputStream coalesced = new ByteArrayOutputStream();
                        if (event.pcm16 != null && event.pcm16.length > 0) {
                            coalesced.write(event.pcm16, 0, event.pcm16.length);
                        }
                        while (!recording.cancelled && !destroyed) {
                            StreamEvent next = segmentQueue.peek();
                            if (next == null || next.kind != EventKind.CHUNK) break;
                            segmentQueue.poll();
                            if (next.pcm16 != null && next.pcm16.length > 0) {
                                coalesced.write(next.pcm16, 0, next.pcm16.length);
                            }
                        }
                        StreamEvent terminal = segmentQueue.peek();
                        if (!recording.cancelled && !destroyed && terminal != null
                                && (terminal.kind == EventKind.SEGMENT_BOUNDARY || terminal.kind == EventKind.FINISH)) {
                            segmentQueue.poll();
                            if (terminal.pcm16 != null && terminal.pcm16.length > 0) {
                                coalesced.write(terminal.pcm16, 0, terminal.pcm16.length);
                            }
                            byte[] mergedTail = coalesced.toByteArray();
                            event = terminal.kind == EventKind.SEGMENT_BOUNDARY
                                    ? StreamEvent.segmentBoundary(mergedTail, terminal.fallbackWav)
                                    : StreamEvent.finish(mergedTail, terminal.fallbackWav);
                        } else {
                            byte[] combined = coalesced.toByteArray();
                            if (combined.length == 0) continue;
                            try {
                                LocalAsr.StreamChunk chunk = client.feedStreamChunk(sessionId, combined);
                                fedAnyInSegment = true;
                                String prior = raw.toString();
                                String confirmedPreview = chunk.confirmed.isEmpty()
                                        ? prior
                                        : AdaptiveVad.joinTranscript(prior, chunk.confirmed);
                                String provisionalPreview = chunk.provisional;
                                recording.lastConfirmedPreview = confirmedPreview;
                                main.post(() -> {
                                    if (active != recording || destroyed || recording.cancelled || recording.stopped) return;
                                    listener.onVoicePreview(confirmedPreview, provisionalPreview);
                                });
                            } catch (Exception error) {
                                streaming = false;
                                recording.streamingActive = false;
                                client.closeStream(sessionId);
                                streamClosed = true;
                                recording.event("流式分块异常，切换分段回退 · " + error.getClass().getSimpleName());
                            }
                            continue;
                        }
                    }

                    EditorContext segContext = EditorContext.of(
                            AdaptiveVad.combineBeforeContext(recording.context.before, raw.toString(), 300),
                            recording.context.after
                    );
                    String recognized = "";
                    if (event.kind == EventKind.SEGMENT_BOUNDARY) {
                        if (streaming) {
                            if (fedAnyInSegment || (event.pcm16 != null && event.pcm16.length > 0)) {
                                try {
                                    recognized = client.finishStream(sessionId, event.pcm16, false);
                                } catch (Exception error) {
                                    streaming = false;
                                    recording.streamingActive = false;
                                    client.closeStream(sessionId);
                                    streamClosed = true;
                                    showFallbackProcessing(recording);
                                    if (event.fallbackWav != null && event.fallbackWav.length > WAV_HEADER) {
                                        recognized = client.transcribeWindow(event.fallbackWav, hotwords, segContext);
                                    } else {
                                        throw error;
                                    }
                                }
                            }
                            if (isBlank(recognized) && event.fallbackWav != null && event.fallbackWav.length > WAV_HEADER) {
                                recognized = client.transcribeWindow(event.fallbackWav, hotwords, segContext);
                            }
                        } else if (event.fallbackWav != null && event.fallbackWav.length > WAV_HEADER) {
                            showFallbackProcessing(recording);
                            recognized = client.transcribeWindow(event.fallbackWav, hotwords, segContext);
                        }
                        appendSegmentResult(recording, raw, recognized, polishEnabled, saveRaw);
                        if (streaming) {
                            EditorContext nextContext = EditorContext.of(
                                    AdaptiveVad.combineBeforeContext(recording.context.before, raw.toString(), 300),
                                    recording.context.after
                            );
                            try {
                                client.resetStream(sessionId, hotwords, nextContext);
                            } catch (Exception error) {
                                streaming = false;
                                recording.streamingActive = false;
                                client.closeStream(sessionId);
                                streamClosed = true;
                                recording.event("流式段切换失败 · " + error.getClass().getSimpleName());
                            }
                        }
                        fedAnyInSegment = false;
                        continue;
                    }

                    // FINISH event
                    if (streaming) {
                        if (fedAnyInSegment || (event.pcm16 != null && event.pcm16.length > 0)) {
                            try {
                                recognized = client.finishStream(sessionId, event.pcm16, true);
                                streamClosed = true;
                            } catch (Exception error) {
                                streaming = false;
                                recording.streamingActive = false;
                                client.closeStream(sessionId);
                                streamClosed = true;
                                showFallbackProcessing(recording);
                                if (event.fallbackWav != null && event.fallbackWav.length > WAV_HEADER) {
                                    recognized = client.transcribeWindow(event.fallbackWav, hotwords, segContext);
                                } else {
                                    throw error;
                                }
                            }
                        } else {
                            client.closeStream(sessionId);
                            streamClosed = true;
                        }
                        if (isBlank(recognized) && event.fallbackWav != null && event.fallbackWav.length > WAV_HEADER) {
                            showFallbackProcessing(recording);
                            recognized = client.transcribeWindow(event.fallbackWav, hotwords, segContext);
                        }
                    } else if (event.fallbackWav != null && event.fallbackWav.length > WAV_HEADER) {
                        showFallbackProcessing(recording);
                        recognized = client.transcribeWindow(event.fallbackWav, hotwords, segContext);
                    }
                    appendSegmentResult(recording, raw, recognized, polishEnabled, saveRaw);
                    break;
                }
            } finally {
                recording.streamingActive = false;
                if (sessionId != null && !streamClosed) {
                    client.closeStream(sessionId);
                }
            }
        }
        return raw.toString();
    }

    private static boolean isBlank(String text) {
        return text == null || text.trim().isEmpty();
    }

    private void showFallbackProcessing(Recording recording) {
        main.post(() -> {
            if (active == recording && !destroyed && !recording.cancelled && recording.stopped && recording.polishing) {
                recording.polishing = false;
                listener.onVoiceState(PROCESSING);
            }
        });
    }

    private void appendSegmentResult(
            Recording recording,
            StringBuilder raw,
            String recognized,
            boolean polishEnabled,
            Consumer<String> saveRaw
    ) {
        if (recognized == null || recognized.trim().isEmpty()) return;
        String prior = raw.toString();
        String delta = AdaptiveVad.joinDelta(prior, recognized);
        String updated = AdaptiveVad.joinTranscript(prior, recognized);
        raw.setLength(0);
        raw.append(updated);
        saveRaw.accept(updated);
        recording.lastConfirmedPreview = updated;
        main.post(() -> {
            if (active != recording || destroyed || recording.cancelled) return;
            listener.onVoicePreview(updated, "");
            if (!polishEnabled && !delta.isEmpty()) {
                InputConnection target = recording.editor;
                if (target != null && target == host.getCurrentInputConnection()
                        && target.commitText(delta, 1)) {
                    synchronized (recording) {
                        recording.committedStream.append(delta);
                    }
                }
            }
        });
    }

    private LocalAsr openReadyAsr(Recording recording, List<String> hotwords) throws LocalAsr.Failure {
        recording.event("连接本地语音识别服务");
        LocalAsr client = new LocalAsr(app, speechPackage, recording::event);
        try {
            client.requireReady();
            int count = client.acceptsHints() ? hotwords.size() : 0;
            boolean hasContext = client.acceptsHints()
                    && (!recording.context.before.isEmpty() || !recording.context.after.isEmpty());
            recording.event("本地识别就绪 · 热词 " + count + " 个 · 光标上下文" + (hasContext ? "已提供" : "未提供"));
            return client;
        } catch (LocalAsr.Failure failure) {
            client.close();
            throw failure;
        }
    }

    private static String awaitAsr(Future<String> future) throws Exception {
        try {
            return future.get();
        } catch (ExecutionException execution) {
            Throwable cause = execution.getCause();
            if (cause instanceof Exception) throw (Exception) cause;
            throw new IOException("语音识别异常", cause);
        }
    }

    enum EventKind { CHUNK, SEGMENT_BOUNDARY, FINISH }

    static final class StreamEvent {
        final EventKind kind;
        final byte[] pcm16;
        final byte[] fallbackWav;

        private StreamEvent(EventKind kind, byte[] pcm16, byte[] fallbackWav) {
            this.kind = kind;
            this.pcm16 = pcm16;
            this.fallbackWav = fallbackWav;
        }

        static StreamEvent chunk(byte[] pcm16) {
            return new StreamEvent(EventKind.CHUNK, pcm16, null);
        }

        static StreamEvent segmentBoundary(byte[] tailPcm16, byte[] fallbackWav) {
            return new StreamEvent(EventKind.SEGMENT_BOUNDARY, tailPcm16, fallbackWav);
        }

        static StreamEvent finish(byte[] tailPcm16, byte[] fallbackWav) {
            return new StreamEvent(EventKind.FINISH, tailPcm16, fallbackWav);
        }
    }

    static final class StreamingAudioStream extends ByteArrayOutputStream {
        private final AdaptiveVad vad;
        private final BlockingQueue<StreamEvent> queue;
        private final AudioHighPassFilter highPass;
        private int hpfOffsetBytes = 0;
        private int vadOffsetBytes = 0;
        private int segmentStartByte = 0;
        private int previewCursorByte = 0;
        private boolean previewAnchored = false;
        private boolean segmentSentAny = false;

        StreamingAudioStream(AdaptiveVad vad, BlockingQueue<StreamEvent> queue) {
            this(vad, queue, null);
        }

        StreamingAudioStream(AdaptiveVad vad, BlockingQueue<StreamEvent> queue, AudioHighPassFilter highPass) {
            this.vad = vad;
            this.queue = queue;
            this.highPass = highPass;
        }

        @Override
        public synchronized void write(byte[] b, int off, int len) {
            super.write(b, off, len);
            if (highPass != null) {
                int availablePcm = count - WAV_HEADER - hpfOffsetBytes;
                int aligned = availablePcm - (availablePcm % FRAME_BYTES);
                if (aligned > 0) {
                    highPass.processPcm16InPlace(buf, WAV_HEADER + hpfOffsetBytes, aligned);
                    hpfOffsetBytes += aligned;
                }
            }
            while (count - WAV_HEADER - vadOffsetBytes >= AdaptiveVad.FRAME_PCM_BYTES) {
                AdaptiveVad.Segment seg = vad.feedPcmFrame(
                        buf, WAV_HEADER + vadOffsetBytes, AdaptiveVad.FRAME_PCM_BYTES, vadOffsetBytes);
                vadOffsetBytes += AdaptiveVad.FRAME_PCM_BYTES;
                if (seg != null) {
                    int tailStart = segmentSentAny ? Math.max(segmentStartByte, previewCursorByte) : seg.startByte;
                    byte[] tailPcm = slicePcm(tailStart, seg.endByte);
                    byte[] fallbackWav = sliceWav(seg.startByte, seg.endByte);
                    if (fallbackWav != null || (tailPcm != null && tailPcm.length > 0)) {
                        queue.offer(StreamEvent.segmentBoundary(tailPcm, fallbackWav));
                    }
                    segmentStartByte = seg.endByte;
                    previewCursorByte = seg.endByte;
                    previewAnchored = false;
                    segmentSentAny = false;
                } else if (vad.hasActiveSpeech()) {
                    if (!previewAnchored) {
                        previewCursorByte = Math.max(segmentStartByte, vadOffsetBytes - PRE_ROLL_BYTES);
                        previewAnchored = true;
                    }
                    while (vadOffsetBytes - previewCursorByte >= STREAM_CHUNK_BYTES) {
                        byte[] chunkPcm = slicePcm(previewCursorByte, previewCursorByte + STREAM_CHUNK_BYTES);
                        if (chunkPcm != null && chunkPcm.length > 0) {
                            queue.offer(StreamEvent.chunk(chunkPcm));
                        }
                        previewCursorByte += STREAM_CHUNK_BYTES;
                        segmentSentAny = true;
                    }
                } else if (!segmentSentAny) {
                    previewAnchored = false;
                }
            }
        }

        synchronized StreamEvent finishTail() {
            int totalPcm = Math.max(0, count - WAV_HEADER);
            AdaptiveVad.Segment seg = vad.finish(totalPcm);
            if (seg != null) {
                int tailStart = segmentSentAny ? Math.max(segmentStartByte, previewCursorByte) : seg.startByte;
                byte[] tailPcm = slicePcm(tailStart, seg.endByte);
                byte[] fallbackWav = sliceWav(seg.startByte, seg.endByte);
                return StreamEvent.finish(tailPcm, fallbackWav);
            }
            if (segmentSentAny) {
                byte[] tailPcm = slicePcm(previewCursorByte, totalPcm);
                byte[] fallbackWav = sliceWav(segmentStartByte, totalPcm);
                return StreamEvent.finish(tailPcm, fallbackWav);
            }
            return StreamEvent.finish(null, null);
        }

        private byte[] slicePcm(int startPcmByte, int endPcmByte) {
            int totalPcm = Math.max(0, count - WAV_HEADER);
            int s = Math.max(0, Math.min(totalPcm, startPcmByte));
            int e = Math.max(s, Math.min(totalPcm, endPcmByte));
            int len = e - s;
            if (len <= 0) return null;
            byte[] pcm = new byte[len];
            System.arraycopy(buf, WAV_HEADER + s, pcm, 0, len);
            return pcm;
        }

        private byte[] sliceWav(int startPcmByte, int endPcmByte) {
            int totalPcm = Math.max(0, count - WAV_HEADER);
            int s = Math.max(0, Math.min(totalPcm, startPcmByte));
            int e = Math.max(s, Math.min(totalPcm, endPcmByte));
            int len = e - s;
            if (len <= 0) return null;
            byte[] wav = new byte[WAV_HEADER + len];
            System.arraycopy(buf, WAV_HEADER + s, wav, WAV_HEADER, len);
            writeHeader(wav);
            return wav;
        }
    }

    private byte[] saveAudio(Recording recording, ByteArrayOutputStream output) {
        return saveAudio(recording, output.toByteArray());
    }

    private byte[] saveAudio(Recording recording, byte[] wav) {
        if (wav.length > WAV_HEADER) {
            recording.durationSeconds = (wav.length - WAV_HEADER) / (double) (SAMPLE_RATE * FRAME_BYTES);
            writeHeader(wav);
            Manuscripts.saveAudio(app, recording.id, wav);
        }
        return wav;
    }

    private static void record(ByteArrayOutputStream output, BooleanSupplier stopped) throws IOException {
        if (stopped.getAsBoolean()) return;
        int byteLimit = recordingByteLimit();
        if (byteLimit <= WAV_HEADER) throw new IOException("Not enough heap for recording");
        int minBuffer = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (minBuffer <= 0) throw new IOException("Unsupported recording format");
        byte[] buffer = new byte[3200];
        AudioRecord mic = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(minBuffer, buffer.length));
        boolean micStopped = false;
        try {
            if (mic.getState() != AudioRecord.STATE_INITIALIZED) throw new IOException("Microphone unavailable");
            mic.startRecording();
            if (mic.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IOException("Microphone unavailable");
            while (!stopped.getAsBoolean() && output.size() < byteLimit) {
                int available = Math.min(buffer.length, byteLimit - output.size());
                int count = mic.read(buffer, 0, available, AudioRecord.READ_NON_BLOCKING);
                if (count > 0 && count % FRAME_BYTES == 0) {
                    output.write(buffer, 0, count);
                } else if (count == 0) {
                    SystemClock.sleep(10);
                } else {
                    throw new IOException("Microphone read failed");
                }
            }
            if (mic.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                mic.stop();
                micStopped = true;
            }
            for (int drains = 0; drains < 32 && output.size() < byteLimit; drains++) {
                int available = Math.min(buffer.length, byteLimit - output.size());
                int count = mic.read(buffer, 0, available, AudioRecord.READ_NON_BLOCKING);
                if (count > 0 && count % FRAME_BYTES == 0) {
                    output.write(buffer, 0, count);
                } else {
                    break;
                }
            }
        } finally {
            try {
                if (!micStopped && mic.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) mic.stop();
            } finally {
                mic.release();
            }
        }
    }

    private static int recordingByteLimit() {
        Runtime runtime = Runtime.getRuntime();
        long used = runtime.totalMemory() - runtime.freeMemory();
        long available = Math.max(0, runtime.maxMemory() - used);
        // Leave headroom for the growing buffer, its final WAV copy, SQLite binding,
        // and work by the keyboard while dictation is active.
        long pcmBudget = Math.min(available / 8, Integer.MAX_VALUE - WAV_HEADER);
        return WAV_HEADER + (int) (pcmBudget - pcmBudget % FRAME_BYTES);
    }

    private String transcribe(Recording recording, byte[] wav, Consumer<String> saveRaw,
                              List<String> hotwords) throws Exception {
        StringBuilder raw = new StringBuilder();
        EditorContext context = recording.context;
        recording.event("连接本地语音识别服务");
        try (LocalAsr client = new LocalAsr(app, speechPackage, recording::event)) {
            client.requireReady();
            int count = client.acceptsHints() ? hotwords.size() : 0;
            boolean hasContext = client.acceptsHints() && (!context.before.isEmpty() || !context.after.isEmpty());
            recording.event("本地识别就绪 · 热词 " + count + " 个 · 光标上下文" + (hasContext ? "已提供" : "未提供"));
            byte[] window = new byte[WAV_HEADER + Math.min(WINDOW_BYTES, wav.length - WAV_HEADER)];
            for (int offset = WAV_HEADER; offset < wav.length; offset += WINDOW_BYTES) {
                int length = Math.min(WINDOW_BYTES, wav.length - offset);
                if (window.length != WAV_HEADER + length) window = new byte[WAV_HEADER + length];
                System.arraycopy(wav, offset, window, WAV_HEADER, length);
                writeHeader(window);
                String recognized = client.transcribeWindow(window, hotwords, context);
                if (!recognized.trim().isEmpty()) {
                    if (raw.length() > 0) raw.append('\n');
                    raw.append(recognized);
                    saveRaw.accept(raw.toString());
                }
            }
        }
        return raw.toString();
    }

    static void writeHeader(byte[] wav) {
        ByteBuffer header = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN);
        header.put("RIFF".getBytes(StandardCharsets.US_ASCII)).putInt(wav.length - 8);
        header.put("WAVEfmt ".getBytes(StandardCharsets.US_ASCII)).putInt(16);
        header.putShort((short) 1).putShort((short) 1); // PCM, mono
        header.putInt(SAMPLE_RATE).putInt(SAMPLE_RATE * FRAME_BYTES);
        header.putShort((short) FRAME_BYTES).putShort((short) 16);
        header.put("data".getBytes(StandardCharsets.US_ASCII)).putInt(wav.length - WAV_HEADER);
    }

    private static boolean passwordField(EditorInfo info) {
        int type = info.inputType & (InputType.TYPE_MASK_CLASS | InputType.TYPE_MASK_VARIATION);
        return type == (InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD)
                || type == (InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD)
                || type == (InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD)
                || type == (InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD);
    }

    private static String asrFailure(String reason) {
        switch (reason) {
            case "SERVICE_NOT_INSTALLED": return "未安装本地语音识别服务";
            case "SIGNATURE_MISMATCH": return "言墨和语音识别服务需要使用同一签名";
            case "ACCESS_DENIED": return "言墨没有访问本地语音识别服务的权限";
            case "SERVICE_NOT_AVAILABLE": return "已安装的应用未提供本地语音识别服务";
            case "BIND_FAILED":
                if ("HONOR".equalsIgnoreCase(android.os.Build.MANUFACTURER)) {
                    return "无法连接本地语音识别服务。请在系统「应用启动管理」中为 AI SDK 开启「允许关联启动」";
                }
                return "无法启动本地语音识别服务，请检查系统应用启动设置";
            case "UNSUPPORTED_DEVICE": return "当前设备不支持本地 HTP 语音识别";
            case "MODELS_NOT_INSTALLED":
            case "RUNTIME_NOT_INSTALLED": return "请先安装本地语音识别模型和运行时";
            case "DISCONNECTED": return "本地语音识别服务已断开";
            case "CONNECT_TIMEOUT": return "本地语音识别服务已断开";
            case "TIMEOUT": return "本地语音识别超时";
            case "BUSY": return "本地语音识别服务正忙";
            default: return "本地语音识别失败";
        }
    }

    private void notice(String message) {
        Toast.makeText(host, message, Toast.LENGTH_SHORT).show();
    }

    private static final class Recording {
        final String id;
        final String application;
        final String group;
        final EditorContext context;
        final boolean privateEditor;
        final long startedAt = SystemClock.elapsedRealtime();
        final StringBuffer diagnostics = new StringBuffer();
        String failureStage;
        String failureCode;
        String failureDetail;
        String raw;
        double durationSeconds;
        final StringBuilder committedStream = new StringBuilder();
        List<Lexicon.Entry> terms = Collections.emptyList();
        final CountDownLatch readyToSave = new CountDownLatch(1);
        InputConnection editor;
        boolean stopped;
        boolean polishing;
        volatile boolean streamingActive;
        volatile String lastConfirmedPreview = "";
        volatile boolean finishRecording;
        volatile boolean cancelled;

        synchronized void failure(String stage, String code, String detail) {
            failureStage = stage;
            failureCode = code;
            failureDetail = detail;
            String message = "失败代码 " + code + (detail.isEmpty() ? "" : " · " + detail);
            Log.w(TAG, message);
            diagnostics.append('+').append(SystemClock.elapsedRealtime() - startedAt)
                    .append(" ms  ").append(message).append('\n');
        }

        synchronized void event(String message) {
            Log.i(TAG, message);
            if (diagnostics.length() < 2_048) {
                diagnostics.append('+').append(SystemClock.elapsedRealtime() - startedAt)
                        .append(" ms  ").append(message).append('\n');
            }
        }

        Recording(String id, InputConnection editor, String application, EditorContext context, boolean privateEditor) {
            this.id = id;
            this.application = application;
            this.group = Lexicon.applicationGroup(application);
            this.context = context;
            this.privateEditor = privateEditor;
            this.editor = editor;
        }
    }
}
