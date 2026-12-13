import { shouldRunSecondaryAsr, type InferenceClient, type InferenceTaskPayload } from './inference';
import { maxAudioBytes, NativeBridge, TaskAudio } from './processes';
import { joinTranscript, joinTranscriptDelta } from './prompts';
import { Action, ASRResult, SECONDARY_ASR_MODEL, Settings } from './shared';

const maxPreviewPendingBytes = 1_024_000; // 32 s of 16 kHz 16-bit mono PCM (covers 24 s AdaptiveVad maxSegmentMs)

export interface FinishedRecording {
  path?: string;
  audioBase64?: string;
  seconds?: number;
  emittedSegments?: number;
  tailAudioBase64?: string;
  tailPreviewPcm16Base64?: string;
}

export interface StreamSegmentResult {
  text: string;
  engine: string;
  language: string | null;
  languageSource: ASRResult['language_source'];
}

export interface DictationSessionHost {
  isValid(): boolean;
  isRecording(): boolean;
  payload(operation: InferenceTaskPayload['operation']): InferenceTaskPayload;
  onTranscriptUpdated(original: string, asrResults: ASRResult[], liveTranscript: string): void;
  onPreviewUpdated(liveTranscript: string, liveProvisional: string): void;
  onDurationUpdated(seconds: number): void;
}

/**
 * Owns live recording streaming state (VAD segments, incremental ASR preview stream,
 * on-demand WAV fallback fetch, and stream teardown) for a single dictation/voiceTranslation task.
 */
export class DictationSession {
  recordingFinished = false;
  pretranscribed = false;
  original = '';
  asrResults: ASRResult[] = [];
  audio?: TaskAudio;
  committedStreamText = '';
  streamDestinationName = '';
  streamAppKey = '';

  private segmentChain?: Promise<void>;
  private emittedSegments = 0;
  private streamEngine = '';
  private streamLanguages = new Set<string>();
  private streamLanguage: string | null = null;
  private streamLanguageSource?: ASRResult['language_source'];
  private streamError?: string;

  private previewEnabled = false;
  private previewSessionId: string | null = null;
  private previewStartPromise?: Promise<string | null>;
  private previewReady?: Promise<string | null>;
  private previewSegmentIndex = 0;
  private previewSegmentDropped = false;
  private previewAbort?: AbortController;
  private previewPendingChunks: Buffer[] = [];
  private previewPendingBytes = 0;
  private previewDrainPromise?: Promise<void>;
  private previewFedAudio = false;
  private previewFinishing = false;
  private previewClosed = false;
  private previewConfirmed = '';
  private previewProvisional = '';

  constructor(
    readonly taskId: string,
    readonly action: Action,
    readonly settings: Settings,
    readonly abort: AbortController,
    private readonly native: NativeBridge,
    private readonly inference: InferenceClient,
    private readonly host: DictationSessionHost,
  ) {}

  private get operation(): 'dictation' | 'voiceTranslation' {
    return this.action === 'voiceTranslation' ? 'voiceTranslation' : 'dictation';
  }

  get canStreamFinish(): boolean {
    return Boolean(this.previewEnabled && this.inference.finishAsrStream);
  }

  get liveTranscript(): string {
    return this.canStreamFinish
      ? joinTranscript(this.original, this.previewConfirmed)
      : this.original;
  }

  async start(writeToFocus: boolean): Promise<void> {
    const taskPayload = this.host.payload(this.operation);
    const livePreview = Boolean(
      this.inference.startAsrStream
      && this.inference.feedAsrStreamChunk
      && taskPayload.online.asr === undefined
      && taskPayload.acpm.asrModel !== SECONDARY_ASR_MODEL
      && writeToFocus,
    );
    await this.native.call('record.start', {
      device: this.settings.microphone,
      taskId: this.taskId,
      streamingVad: Boolean(this.inference.transcribeSegment),
      livePreview,
    });
    if (!this.host.isValid()) return;
    if (livePreview) {
      this.previewEnabled = true;
      this.previewSegmentIndex = 0;
      this.previewSegmentDropped = false;
      this.previewAbort = new AbortController();
      this.previewPendingChunks = [];
      this.previewPendingBytes = 0;
      const startPromise = this.inference.startAsrStream!(this.host.payload(this.operation), '', this.abort.signal)
        .then(res => {
          const sessionId = res?.sessionId ?? null;
          if (this.previewClosed) return sessionId;
          this.previewSessionId = sessionId;
          if (!sessionId) {
            this.previewEnabled = false;
            this.previewPendingChunks = [];
            this.previewPendingBytes = 0;
          } else if (this.canDrainPreview() && this.previewPendingChunks.length > 0) {
            void this.drainPreviewChunks();
          }
          return sessionId;
        })
        .catch(() => {
          if (!this.previewClosed) {
            this.previewEnabled = false;
            this.previewSessionId = null;
            this.previewPendingChunks = [];
            this.previewPendingBytes = 0;
          }
          return null;
        });
      this.previewStartPromise = startPromise;
      this.previewReady = startPromise;
    }
  }

