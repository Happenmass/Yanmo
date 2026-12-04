import { readFile } from 'node:fs/promises';
import type { TaskAudio } from './processes';
import {
  AcpmHttpTransport,
  type AcpmAsrStreamChunkResponse,
  type AcpmAsrStreamFinishResponse,
  type AcpmAsrStreamStartResponse,
  type AcpmAsrStreamStatusResponse,
  type AcpmChatCompletionResponse,
  type AcpmChatPrefillResponse,
  type AcpmClientOptions,
  type AcpmHealthResponse,
  type AcpmModelDTO,
  type AcpmPriority,
  type AcpmTranscriptionResponse,
  type AcpmVadResponse,
} from './acpm-transport';

/** Inference client for AcpmRuntime (health, models, VAD, ASR, streaming ASR, and chat completions). */
export class AcpmInferenceClient {
  readonly transport: AcpmHttpTransport;

  constructor(optionsOrTransport: AcpmClientOptions | AcpmHttpTransport) {
    this.transport = optionsOrTransport instanceof AcpmHttpTransport
      ? optionsOrTransport
      : new AcpmHttpTransport(optionsOrTransport);
  }

  get mode(): 'local' | 'remote' {
    return this.transport.mode;
  }

  async health(signal?: AbortSignal): Promise<AcpmHealthResponse> {
    return this.transport.request<AcpmHealthResponse>('GET', '/healthz', {
      authenticated: false,
      priority: 'normal',
      signal,
    });
  }

  async models(signal?: AbortSignal): Promise<AcpmModelDTO[]> {
    const res = await this.transport.request<{ models?: AcpmModelDTO[] }>('GET', '/v1/models', {
      priority: 'normal',
      signal,
    });
    return Array.isArray(res.models) ? res.models : [];
  }

  async prewarm(models: string[], promptCacheKeys?: string[], signal?: AbortSignal): Promise<AcpmModelDTO[]> {
    const payload: Record<string, unknown> = { models };
    if (promptCacheKeys?.length) payload.prompt_cache_keys = promptCacheKeys;
    const res = await this.transport.request<{ models?: AcpmModelDTO[] }>('POST', '/v1/models/prewarm', {
      json: payload,
      priority: 'normal',
      signal,
    });
    return Array.isArray(res.models) ? res.models : [];
  }

  private async toAudioBlob(audio: TaskAudio, signal?: AbortSignal): Promise<Blob> {
    const buf = typeof audio === 'string' ? await readFile(audio, { signal }) : audio;
    return new Blob([new Uint8Array(buf)], { type: 'audio/wav' });
  }

  async vad(
    audio: TaskAudio,
    options: { model?: string; minSpeechMs?: number; minSilenceMs?: number } = {},
    signal?: AbortSignal,
  ): Promise<AcpmVadResponse> {
    const model = options.model || 'speech-vad-pyannote';
    const minSpeechMs = options.minSpeechMs ?? 250;
    const minSilenceMs = options.minSilenceMs ?? 300;
    if (typeof audio === 'string' && this.mode === 'local') {
      return this.transport.request<AcpmVadResponse>('POST', '/v1/audio/vad', {
        json: { model, file_path: audio, min_speech_ms: minSpeechMs, min_silence_ms: minSilenceMs },
        priority: 'interactive',
        signal,
      });
    }
    const form = new FormData();
    form.set('model', model);
    form.set('min_speech_ms', String(minSpeechMs));
    form.set('min_silence_ms', String(minSilenceMs));
    form.set('file', await this.toAudioBlob(audio, signal), 'recording.wav');
    return this.transport.request<AcpmVadResponse>('POST', '/v1/audio/vad', {
      formData: form,
      priority: 'interactive',
      signal,
    });
  }

  async transcribe(
    audio: TaskAudio,
    options: { model: string; language?: string; vadFilter?: boolean; timestamps?: boolean; prompt?: string },
    signal?: AbortSignal,
  ): Promise<AcpmTranscriptionResponse> {
    const language = options.language ?? 'auto';
    const vadFilter = options.vadFilter ?? true;
    const timestamps = options.timestamps ?? false;
    if (typeof audio === 'string' && this.mode === 'local') {
      const payload: Record<string, unknown> = {
        model: options.model,
        file_path: audio,
        language,
        vad_filter: vadFilter,
        timestamps,
      };
      if (options.prompt) payload.prompt = options.prompt;
      return this.transport.request<AcpmTranscriptionResponse>('POST', '/v1/audio/transcriptions', {
        json: payload,
        priority: 'interactive',
        signal,
      });
    }
    const form = new FormData();
    form.set('model', options.model);
    form.set('language', language);
    form.set('vad_filter', String(vadFilter));
    form.set('timestamps', String(timestamps));
    if (options.prompt) form.set('prompt', options.prompt);
    form.set('file', await this.toAudioBlob(audio, signal), 'recording.wav');
    return this.transport.request<AcpmTranscriptionResponse>('POST', '/v1/audio/transcriptions', {
      formData: form,
      priority: 'interactive',
      signal,
    });
  }

