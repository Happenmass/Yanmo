import { timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import type { McpToolRegistry } from './mcp-tools';
import { DEFAULT_MCP_PORT } from './shared';

const MAX_BODY_BYTES = 64 * 1024;
const SUPPORTED_PROTOCOLS = ['2025-03-26', '2024-11-05'] as const;

export interface McpHttpServerOptions {
  registry: McpToolRegistry;
  discoveryPath: string;
  version: string;
  preferredPort?: number;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

/** Atomically writes a UTF-8 or binary file with strict permissions via tmp + rename. */
export function atomicWriteFileSync(filePath: string, data: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, data, typeof data === 'string' ? { encoding: 'utf8', mode } : { mode });
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
}

function writeJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>) {
  if (res.writableEnded || res.destroyed) return;
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.byteLength),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(data);
}

const writeRpcError = (res: ServerResponse, status: number, id: string | number | null, code: number, message: string, extraHeaders?: Record<string, string>) =>
  writeJson(res, status, { jsonrpc: '2.0', id, error: { code, message } }, extraHeaders);

function verifyBearer(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return provided.byteLength === expected.byteLength && expected.byteLength > 0 && timingSafeEqual(provided, expected);
}

function readBody(req: IncomingMessage): Promise<string> {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        req.pause();
        fail(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => {
      if (!req.complete) fail(Object.assign(new Error('Client disconnected'), { status: 499 }));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

/** Local-loopback stateless Streamable HTTP MCP server with atomic discovery file lifecycle. */
export class McpHttpServer {
  private server?: Server;
  private token = '';
  private boundPort?: number;
  private lifecycleGen = 0;

  constructor(private readonly opts: McpHttpServerOptions) {}

  get running(): boolean {
    return Boolean(this.server?.listening);
  }

  get port(): number | undefined {
    return this.boundPort;
  }

  get url(): string | undefined {
    return this.boundPort ? `http://127.0.0.1:${this.boundPort}/mcp` : undefined;
  }

  async start(token: string): Promise<{ url: string; port: number }> {
    if (!token) throw new Error('MCP Bearer Token 不能为空。');
    if (this.server?.listening) {
      this.rotateToken(token);
      return { url: this.url!, port: this.boundPort! };
    }

    const gen = ++this.lifecycleGen;
    this.token = token;
    const preferredPort = this.opts.preferredPort ?? DEFAULT_MCP_PORT;
    let bound: { server: Server; port: number };
    try {
      bound = await this.listenOn(preferredPort);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || preferredPort === 0) throw error;
      bound = await this.listenOn(0);
    }

    // Abort cleanly if stop() was called while listenOn() was pending.
    if (gen !== this.lifecycleGen) {
      bound.server.closeAllConnections?.();
      await new Promise<void>(resolve => bound.server.close(() => resolve()));
      throw new Error('MCP 服务启动已取消。');
    }

    this.server = bound.server;
    this.boundPort = bound.port;
    this.writeDiscoveryFile();
    return { url: this.url!, port: bound.port };
  }

  rotateToken(token: string): void {
    if (!token) throw new Error('MCP Bearer Token 不能为空。');
    this.token = token;
    if (this.server?.listening) this.writeDiscoveryFile();
  }

  async stop(): Promise<void> {
    this.lifecycleGen += 1;
    this.removeDiscoveryFile();
    this.boundPort = undefined;
    const srv = this.server;
    this.server = undefined;
    if (!srv) return;
    srv.closeAllConnections?.();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  private listenOn(port: number): Promise<{ server: Server; port: number }> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.handleRequest(req, res));
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.close();
          reject(new Error('无法获取 MCP 监听端口。'));
          return;
        }
        resolve({ server, port: addr.port });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  }

  private writeDiscoveryFile(): void {
    const url = this.url;
    if (!url) return;
    atomicWriteFileSync(
      this.opts.discoveryPath,
      JSON.stringify({
        url,
        token: this.token,
        pid: process.pid,
        version: this.opts.version,
        transport: 'streamable-http',
        capabilities: { tools: true },
      }),
      0o600,
    );
  }

  private removeDiscoveryFile(): void {
    try { rmSync(this.opts.discoveryPath, { force: true }); }
    catch { /* Best-effort cleanup on shutdown. */ }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) return writeJson(res, 403, { error: 'ORIGIN_HEADER_REJECTED' });
    if (!verifyBearer(req.headers.authorization, this.token)) return writeJson(res, 401, { error: 'UNAUTHORIZED' });

    const pathname = (req.url || '/').split('?')[0];
    if (pathname !== '/mcp') return writeJson(res, 404, { error: 'NOT_FOUND' });
    if (req.method !== 'POST') return writeJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'POST' });

    let rawBody: string;
    try {
      rawBody = await readBody(req);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 499) return;
      if (status === 413) {
        writeRpcError(res, 413, null, -32700, 'Payload too large', { Connection: 'close' });
        req.resume();
        return;
      }
      return writeRpcError(res, 400, null, -32700, 'Invalid body');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return writeRpcError(res, 400, null, -32700, 'Parse error');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return writeRpcError(res, 400, null, -32600, 'Invalid Request');
    }

    const msg = parsed as JsonRpcRequest;
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return writeRpcError(res, 400, hasId ? msg.id ?? null : null, -32600, 'Invalid Request');
    }
    if (!hasId) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
      }
      return;
    }

    const id = msg.id ?? null;
    if (msg.params !== undefined && (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params))) {
      return writeRpcError(res, 200, id, -32602, 'Invalid params: must be an object');
    }

    try {
      const result = await this.dispatchMethod(msg.method, (msg.params as Record<string, unknown> | undefined) ?? {});
      writeJson(res, 200, { jsonrpc: '2.0', id, result });
    } catch (error) {
      const code = (error as { rpcCode?: number }).rpcCode ?? -32603;
      writeRpcError(res, 200, id, code, (error as Error).message || 'Internal error');
    }
  }

  private async dispatchMethod(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
        return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'yanmo', version: this.opts.version } };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: this.opts.registry.listTools() };
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        if (!name) throw Object.assign(new Error('Missing tool name'), { rpcCode: -32602 });
        return this.opts.registry.callTool(name, params.arguments ?? {});
      }
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
    }
  }
}