  onAudioSegment(audioBase64?: string, tailPreviewPcm16Base64?: string): void {
    if (!this.host.isValid() || this.recordingFinished || this.abort.signal.aborted || !audioBase64) return;
    if (!this.inference.transcribeSegment && !this.inference.finishAsrStream) return;
    this.emittedSegments += 1;
    this.previewSegmentIndex += 1;
    const segDropped = this.previewSegmentDropped;
    this.previewSegmentDropped = false;
    const pendingChunks = this.previewPendingChunks.splice(0);
    this.previewPendingBytes = 0;
    if (!segDropped && tailPreviewPcm16Base64) {
      const extra = Buffer.from(tailPreviewPcm16Base64, 'base64');
      if (extra.length) pendingChunks.push(extra);
    }
    const segTailPcm = !segDropped && pendingChunks.length ? Buffer.concat(pendingChunks) : undefined;
    this.previewConfirmed = '';
    this.previewProvisional = '';
    const wav = Buffer.from(audioBase64, 'base64');

    if (this.previewEnabled && this.inference.finishAsrStream) {
      const prevReady = this.previewReady;
      const prevDrain = this.previewDrainPromise;
      let releaseNextSegment!: (id: string | null) => void;
      this.previewReady = new Promise<string | null>(resolve => { releaseNextSegment = resolve; });
      this.host.onPreviewUpdated(this.original, '');
      this.segmentChain = (this.segmentChain ?? Promise.resolve()).then(async () => {
        let nextSessionId: string | null = null;
        try {
          const sessionId = await prevReady;
          await prevDrain;
          const hadAudio = Boolean(this.previewFedAudio || (segTailPcm?.length ?? 0) > 0);
          this.previewFedAudio = false;
          if (!this.host.isValid() || this.abort.signal.aborted) {
            return;
          }
          let finalized = false;
          if (sessionId && this.previewEnabled && hadAudio && !segDropped) {
            try {
              const seg = await this.inference.finishAsrStream!(
                this.host.payload(this.operation),
                sessionId,
                {
                  pcm16Base64: segTailPcm?.length ? segTailPcm.toString('base64') : undefined,
                  closeAfter: false,
                },
                this.abort.signal,
              );
              if (seg?.text) {
                await this.commitSegmentResult(seg);
                finalized = true;
              }
            } catch {
              // Fall back to full-segment WAV transcription below.
            }
          }
          if (!this.host.isValid() || this.abort.signal.aborted) {
            return;
          }
          if (!finalized) {
            await this.handleAudioSegment(wav);
          }
          if (!this.host.isValid() || this.abort.signal.aborted || !sessionId || !this.previewEnabled) {
            return;
          }
          if (this.inference.resetAsrStream) {
            try {
              await this.inference.resetAsrStream(this.host.payload(this.operation), sessionId, this.original, this.abort.signal);
              nextSessionId = sessionId;
              return;
            } catch {
              this.stopPreviewStream();
              return;
            }
          }
          if (segDropped && hadAudio) {
            this.stopPreviewStream();
            return;
          }
          nextSessionId = sessionId;
        } catch (error) {
          nextSessionId = null;
          this.stopPreviewStream();
          if (!this.abort.signal.aborted && this.host.isValid()) {
            this.streamError ??= error instanceof Error ? error.message : '语音识别失败。';
          }
        } finally {
          releaseNextSegment(nextSessionId);
        }
      });
      return;
    }

    this.host.onPreviewUpdated(this.original, '');
    this.previewAbort?.abort();
    this.previewAbort = new AbortController();
    if (this.previewEnabled && this.inference.resetAsrStream) {
      const prevReady = this.previewReady;
      this.previewReady = Promise.resolve(prevReady).then(async sessionId => {
        if (!sessionId || !this.previewEnabled || !this.host.isValid() || this.abort.signal.aborted) return sessionId ?? null;
        await this.inference.resetAsrStream!(this.host.payload(this.operation), sessionId, this.original, this.abort.signal).catch(() => {});
        return sessionId;
      });
    }
    this.segmentChain = (this.segmentChain ?? Promise.resolve()).then(() => this.handleAudioSegment(wav));
  }

