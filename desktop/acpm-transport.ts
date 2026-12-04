import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  signPopHeaders,
  verifyServerResponse,
  type SignedMembershipCert,
  type SyncCollection,
  type SyncPlatform,
} from './sync-crypto';

export type AcpmScope = 'inference' | 'yanmo.sync';

export interface AcpmDiscovery {
  version: number;
  pid: number;
  started_at: string;
  http_base_url: string;
  native_ipc_path: string;
  token: string;
  platform: string;
  capabilities: string[];
  mdns_hostname?: string | null;
  mdns_base_url?: string | null;
  hub_instance_id?: string | null;
  server_pubkey_fp?: string | null;
}

export interface AcpmHubIdentityResponse {
  hub_instance_id: string;
  server_pubkey: string;
  server_pubkey_fp: string;
  capabilities: string[];
  sync_protocol_version: number;
}

export interface AcpmRegisterVaultRequest {
  vault_id: string;
  owner_pubkey: string;
  device_id: string;
  device_pubkey: string;
  device_name: string;
  platform: SyncPlatform;
  membership_cert: SignedMembershipCert;
}

export interface AcpmRegisterVaultResponse {
  vault_id: string;
  device_id: string;
  scopes: AcpmScope[];
}

export interface AcpmCreatePairingSessionRequest {
  mode: 'inviter' | 'join_wait';
  scopes?: AcpmScope[];
  vault_id?: string;
  encrypted_seed_box?: string;
  joiner_eph_pubkey?: string;
}

export interface AcpmCreatePairingSessionResponse {
  session_id: string;
  acpm_pair_code: string;
  expires_at_ms: number;
}

export interface AcpmGetPairingSessionResponse {
  session_id: string;
  mode: 'inviter' | 'join_wait';
  status: 'waiting' | 'fulfilled';
  expires_at_ms: number;
  joiner_eph_pubkey?: string;
  sender_eph_pubkey?: string;
  encrypted_seed_box?: string;
}

export interface AcpmRedeemPairingRequest {
  session_id: string;
  acpm_pair_code: string;
  device_id: string;
  device_pubkey: string;
  device_name: string;
  platform: SyncPlatform;
  sender_eph_pubkey?: string;
  encrypted_seed_box?: string;
}

export interface AcpmRedeemPairingResponse {
  session_id: string;
  mode: 'inviter' | 'join_wait';
  device_id: string;
  scopes: AcpmScope[];
  encrypted_seed_box?: string;
}

export interface AcpmPairedDeviceDTO {
  device_id: string;
  device_pubkey: string;
  device_name: string;
  platform: SyncPlatform;
  scopes: AcpmScope[];
  vault_id?: string | null;
  paired_at_ms: number;
  last_seen_at_ms?: number | null;
  revoked_at_ms?: number | null;
}

export interface AcpmSyncChangeItem {
  seq?: number;
  collection: SyncCollection;
  record_key: string;
  version_hlc: string;
  origin_device_id: string;
  deleted: boolean;
  ciphertext: string;
  updated_at_ms?: number;
}

export interface AcpmPullChangesResponse {
  hub_instance_id: string;
  latest_seq: number;
  has_more: boolean;
  changes: AcpmSyncChangeItem[];
}

export interface AcpmPushChangeResult {
  collection: SyncCollection;
  record_key: string;
  status: 'applied' | 'noop' | 'stale';
  seq?: number;
  current_version_hlc?: string;
}

export interface AcpmPushChangesResponse {
  latest_seq: number;
  results: AcpmPushChangeResult[];
}

export interface AcpmModelDTO {
  id: string;
  capability: string;
  display_name: string;
  selected_variant?: string | null;
  installed: boolean;
  state: string;
  pin_policy: string;
  idle_timeout_sec: number;
  idle_remaining_sec?: number | null;
  available_quants?: string[] | null;
  model_path?: string | null;
  memory?: {
    unified_mb?: number | null;
    system_ram_mb?: number | null;
    gpu_vram_mb?: Record<string, number> | null;
  };
}

export interface AcpmHealthResponse {
  status: string;
  version: string;
  platform: string;
  mdns_hostname?: string | null;
  mdns_base_url?: string | null;
}

export interface AcpmVadResponse {
  segments: { start_ms: number; end_ms: number }[];
  duration_ms: number;
}

export interface AcpmTranscriptionResponse {
  text: string;
  language?: string | null;
  duration_ms?: number;
  segments?: { start_ms: number; end_ms: number; text: string }[];
}

export interface AcpmAsrStreamStartResponse {
  session_id: string;
  model: string;
  sample_rate: number;
}