  async startAsrStream(
    options: { model: string; language?: string; prompt?: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamStartResponse> {
    const body: Record<string, unknown> = {
      model: options.model,
      language: options.language ?? 'auto',
    };
    if (options.prompt?.trim()) body.prompt = options.prompt.trim();
    return this.transport.request<AcpmAsrStreamStartResponse>('POST', '/v1/audio/transcriptions/stream/start', {
      json: body,
      priority: 'interactive',
      signal,
    });
  }

  async feedAsrStreamChunk(
    options: { model: string; sessionId: string; pcm16Base64: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamChunkResponse> {
    return this.transport.request<AcpmAsrStreamChunkResponse>('POST', '/v1/audio/transcriptions/stream/chunk', {
      json: {
        model: options.model,
        session_id: options.sessionId,
        pcm16_base64: options.pcm16Base64,
      },
      priority: 'interactive',
      signal,
    });
  }

  async resetAsrStream(
    options: { model: string; sessionId: string; language?: string; prompt?: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamStatusResponse> {
    const body: Record<string, unknown> = {
      model: options.model,
      session_id: options.sessionId,
      language: options.language ?? 'auto',
    };
    if (options.prompt?.trim()) body.prompt = options.prompt.trim();
    return this.transport.request<AcpmAsrStreamStatusResponse>('POST', '/v1/audio/transcriptions/stream/reset', {
      json: body,
      priority: 'interactive',
      signal,
    });
  }

  async finishAsrStream(
    options: { model: string; sessionId: string; pcm16Base64?: string; closeAfter?: boolean },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamFinishResponse> {
    const body: Record<string, unknown> = {
      model: options.model,
      session_id: options.sessionId,
      close_after: options.closeAfter ?? true,
    };
    if (options.pcm16Base64) body.pcm16_base64 = options.pcm16Base64;
    return this.transport.request<AcpmAsrStreamFinishResponse>('POST', '/v1/audio/transcriptions/stream/finish', {
      json: body,
      priority: 'interactive',
      signal,
    });
  }

  async closeAsrStream(
    options: { model: string; sessionId: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamStatusResponse> {
    return this.transport.request<AcpmAsrStreamStatusResponse>('POST', '/v1/audio/transcriptions/stream/close', {
      json: {
        model: options.model,
        session_id: options.sessionId,
      },
      priority: 'normal',
      signal,
    });
  }

  async chatCompletions(
    payload: {
      model: string;
      messages: { role: string; content: string }[];
      temperature?: number;
      maxTokens?: number;
      separateReasoning?: boolean;
      promptCacheKey?: string;
      enableThinking?: boolean;
    },
    priority: AcpmPriority = 'interactive',
    signal?: AbortSignal,
  ): Promise<AcpmChatCompletionResponse> {
    const body: Record<string, unknown> = {
      model: payload.model,
      messages: payload.messages,
      stream: false,
      temperature: payload.temperature ?? 0.0,
      max_tokens: payload.maxTokens ?? 4096,
      separate_reasoning: payload.separateReasoning ?? true,
    };
    if (payload.promptCacheKey) body.prompt_cache_key = payload.promptCacheKey;
    if (typeof payload.enableThinking === 'boolean') body.enable_thinking = payload.enableThinking;
    return this.transport.request<AcpmChatCompletionResponse>('POST', '/v1/chat/completions', {
      json: body,
      priority,
      signal,
    });
  }

  async prefillChat(
    payload: {
      model: string;
      messages: { role: string; content: string }[];
      promptCacheKey: string;
      baseCacheKey?: string;
      enableThinking?: boolean;
    },
    priority: AcpmPriority = 'normal',
    signal?: AbortSignal,
  ): Promise<AcpmChatPrefillResponse> {
    const body: Record<string, unknown> = {
      model: payload.model,
      messages: payload.messages,
      prompt_cache_key: payload.promptCacheKey,
    };
    if (payload.baseCacheKey) body.base_cache_key = payload.baseCacheKey;
    if (typeof payload.enableThinking === 'boolean') body.enable_thinking = payload.enableThinking;
    return this.transport.request<AcpmChatPrefillResponse>('POST', '/v1/chat/prefill', {
      json: body,
      priority,
      signal,
    });
  }
}