  onPreviewChunk(segmentIndex: number | undefined, pcm16Base64?: string): void {
    if (!this.host.isValid() || this.recordingFinished || this.abort.signal.aborted || !this.previewEnabled || !pcm16Base64) return;
    if ((segmentIndex ?? 0) !== this.previewSegmentIndex) return;
    if (this.previewSegmentDropped && this.inference.finishAsrStream) return;
    const chunk = Buffer.from(pcm16Base64, 'base64');
    if (!chunk.length) return;
    this.previewPendingBytes += chunk.length;
    this.previewPendingChunks.push(chunk);
    if (!this.previewFinishing) {
      let droppedAny = false;
      while (this.previewPendingBytes > maxPreviewPendingBytes && this.previewPendingChunks.length > 1) {
        const dropped = this.previewPendingChunks.shift()!;
        this.previewPendingBytes -= dropped.length;
        droppedAny = true;
      }
      if (droppedAny) {
        this.previewSegmentDropped = true;
        if (this.inference.finishAsrStream) {
          this.previewPendingChunks = [];
          this.previewPendingBytes = 0;
          return;
        }
      }
      if (this.host.isRecording()) void this.drainPreviewChunks();
    }
  }

  beginFinishing(): boolean {
    const canStream = this.canStreamFinish;
    if (canStream) {
      this.previewFinishing = true;
      this.previewProvisional = '';
    } else {
      this.stopPreviewStream();
    }
    return canStream;
  }

