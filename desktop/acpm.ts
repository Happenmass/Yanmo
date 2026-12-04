export * from './acpm-transport';
export { AcpmInferenceClient } from './acpm-inference';
export { AcpmSyncClient } from './acpm-sync';

import type { TaskAudio } from './processes';
import { AcpmInferenceClient } from './acpm-inference';
import { AcpmSyncClient } from './acpm-sync';
import {
  AcpmHttpTransport,
  type AcpmAsrStreamChunkResponse,
  type AcpmAsrStreamFinishResponse,
  type AcpmAsrStreamStartResponse,
  type AcpmAsrStreamStatusResponse,
  type AcpmChatCompletionResponse,
  type AcpmChatPrefillResponse,
  type AcpmClientOptions,
  type AcpmCreatePairingSessionRequest,
  type AcpmCreatePairingSessionResponse,
  type AcpmGetPairingSessionResponse,
  type AcpmHealthResponse,
  type AcpmHubIdentityResponse,
  type AcpmModelDTO,
  type AcpmPairedDeviceDTO,
  type AcpmPriority,
  type AcpmPullChangesResponse,
  type AcpmPushChangesResponse,
  type AcpmRedeemPairingRequest,
  type AcpmRedeemPairingResponse,
  type AcpmRegisterVaultRequest,
  type AcpmRegisterVaultResponse,
  type AcpmScope,
  type AcpmSyncChangeItem,
  type AcpmTranscriptionResponse,
  type AcpmVadResponse,
} from './acpm-transport';

/** Unified compatibility wrapper composing AcpmInferenceClient and AcpmSyncClient over one transport. */
export class AcpmClient {
  readonly transport: AcpmHttpTransport;
  readonly inference: AcpmInferenceClient;
  readonly sync: AcpmSyncClient;

  constructor(options: AcpmClientOptions) {
    this.transport = new AcpmHttpTransport(options);
    this.inference = new AcpmInferenceClient(this.transport);
    this.sync = new AcpmSyncClient(this.transport);
  }

  get mode(): 'local' | 'remote' {
    return this.transport.mode;
  }

  hubIdentity(nonce?: string, signal?: AbortSignal): Promise<AcpmHubIdentityResponse> {
    return this.sync.hubIdentity(nonce, signal);
  }

  registerVault(payload: AcpmRegisterVaultRequest, signal?: AbortSignal): Promise<AcpmRegisterVaultResponse> {
    return this.sync.registerVault(payload, signal);
  }

  createPairingSession(
    payload: AcpmCreatePairingSessionRequest,
    signal?: AbortSignal,
  ): Promise<AcpmCreatePairingSessionResponse> {
    return this.sync.createPairingSession(payload, signal);
  }

  getPairingSession(sessionId: string, pairCode?: string, signal?: AbortSignal): Promise<AcpmGetPairingSessionResponse> {
    return this.sync.getPairingSession(sessionId, pairCode, signal);
  }

  redeemPairingSession(payload: AcpmRedeemPairingRequest, signal?: AbortSignal): Promise<AcpmRedeemPairingResponse> {
    return this.sync.redeemPairingSession(payload, signal);
  }

  listDevices(signal?: AbortSignal): Promise<AcpmPairedDeviceDTO[]> {
    return this.sync.listDevices(signal);
  }

  updateDevice(
    deviceId: string,
    patch: { device_name?: string; scopes?: AcpmScope[] },
    signal?: AbortSignal,
  ): Promise<AcpmPairedDeviceDTO> {
    return this.sync.updateDevice(deviceId, patch, signal);
  }

  revokeDevice(deviceId: string, signal?: AbortSignal): Promise<{ device_id: string; revoked_at_ms: number }> {
    return this.sync.revokeDevice(deviceId, signal);
  }

  pullSyncChanges(vaultId: string, sinceSeq = 0, limit = 200, signal?: AbortSignal): Promise<AcpmPullChangesResponse> {
    return this.sync.pullSyncChanges(vaultId, sinceSeq, limit, signal);
  }

  pushSyncChanges(vaultId: string, changes: AcpmSyncChangeItem[], signal?: AbortSignal): Promise<AcpmPushChangesResponse> {
    return this.sync.pushSyncChanges(vaultId, changes, signal);
  }

  hasSyncBlob(vaultId: string, blobId: string, signal?: AbortSignal): Promise<boolean> {
    return this.sync.hasSyncBlob(vaultId, blobId, signal);
  }

  uploadSyncBlob(vaultId: string, blobId: string, encryptedBytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    return this.sync.uploadSyncBlob(vaultId, blobId, encryptedBytes, signal);
  }

  downloadSyncBlob(vaultId: string, blobId: string, signal?: AbortSignal): Promise<Buffer> {
    return this.sync.downloadSyncBlob(vaultId, blobId, signal);
  }

  health(signal?: AbortSignal): Promise<AcpmHealthResponse> {
    return this.inference.health(signal);
  }

  models(signal?: AbortSignal): Promise<AcpmModelDTO[]> {
    return this.inference.models(signal);
  }

  prewarm(models: string[], promptCacheKeys?: string[], signal?: AbortSignal): Promise<AcpmModelDTO[]> {
    return this.inference.prewarm(models, promptCacheKeys, signal);
  }

  vad(
    audio: TaskAudio,
    options: { model?: string; minSpeechMs?: number; minSilenceMs?: number } = {},
    signal?: AbortSignal,
  ): Promise<AcpmVadResponse> {
    return this.inference.vad(audio, options, signal);
  }

  transcribe(
    audio: TaskAudio,
    options: { model: string; language?: string; vadFilter?: boolean; timestamps?: boolean; prompt?: string },
    signal?: AbortSignal,
  ): Promise<AcpmTranscriptionResponse> {
    return this.inference.transcribe(audio, options, signal);
  }

  startAsrStream(
    options: { model: string; language?: string; prompt?: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamStartResponse> {
    return this.inference.startAsrStream(options, signal);
  }

  feedAsrStreamChunk(
    options: { model: string; sessionId: string; pcm16Base64: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamChunkResponse> {
    return this.inference.feedAsrStreamChunk(options, signal);
  }

  resetAsrStream(
    options: { model: string; sessionId: string; language?: string; prompt?: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamStatusResponse> {
    return this.inference.resetAsrStream(options, signal);
  }

  finishAsrStream(
    options: { model: string; sessionId: string; pcm16Base64?: string; closeAfter?: boolean },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamFinishResponse> {
    return this.inference.finishAsrStream(options, signal);
  }

  closeAsrStream(
    options: { model: string; sessionId: string },
    signal?: AbortSignal,
  ): Promise<AcpmAsrStreamStatusResponse> {
    return this.inference.closeAsrStream(options, signal);
  }

  chatCompletions(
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
    return this.inference.chatCompletions(payload, priority, signal);
  }

  prefillChat(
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
    return this.inference.prefillChat(payload, priority, signal);
  }
}