export interface AcpmAsrStreamChunkResponse {
  session_id: string;
  confirmed_text: string;
  provisional_text: string;
  language?: string | null;
  decode_ms: number;
}

export interface AcpmAsrStreamStatusResponse {
  session_id: string;
  status: string;
}

export interface AcpmAsrStreamFinishResponse {
  session_id: string;
  text: string;
  language?: string | null;
  decode_ms: number;
}

export interface AcpmChatCompletionResponse {
  id?: string;
  object?: string;
  model?: string;
  choices: {
    index: number;
    message: {
      role: string;
      content: string | null;
      reasoning_content?: string | null;
    };
    finish_reason: string | null;
  }[];
  usage?: Record<string, unknown>;
}

export interface AcpmChatPrefillResponse {
  model: string;
  prefix_tokens: number;
  kv_cache_hit: boolean;
  prefill_ms: number;
}

export type AcpmPriority = 'interactive' | 'normal' | 'batch';

export class AcpmDiscoveryError extends Error {
  constructor(readonly kind: 'missing' | 'stale' | 'invalid', message: string) {
    super(message);
    this.name = 'AcpmDiscoveryError';
  }
}

export class AcpmError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly requestId: string,
    readonly stage: string,
    readonly detail: string,
    readonly nativeCode: string | null = null,
    readonly elapsedMs: number = 0,
    readonly retryable: boolean = false,
    readonly httpStatus: number = 500,
  ) {
    super(message);
    this.name = 'AcpmError';
  }
}

export function defaultAcpmDataDir(): string {
  if (process.env.YANMO_ACPM_DATA_DIR) return process.env.YANMO_ACPM_DATA_DIR;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'acpm-desktop');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'acpm-desktop');
  return join(homedir(), '.local', 'share', 'acpm-desktop');
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

export function discoverAcpmRuntime(dataDir?: string, verifyAlive = true): AcpmDiscovery {
  const dir = dataDir || defaultAcpmDataDir();
  const runtimePath = join(dir, 'runtime.json');
  let content: string;
  try {
    content = readFileSync(runtimePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      throw new AcpmDiscoveryError('missing', '未检测到运行中的 AcpmRuntime，请先启动 AcpmRuntime。');
    }
    throw new AcpmDiscoveryError('invalid', '无法读取 AcpmRuntime 发现文件，请检查 AcpmRuntime 状态。');
  }
  let raw: Partial<AcpmDiscovery>;
  try {
    raw = JSON.parse(content) as Partial<AcpmDiscovery>;
  } catch {
    throw new AcpmDiscoveryError('invalid', 'AcpmRuntime 发现文件格式无效，请重启 AcpmRuntime。');
  }
  if (!raw || typeof raw !== 'object' || typeof raw.http_base_url !== 'string' || !raw.http_base_url.trim()
    || typeof raw.token !== 'string' || !raw.token.trim() || !Number.isInteger(raw.pid) || (raw.pid ?? 0) <= 0) {
    throw new AcpmDiscoveryError('invalid', 'AcpmRuntime 发现文件缺少必要字段，请重启 AcpmRuntime。');
  }
  if (verifyAlive && !isPidAlive(raw.pid!)) {
    throw new AcpmDiscoveryError('stale', 'AcpmRuntime 服务未在运行，请重新启动 AcpmRuntime。');
  }
  return {
    version: Number(raw.version ?? 1),
    pid: raw.pid!,
    started_at: String(raw.started_at ?? ''),
    http_base_url: raw.http_base_url.trim().replace(/\/+$/, ''),
    native_ipc_path: String(raw.native_ipc_path ?? ''),
    token: raw.token.trim(),
    platform: String(raw.platform ?? ''),
    capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.map(String) : [],
    mdns_hostname: raw.mdns_hostname ?? null,
    mdns_base_url: typeof raw.mdns_base_url === 'string' ? raw.mdns_base_url.trim().replace(/\/+$/, '') : null,
    hub_instance_id: typeof raw.hub_instance_id === 'string' && raw.hub_instance_id.trim() ? raw.hub_instance_id.trim() : null,
    server_pubkey_fp: typeof raw.server_pubkey_fp === 'string' && raw.server_pubkey_fp.trim() ? raw.server_pubkey_fp.trim().toLowerCase() : null,
  };
}

/** Caches parsed runtime.json across rapid streaming requests, re-reading only when file metadata changes or invalidated. */
export class AcpmDiscoveryCache {
  private entry?: {
    path: string;
    mtimeMs: number;
    size: number;
    lastPidCheckMs: number;
    info: AcpmDiscovery;
  };