  async finalizeRecording(canStreamFinish: boolean, secondsElapsed: number, onRecordFinishDispatched?: () => void): Promise<void> {
    const streamingActive = Boolean(this.previewEnabled || this.emittedSegments > 0);
    const includeWav = !streamingActive;
    const keepForArchive = Boolean(this.settings.keepHistory || streamingActive);
    const finishPromise = this.native.call('record.finish', {
      includeWav,
      keepForArchive,
    });
    onRecordFinishDispatched?.();
    const result = await finishPromise;
    this.audio = result.path;
    const emittedSegments = result.emittedSegments ?? 0;
    const tailAudioBase64 = result.tailAudioBase64;
    const tailPreviewPcm16Base64 = result.tailPreviewPcm16Base64;
    if (!this.host.isValid()) return;

    if (!this.audio && typeof result.audioBase64 === 'string') {
      this.audio = this.decodeWavBase64(result.audioBase64);
    }
    if (typeof result.seconds === 'number' && Number.isFinite(result.seconds) && result.seconds >= 0) {
      this.host.onDurationUpdated(result.seconds);
    }
    const effectiveSeconds = typeof result.seconds === 'number' && Number.isFinite(result.seconds) && result.seconds >= 0
      ? result.seconds
      : secondsElapsed;

    this.recordingFinished = true;
    await this.segmentChain;
    if (!this.host.isValid()) return;

    let streamTailFinalized = false;
    if (canStreamFinish) {
      await this.previewDrainPromise;
      if (!this.host.isValid()) return;
      const pendingChunks = this.previewPendingChunks.splice(0);
      this.previewPendingBytes = 0;
      if (tailPreviewPcm16Base64 && !this.previewSegmentDropped) {
        const extra = Buffer.from(tailPreviewPcm16Base64, 'base64');
        if (extra.length) pendingChunks.push(extra);
      }
      const finalTailPcm = !this.previewSegmentDropped && pendingChunks.length ? Buffer.concat(pendingChunks) : undefined;
      const sessionId = await Promise.resolve(this.previewReady).catch(() => null);
      if (this.host.isValid() && this.previewEnabled && !this.previewSegmentDropped && sessionId && (this.previewFedAudio || (finalTailPcm?.length ?? 0) > 0)) {
        try {
          const seg = await this.inference.finishAsrStream!(
            this.host.payload(this.operation),
            sessionId,
            {
              pcm16Base64: finalTailPcm?.length ? finalTailPcm.toString('base64') : undefined,
              closeAfter: true,
            },
            this.abort.signal,
          );
          if (seg) {
            this.previewClosed = true;
            this.previewSessionId = null;
            this.previewEnabled = false;
            this.previewConfirmed = '';
            this.previewProvisional = '';
            this.host.onPreviewUpdated(this.original, '');
            if (seg.text) {
              await this.commitSegmentResult(seg);
              streamTailFinalized = true;
            }
          }
        } catch {
          // Fall back to WAV transcription below.
        }
      }
      this.stopPreviewStream();
    }

    if (!this.host.isValid()) return;
    const streamedCount = Math.max(emittedSegments, this.emittedSegments);
    if (streamedCount > 0 || streamTailFinalized) {
      if (!streamTailFinalized && tailAudioBase64 && this.inference.transcribeSegment) {
        await this.handleAudioSegment(Buffer.from(tailAudioBase64, 'base64'));
      }
      if (!this.host.isValid()) return;
      if (this.original.trim()) {
        this.pretranscribed = true;
      } else if (streamedCount > 0) {
        if (this.streamError) throw new Error(this.streamError);
        throw new Error('没有识别到语音，请靠近麦克风后重试。');
      } else if (effectiveSeconds < 0.35) {
        throw new Error('录音太短，请再说一句。');
      }
    } else if (effectiveSeconds < 0.35) {
      throw new Error('录音太短，请再说一句。');
    }

    const needsSecondaryAudio = Boolean(
      this.pretranscribed
      && !this.audio
      && shouldRunSecondaryAsr(this.host.payload(this.operation), this.asrResults),
    );

    // If full-clip transcription or secondary ASR review is needed and WAV was skipped in record.finish, fetch on demand.
    if ((!this.pretranscribed || needsSecondaryAudio) && !this.audio) {
      try {
        const fetched = await this.native.call('audio.fetch', { taskId: this.taskId });
        if (!this.host.isValid()) return;
        if (typeof fetched.audioBase64 === 'string') {
          this.audio = this.decodeWavBase64(fetched.audioBase64);
        } else if (!this.pretranscribed) {
          throw new Error('缺少录音文件。');
        }
      } catch (error) {
        if (!this.host.isValid()) return;
        if (!this.pretranscribed) throw error;
      }
    }
  }

  cancel(): void {
    this.recordingFinished = true;
    this.stopPreviewStream();
  }

  stopPreviewStream(): void {
    this.previewEnabled = false;
    this.previewFinishing = false;
    this.previewAbort?.abort();
    this.previewPendingChunks = [];
    this.previewPendingBytes = 0;
    this.previewConfirmed = '';
    this.previewProvisional = '';
    if (this.host.isValid()) this.host.onPreviewUpdated(this.original, '');
    if (!this.inference.closeAsrStream || this.previewClosed) return;
    this.previewClosed = true;
    const payload = this.host.payload(this.operation);
    const closePromise = this.previewSessionId
      ? this.inference.closeAsrStream(payload, this.previewSessionId)
      : Promise.resolve(this.previewStartPromise).then(id => (id ? this.inference.closeAsrStream!(payload, id) : undefined));
    this.previewSessionId = null;
    void closePromise.catch(() => {});
  }

  private decodeWavBase64(audioBase64: string): Buffer<ArrayBuffer> {
    if (!audioBase64.length || audioBase64.length > Math.ceil(maxAudioBytes / 3) * 4) {
      throw new Error('音频大小无效，请分段处理。');
    }
    const wav = Buffer.from(audioBase64, 'base64');
    if (!wav.length || wav.length > maxAudioBytes) {
      throw new Error('音频大小无效，请分段处理。');
    }
    return wav;
  }

