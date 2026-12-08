import { safeStorage } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HistoryQueryService } from './history-query';
import { atomicWriteFileSync, McpHttpServer } from './mcp-http';
import { createMcpToolRegistry } from './mcp-tools';
import type { ActionMap } from './ipc-contract';
import type { McpLastCall, McpSettings, McpStatusSummary, SkillTargetId } from './shared';
import { inspectSkillTargets, installSkill, uninstallSkill } from './skill-installer';

export interface McpHostDeps {
  dataDirectory: string;
  appVersion: string;
  resolveBridgePath: () => string;
  resolveBundledSkillDir: () => string;
  queryDeps: ConstructorParameters<typeof HistoryQueryService>[0];
  isStoreHealthy: () => boolean;
  shouldPushLastCall: () => boolean;
  onStatusChanged: (status: McpStatusSummary) => void;
}

/** Coordinates MCP HTTP lifecycle, dedicated safeStorage token file, Skill installer, and UI config snapshots. */
export class McpHost {
  readonly query: HistoryQueryService;
  private readonly server: McpHttpServer;
  private readonly tokenFile: string;
  private tokenCache = '';
  private lastCall?: McpLastCall;
  private lastError?: string;
  private lastEnabled?: boolean;
  private lastBroadcastMs = 0;
  private reconcileQueue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: McpHostDeps) {
    this.tokenFile = join(deps.dataDirectory, 'mcp-token.json');
    this.query = new HistoryQueryService(deps.queryDeps);
    const registry = createMcpToolRegistry(this.query, call => {
      this.lastCall = call;
      const now = Date.now();
      if (deps.shouldPushLastCall() && now - this.lastBroadcastMs >= 2000) {
        this.lastBroadcastMs = now;
        this.emitStatus();
      }
    });
    this.server = new McpHttpServer({
      registry,
      discoveryPath: join(deps.dataDirectory, 'mcp.json'),
      version: deps.appVersion,
    });
  }

  private readSavedToken(): string | undefined {
    if (this.tokenCache) return this.tokenCache;
    if (!existsSync(this.tokenFile)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.tokenFile, 'utf8')) as { encrypted?: unknown };
      if (typeof parsed.encrypted !== 'string' || !parsed.encrypted || !safeStorage.isEncryptionAvailable()) return undefined;
      const plain = safeStorage.decryptString(Buffer.from(parsed.encrypted, 'base64'));
      if (plain) this.tokenCache = plain;
      return plain || undefined;
    } catch {
      return undefined;
    }
  }

  private saveToken(token: string): void {
    this.tokenCache = token;
    if (!safeStorage.isEncryptionAvailable()) return;
    try {
      const encrypted = safeStorage.encryptString(token).toString('base64');
      atomicWriteFileSync(this.tokenFile, JSON.stringify({ version: 1, encrypted }), 0o600);
    } catch { /* Unsigned/headless runs keep ephemeral token in memory. */ }
  }

  private ensureToken(): string {
    const existing = this.readSavedToken();
    if (existing) return existing;
    const fresh = randomBytes(32).toString('hex');
    this.saveToken(fresh);
    return fresh;
  }

  private emitStatus(): void {
    this.deps.onStatusChanged({
      running: this.server.running,
      ...(this.server.url ? { url: this.server.url } : {}),
      ...(this.server.port ? { port: this.server.port } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(this.lastCall ? { lastCall: this.lastCall } : {}),
    });
  }

  reconcile(mcpSettings: McpSettings): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.lastEnabled === mcpSettings.enabled && (mcpSettings.enabled ? this.server.running : !this.server.running)) {
      return Promise.resolve();
    }
    this.lastEnabled = mcpSettings.enabled;
    const run = this.reconcileQueue.then(async () => {
      if (this.stopped) return;
      if (mcpSettings.enabled) {
        if (!this.server.running) await this.server.start(this.ensureToken());
        this.lastError = undefined;
      } else {
        await this.server.stop();
        this.lastError = undefined;
      }
      this.emitStatus();
    }).catch((error: Error) => {
      this.lastError = error.message || 'MCP 服务启动失败。';
      this.emitStatus();
    });
    this.reconcileQueue = run.catch(() => {});
    return run;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.reconcileQueue.catch(() => {});
    await this.server.stop();
  }

  getConfig(): ActionMap['mcpGetConfig']['result'] {
    const bridgePath = this.deps.resolveBridgePath();
    const token = this.readSavedToken();
    return {
      bridgePath,
      stdioConfigJson: JSON.stringify({ mcpServers: { yanmo: { command: bridgePath, args: ['--mcp'] } } }, null, 2),
      ...(this.server.url ? { httpUrl: this.server.url } : {}),
      ...(token ? { httpToken: token } : {}),
      knownApps: this.deps.isStoreHealthy() ? this.query.listKnownApps() : [],
    };
  }

  rotateToken(): ActionMap['mcpRotateToken']['result'] {
    const next = randomBytes(32).toString('hex');
    this.saveToken(next);
    if (this.server.running) this.server.rotateToken(next);
    this.emitStatus();
    return { httpToken: next, ...(this.server.url ? { httpUrl: this.server.url } : {}) };
  }

  inspectSkills(): ActionMap['skillInspect']['result'] {
    return inspectSkillTargets(this.deps.resolveBundledSkillDir());
  }

  installSkill(targetId: SkillTargetId, force?: boolean): ActionMap['skillInstall']['result'] {
    return installSkill(this.deps.resolveBundledSkillDir(), targetId, { appVersion: this.deps.appVersion, force });
  }

  uninstallSkill(targetId: SkillTargetId, force?: boolean): ActionMap['skillUninstall']['result'] {
    return uninstallSkill(this.deps.resolveBundledSkillDir(), targetId, { force });
  }
}