  constructor(private readonly pidCheckIntervalMs = 2000) {}

  get(dataDir?: string, verifyAlive = true, forceRefresh = false): AcpmDiscovery {
    const dir = dataDir || defaultAcpmDataDir();
    const runtimePath = join(dir, 'runtime.json');
    const now = Date.now();

    if (!forceRefresh && this.entry && this.entry.path === runtimePath) {
      try {
        const stat = statSync(runtimePath);
        if (stat.mtimeMs === this.entry.mtimeMs && stat.size === this.entry.size) {
          if (verifyAlive && now - this.entry.lastPidCheckMs >= this.pidCheckIntervalMs) {
            if (!isPidAlive(this.entry.info.pid)) {
              this.entry = undefined;
              throw new AcpmDiscoveryError('stale', 'AcpmRuntime 服务未在运行，请重新启动 AcpmRuntime。');
            }
            this.entry.lastPidCheckMs = now;
          }
          return this.entry.info;
        }
      } catch (error) {
        if (error instanceof AcpmDiscoveryError) throw error;
        this.entry = undefined;
      }
    }

    const info = discoverAcpmRuntime(dataDir, verifyAlive);
    try {
      const stat = statSync(runtimePath);
      this.entry = {
        path: runtimePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lastPidCheckMs: verifyAlive ? now : 0,
        info,
      };
    } catch {
      this.entry = undefined;
    }
    return info;
  }

  invalidate(): void {
    this.entry = undefined;
  }
}

const LANGUAGE_ALIASES: Record<string, string> = {
  zh: 'Chinese',
  'zh-cn': 'Chinese',
  'zh-hans': 'Chinese',
  'zh-hant': 'Chinese',
  'zh-tw': 'Chinese',
  chinese: 'Chinese',
  en: 'English',
  'en-us': 'English',
  'en-gb': 'English',
  english: 'English',
  ja: 'Japanese',
  jp: 'Japanese',
  japanese: 'Japanese',
  de: 'German',
  german: 'German',
};

export function normalizeAsrLanguage(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (['auto', 'none', 'unknown'].includes(lower)) return null;
  return LANGUAGE_ALIASES[lower] ?? trimmed;
}

export function friendlyAcpmError(error: unknown): string {
  if (error instanceof AcpmDiscoveryError) return error.message;
  if (error instanceof AcpmError) {
    switch (error.code) {
      case 'MODEL_NOT_INSTALLED':
        return 'AcpmRuntime 中所选模型尚未安装或未绑定，请在 AcpmRuntime「模型」页安装或绑定后再试。';
      case 'UNAUTHORIZED':
        return 'AcpmRuntime 鉴权失败，请检查或重新复制 Bearer Token。';
      case 'FORBIDDEN':
        return 'AcpmRuntime 拒绝了本次连接请求，请检查服务地址配置。';
      case 'NOT_FOUND':
        return 'AcpmRuntime 中未找到请求的模型或接口。';
      case 'AUDIO_VALIDATION_FAILED':
        return '音频格式或内容无法被 AcpmRuntime 读取。';
      case 'INVALID_REQUEST':
        return '请求参数无效，请检查模型配置后重试。';
      case 'INSUFFICIENT_MEMORY':
        return 'AcpmRuntime 统一内存不足，请在 AcpmRuntime 设置中提高内存预算或改选更小规格模型。';
      case 'SCHEDULER_BUSY':
        return 'AcpmRuntime 调度器正忙，请稍后重试。';
      case 'QUEUE_TIMEOUT':
        return 'AcpmRuntime 请求排队超时，请稍后重试。';
      case 'WORKER_CRASHED':
        return 'AcpmRuntime 推理工作进程异常退出，请重试。';
      case 'CANCELLED':
        return '任务已取消。';
      case 'UNSUPPORTED_PLATFORM':
        return '当前平台不支持所选模型规格。';
      case 'INFERENCE_FAILED':
        return 'AcpmRuntime 推理执行失败，请查看 AcpmRuntime 日志或重试。';
      default:
        return error.message || 'AcpmRuntime 请求失败。';
    }
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return '连接 AcpmRuntime 超时，请检查服务是否正常运行。';
    }
    const causeCode = (error as Error & { cause?: { code?: string } }).cause?.code;
    if (error.name === 'TypeError' || ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ECONNRESET'].includes(causeCode ?? '')) {
      return '无法连接到 AcpmRuntime，请确认 AcpmRuntime 正在运行且地址可访问。';
    }
    return error.message || 'AcpmRuntime 连接失败。';
  }
  return 'AcpmRuntime 连接失败。';
}

