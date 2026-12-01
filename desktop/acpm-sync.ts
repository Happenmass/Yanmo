import { randomBytes } from 'node:crypto';
import { computePubkeyFingerprint, verifyServerResponse } from './sync-crypto';
import {
  AcpmError,
  AcpmHttpTransport,
  type AcpmClientOptions,
  type AcpmCreatePairingSessionRequest,
  type AcpmCreatePairingSessionResponse,
  type AcpmGetPairingSessionResponse,
  type AcpmHubIdentityResponse,
  type AcpmPairedDeviceDTO,
  type AcpmPullChangesResponse,
  type AcpmPushChangesResponse,
  type AcpmRedeemPairingRequest,
  type AcpmRedeemPairingResponse,
  type AcpmRegisterVaultRequest,
  type AcpmRegisterVaultResponse,
  type AcpmScope,
  type AcpmSyncChangeItem,
} from './acpm-transport';

/** Sync & pairing client for AcpmRuntime hub endpoints. */
export class AcpmSyncClient {
  readonly transport: AcpmHttpTransport;

  constructor(optionsOrTransport: AcpmClientOptions | AcpmHttpTransport) {
    this.transport = optionsOrTransport instanceof AcpmHttpTransport
      ? optionsOrTransport
      : new AcpmHttpTransport(optionsOrTransport);
  }

  async hubIdentity(nonce?: string, signal?: AbortSignal): Promise<AcpmHubIdentityResponse> {
    const clientNonce = nonce || randomBytes(16).toString('base64url');
    const path = `/v1/hub/identity?nonce=${encodeURIComponent(clientNonce)}`;
    const { data, rawText, headers, requestId } = await this.transport.requestWithMeta<AcpmHubIdentityResponse>('GET', path, {
      authenticated: false,
      priority: 'normal',
      serverVerifyNonce: clientNonce,
      signal,
    });
    const derivedFp = computePubkeyFingerprint(data.server_pubkey);
    if (derivedFp !== data.server_pubkey_fp.toLowerCase()) {
      throw new AcpmError('FORBIDDEN', 'AcpmRuntime 节点公钥与指纹不匹配。', requestId, 'HUB_IDENTITY', 'FINGERPRINT_MISMATCH', null, 0, false, 403);
    }
    if (this.transport.popAuth?.expectedServerPubkeyFp && derivedFp !== this.transport.popAuth.expectedServerPubkeyFp.toLowerCase()) {
      throw new AcpmError('FORBIDDEN', 'AcpmRuntime 节点指纹与已保存节点不一致。', requestId, 'HUB_IDENTITY', 'EXPECTED_FP_MISMATCH', null, 0, false, 403);
    }
    const serverSig = headers.get('x-acpm-server-signature');
    const serverTs = headers.get('x-acpm-server-timestamp');
    const tsNum = serverTs !== null ? Number(serverTs) : Number.NaN;
    const tsFresh = Number.isFinite(tsNum) && Math.abs(Date.now() - tsNum) <= 120_000;
    if (!serverSig || !serverTs || !tsFresh || !verifyServerResponse(data.server_pubkey, clientNonce, serverTs, rawText, serverSig)) {
      throw new AcpmError('FORBIDDEN', 'AcpmRuntime 节点身份签名验证失败或已过期。', requestId, 'HUB_IDENTITY', 'INVALID_SERVER_SIGNATURE', null, 0, false, 403);
    }
    return data;
  }

  async registerVault(payload: AcpmRegisterVaultRequest, signal?: AbortSignal): Promise<AcpmRegisterVaultResponse> {
    return this.transport.request<AcpmRegisterVaultResponse>('POST', '/v1/sync/vaults/register', {
      json: payload,
      priority: 'normal',
      signal,
    });
  }

  async createPairingSession(
    payload: AcpmCreatePairingSessionRequest,
    signal?: AbortSignal,
  ): Promise<AcpmCreatePairingSessionResponse> {
    return this.transport.request<AcpmCreatePairingSessionResponse>('POST', '/v1/pairing/sessions', {
      json: payload,
      priority: 'normal',
      signal,
    });
  }