  private async commitSegmentResult(seg: StreamSegmentResult): Promise<void> {
    if (!this.host.isValid() || this.abort.signal.aborted || !seg.text) return;
    const delta = joinTranscriptDelta(this.original, seg.text);
    this.original = joinTranscript(this.original, seg.text);
    this.streamEngine = seg.engine;
    if (seg.language && seg.languageSource === 'detected') {
      this.streamLanguages.add(seg.language);
    }
    this.streamLanguage = this.streamLanguages.size === 1 ? [...this.streamLanguages][0] : null;
    this.streamLanguageSource = this.streamLanguage ? 'detected' : 'unknown';
    this.asrResults = [{
      engine_name: this.streamEngine || this.settings.acpm.asrModel,
      transcript: this.original,
      language: this.streamLanguage ?? null,
      language_source: this.streamLanguageSource ?? 'unknown',
    }];
    this.host.onTranscriptUpdated(
      this.original,
      this.asrResults,
      joinTranscript(this.original, this.previewConfirmed || ''),
    );
    const directCommit = this.action === 'dictation' && !this.settings.polishEnabled;
    if (directCommit && delta) {
      const resp = await this.native.call('insert', { text: delta });
      if (this.host.isValid()) {
        this.committedStreamText += delta;
        if (resp.name) this.streamDestinationName = resp.name;
        if (resp.appKey) this.streamAppKey = resp.appKey;
      }
    }
  }

  private async handleAudioSegment(wav: Buffer<ArrayBuffer>): Promise<void> {
    if (!this.host.isValid() || this.abort.signal.aborted || !this.inference.transcribeSegment || !wav.length) return;
    try {
      const seg = await this.inference.transcribeSegment(
        this.host.payload(this.operation),
        wav,
        this.original,
        this.abort.signal,
      );
      await this.commitSegmentResult(seg);
    } catch (error) {
      if (this.abort.signal.aborted || !this.host.isValid()) return;
      this.streamError = error instanceof Error ? error.message : '语音识别失败。';
    }
  }

  private canDrainPreview(): boolean {
    return Boolean(
      this.previewEnabled
      && !this.previewFinishing
      && !this.abort.signal.aborted
      && !(this.inference.finishAsrStream && this.previewSegmentDropped)
      && this.inference.feedAsrStreamChunk
      && this.host.isValid()
      && this.host.isRecording(),
    );
  }

  private drainPreviewChunks(): Promise<void> {
    if (this.previewDrainPromise || !this.canDrainPreview() || this.previewPendingChunks.length === 0) {
      return this.previewDrainPromise ?? Promise.resolve();
    }
    const drainSegIdx = this.previewSegmentIndex;
    const readyPromise = this.previewReady;
    const run = this.runPreviewDrain(drainSegIdx, readyPromise).finally(() => {
      if (this.previewDrainPromise === run) {
        this.previewDrainPromise = undefined;
      }
      if (this.canDrainPreview() && this.previewPendingChunks.length > 0) {
        void this.drainPreviewChunks();
      }
    });
    this.previewDrainPromise = run;
    return run;
  }

  private async runPreviewDrain(drainSegIdx: number, readyPromise?: Promise<string | null>): Promise<void> {
    while (
      this.canDrainPreview()
      && this.previewSegmentIndex === drainSegIdx
      && this.previewPendingChunks.length > 0
    ) {
      const sessionId = await readyPromise;
      if (this.previewSegmentIndex !== drainSegIdx) break;
      if (!sessionId || !this.host.isValid() || !this.previewEnabled) {
        this.previewPendingChunks = [];
        this.previewPendingBytes = 0;
        break;
      }
      if (!this.canDrainPreview() || this.previewPendingChunks.length === 0) break;
      const signal = (this.previewAbort ?? this.abort).signal;
      const combined = Buffer.concat(this.previewPendingChunks.splice(0));
      this.previewPendingBytes = 0;
      let res: { confirmedText: string; provisionalText: string } | null = null;
      try {
        this.previewFedAudio = true;
        res = await this.inference.feedAsrStreamChunk!(
          this.host.payload(this.operation),
          sessionId,
          combined.toString('base64'),
          signal,
        );
      } catch {
        if (signal.aborted || this.abort.signal.aborted || !this.host.isValid()) {
          break;
        }
        this.stopPreviewStream();
        break;
      }
      if (this.previewSegmentIndex !== drainSegIdx || !this.canDrainPreview() || !res) break;
      this.previewConfirmed = res.confirmedText;
      this.previewProvisional = res.provisionalText;
      this.host.onPreviewUpdated(
        joinTranscript(this.original, this.previewConfirmed),
        this.previewProvisional,
      );
    }
  }
}