export interface AcpmPopAuthOptions {
  deviceId: string;
  privateSeed: Buffer | Uint8Array;
  serverPubkey?: string;
  expectedServerPubkeyFp?: string;
}

export interface AcpmClientOptions {
  mode: 'local' | 'remote';
  remoteBaseURL?: string;
  remoteToken?: string;
  popAuth?: AcpmPopAuthOptions;
  caller?: string;
  dataDir?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  discoveryCache?: AcpmDiscoveryCache;
}

export interface AcpmRequestOptions {
  json?: unknown;
  formData?: FormData;
  binaryBody?: Uint8Array;
  responseType?: 'json' | 'binary';
  headers?: Record<string, string>;
  priority?: AcpmPriority;
  authenticated?: boolean;
  preferPop?: boolean;
  serverVerifyNonce?: string;
  signal?: AbortSignal;
}

/** Shared HTTP transport for AcpmRuntime endpoints (auth, PoP signing, 401 refresh, retryable backoff). */
export class AcpmHttpTransport {
  readonly mode: 'local' | 'remote';
  private readonly remoteBaseURL: string;
  private readonly remoteToken: string;
  readonly popAuth?: AcpmPopAuthOptions;
  private readonly caller: string;
  readonly dataDir?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly discoveryCache: AcpmDiscoveryCache;

  constructor(options: AcpmClientOptions) {
    this.mode = options.mode;
    this.remoteBaseURL = (options.remoteBaseURL ?? '').trim().replace(/\/+$/, '');
    this.remoteToken = (options.remoteToken ?? '').trim();
    this.popAuth = options.popAuth;
    this.caller = options.caller || 'yanmo-ime';
    this.dataDir = options.dataDir;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.discoveryCache = options.discoveryCache ?? new AcpmDiscoveryCache();
  }

  private resolveTarget(authenticated: boolean, usePop: boolean, forceRefresh = false): { baseURL: string; token: string } {
    if (this.mode === 'local') {
      const info = this.discoveryCache.get(this.dataDir, true, forceRefresh);
      return { baseURL: info.http_base_url, token: info.token };
    }
    if (!this.remoteBaseURL) {
      throw new Error('请先在设置中填写远程 AcpmRuntime 服务地址。');
    }
    if (authenticated && !usePop && !this.remoteToken) {
      throw new Error('请先在设置中填写远程 AcpmRuntime 的 Bearer Token。');
    }
    return { baseURL: this.remoteBaseURL, token: this.remoteToken };
  }

  private async parseError(response: Response): Promise<AcpmError> {
    const rawText = await response.text().catch(() => '');
    try {
      const parsed = JSON.parse(rawText) as { error?: Record<string, unknown> };
      const err = parsed?.error;
      if (err && typeof err === 'object' && typeof err.code === 'string') {
        return new AcpmError(
          err.code,
          typeof err.message === 'string' ? err.message : `HTTP ${response.status}`,
          typeof err.request_id === 'string' ? err.request_id : 'unknown',
          typeof err.stage === 'string' ? err.stage : 'HTTP_ADMISSION',
          typeof err.detail === 'string' ? err.detail : `HTTP_${response.status}`,
          typeof err.native_code === 'string' ? err.native_code : null,
          Number(err.elapsed_ms ?? 0),
          Boolean(err.retryable ?? false),
          response.status,
        );
      }
    } catch { /* Fall through to generic AcpmError. */ }
    const fallbackCode = response.status === 401 ? 'UNAUTHORIZED' : response.status === 403 ? 'FORBIDDEN' : response.status === 404 ? 'NOT_FOUND' : 'INFERENCE_FAILED';
    return new AcpmError(fallbackCode, rawText || `HTTP ${response.status}`, 'unknown', 'HTTP_ADMISSION', `HTTP_${response.status}`, null, 0, false, response.status);
  }