  async getPairingSession(
    sessionId: string,
    pairCode?: string,
    signal?: AbortSignal,
  ): Promise<AcpmGetPairingSessionResponse> {
    const path = `/v1/pairing/sessions/${encodeURIComponent(sessionId)}`;
    if (pairCode) {
      return this.transport.request<AcpmGetPairingSessionResponse>('GET', path, {
        authenticated: false,
        headers: { 'X-Acpm-Pair-Code': pairCode },
        priority: 'normal',
        signal,
      });
    }
    return this.transport.request<AcpmGetPairingSessionResponse>('GET', path, {
      priority: 'normal',
      signal,
    });
  }

  async redeemPairingSession(
    payload: AcpmRedeemPairingRequest,
    signal?: AbortSignal,
  ): Promise<AcpmRedeemPairingResponse> {
    return this.transport.request<AcpmRedeemPairingResponse>('POST', '/v1/pairing/redeem', {
      json: payload,
      authenticated: false,
      priority: 'normal',
      signal,
    });
  }

  async listDevices(signal?: AbortSignal): Promise<AcpmPairedDeviceDTO[]> {
    const res = await this.transport.request<{ devices?: AcpmPairedDeviceDTO[] }>('GET', '/v1/devices', {
      priority: 'normal',
      signal,
    });
    return Array.isArray(res.devices) ? res.devices : [];
  }

  async updateDevice(
    deviceId: string,
    patch: { device_name?: string; scopes?: AcpmScope[] },
    signal?: AbortSignal,
  ): Promise<AcpmPairedDeviceDTO> {
    return this.transport.request<AcpmPairedDeviceDTO>('PATCH', `/v1/devices/${encodeURIComponent(deviceId)}`, {
      json: patch,
      priority: 'normal',
      signal,
    });
  }

  async revokeDevice(deviceId: string, signal?: AbortSignal): Promise<{ device_id: string; revoked_at_ms: number }> {
    return this.transport.request<{ device_id: string; revoked_at_ms: number }>(
      'DELETE',
      `/v1/devices/${encodeURIComponent(deviceId)}`,
      { priority: 'normal', signal },
    );
  }

  async pullSyncChanges(
    vaultId: string,
    sinceSeq = 0,
    limit = 200,
    signal?: AbortSignal,
  ): Promise<AcpmPullChangesResponse> {
    const query = `since_seq=${Math.max(0, Math.floor(sinceSeq))}&limit=${Math.max(1, Math.min(500, Math.floor(limit)))}`;
    return this.transport.request<AcpmPullChangesResponse>(
      'GET',
      `/v1/sync/vaults/${encodeURIComponent(vaultId)}/changes?${query}`,
      { priority: 'normal', signal },
    );
  }

  async pushSyncChanges(
    vaultId: string,
    changes: AcpmSyncChangeItem[],
    signal?: AbortSignal,
  ): Promise<AcpmPushChangesResponse> {
    return this.transport.request<AcpmPushChangesResponse>(
      'POST',
      `/v1/sync/vaults/${encodeURIComponent(vaultId)}/changes`,
      { json: { changes }, priority: 'normal', signal },
    );
  }

  async hasSyncBlob(vaultId: string, blobId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.transport.requestWithMeta<unknown>(
        'HEAD',
        `/v1/sync/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`,
        { priority: 'normal', signal },
      );
      return true;
    } catch (error) {
      if (error instanceof AcpmError && error.httpStatus === 404) return false;
      throw error;
    }
  }

  async uploadSyncBlob(
    vaultId: string,
    blobId: string,
    encryptedBytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.transport.request<unknown>(
      'PUT',
      `/v1/sync/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`,
      { binaryBody: encryptedBytes, priority: 'normal', signal },
    );
  }

  async downloadSyncBlob(vaultId: string, blobId: string, signal?: AbortSignal): Promise<Buffer> {
    return this.transport.request<Buffer>(
      'GET',
      `/v1/sync/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`,
      { responseType: 'binary', priority: 'normal', signal },
    );
  }
}