  async requestWithMeta<T>(
    method: string,
    path: string,
    options: AcpmRequestOptions = {},
  ): Promise<{ data: T; rawText: string; rawBytes: Buffer; status: number; headers: Headers; requestId: string; popNonce?: string }> {
    const authenticated = options.authenticated ?? true;
    const usePop = authenticated && Boolean(this.popAuth) && (this.mode === 'remote' || options.preferPop === true);
    const priority = options.priority ?? 'normal';
    const responseType = options.responseType ?? 'json';
    let refreshedLocalAuth = false;
    let retriedTransient = false;
    let overrideTarget: { baseURL: string; token: string } | undefined;

    while (true) {
      options.signal?.throwIfAborted();
      const target = overrideTarget ?? this.resolveTarget(authenticated, usePop);
      overrideTarget = undefined;
      const requestId = randomUUID();
      const headers: Record<string, string> = {
        'X-AI-Priority': priority,
        'X-AI-Caller': this.caller,
        'X-AI-Request-Id': requestId,
        ...options.headers,
      };

      let body: BodyInit | undefined;
      let bodyBytes: Buffer | undefined;
      if (options.json !== undefined) {
        headers['Content-Type'] = 'application/json';
        const jsonText = JSON.stringify(options.json);
        body = jsonText;
        bodyBytes = Buffer.from(jsonText, 'utf8');
      } else if (options.binaryBody !== undefined) {
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
        bodyBytes = Buffer.from(options.binaryBody);
        body = new Uint8Array(bodyBytes);
      } else if (options.formData !== undefined) {
        if (usePop) {
          const serialized = new Response(options.formData);
          const contentType = serialized.headers.get('content-type');
          if (contentType) headers['Content-Type'] = contentType;
          bodyBytes = Buffer.from(await serialized.arrayBuffer());
          body = new Uint8Array(bodyBytes);
        } else {
          body = options.formData;
        }
      }

      let popNonce: string | undefined;
      if (authenticated) {
        if (usePop && this.popAuth) {
          const pop = signPopHeaders(this.popAuth.deviceId, this.popAuth.privateSeed, method, path, bodyBytes);
          Object.assign(headers, pop);
          popNonce = pop['X-Acpm-Nonce'];
        } else {
          headers.Authorization = `Bearer ${target.token}`;
        }
      }

      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

      let response: Response;
      try {
        response = await this.fetchImpl(`${target.baseURL}${path}`, {
          method,
          headers,
          body,
          signal,
          redirect: 'error',
        });
      } catch (error) {
        if (this.mode === 'local') this.discoveryCache.invalidate();
        throw error;
      }

      if (response.ok) {
        const rawBytes = method.toUpperCase() === 'HEAD'
          ? Buffer.alloc(0)
          : Buffer.from(await response.arrayBuffer());
        const rawText = responseType === 'json' && rawBytes.length ? rawBytes.toString('utf8') : '';
        const serverSig = response.headers.get('x-acpm-server-signature');
        const serverTs = response.headers.get('x-acpm-server-timestamp');
        if (this.popAuth?.serverPubkey && (serverSig || (usePop && responseType === 'json' && method.toUpperCase() !== 'HEAD'))) {
          const tsNum = serverTs !== null ? Number(serverTs) : Number.NaN;
          const tsFresh = Number.isFinite(tsNum) && Math.abs(Date.now() - tsNum) <= 120_000;
          const valid = Boolean(serverSig && serverTs !== null && tsFresh && verifyServerResponse(
            this.popAuth.serverPubkey,
            options.serverVerifyNonce ?? popNonce ?? requestId,
            serverTs,
            rawBytes,
            serverSig,
          ));
          if (!valid) {
            throw new AcpmError(
              'FORBIDDEN',
              'AcpmRuntime 服务端响应签名缺失、已过期或校验失败。',
              requestId,
              'RESPONSE_VERIFY',
              serverSig ? 'INVALID_SERVER_SIGNATURE' : 'MISSING_SERVER_SIGNATURE',
              null,
              0,
              false,
              403,
            );
          }
        }
        const data = responseType === 'binary'
          ? (rawBytes as unknown as T)
          : ((rawText ? JSON.parse(rawText) : {}) as T);
        return {
          data,
          rawText,
          rawBytes,
          status: response.status,
          headers: response.headers,
          requestId,
          popNonce,
        };
      }

      const acpmError = await this.parseError(response);
      if (acpmError.httpStatus === 401 && this.mode === 'local' && authenticated && !usePop && !refreshedLocalAuth) {
        refreshedLocalAuth = true;
        this.discoveryCache.invalidate();
        const fresh = this.resolveTarget(authenticated, usePop, true);
        if (fresh.token !== target.token || fresh.baseURL !== target.baseURL) {
          overrideTarget = fresh;
          continue;
        }
      }
      if (acpmError.retryable && !retriedTransient && !options.signal?.aborted) {
        retriedTransient = true;
        await delay(300, undefined, { signal: options.signal });
        continue;
      }
      throw acpmError;
    }
  }

  async request<T>(method: string, path: string, options: AcpmRequestOptions = {}): Promise<T> {
    const result = await this.requestWithMeta<T>(method, path, options);
    return result.data;
  }
}
