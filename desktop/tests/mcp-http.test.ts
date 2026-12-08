import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HistoryQueryService } from '../history-query';
import { McpHttpServer } from '../mcp-http';
import { createMcpToolRegistry } from '../mcp-tools';
import { cocoaNow, defaultSettings, type McpLastCall } from '../shared';
import { LibraryStore } from '../store';

test('McpHttpServer 校验 Origin/Bearer、完成 JSON-RPC 工具与看图调用并清理 mcp.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-mcp-http-'));
  const store = new LibraryStore(dir, defaultSettings());
  const discoveryPath = join(dir, 'mcp.json');
  const calls: McpLastCall[] = [];
  const settings = { ...defaultSettings(), mcp: { enabled: true, allowScreenshots: true, excludedApps: [] } };

  const query = new HistoryQueryService({
    getDb: () => store.getReadDatabase(),
    getSettings: () => settings,
    getSyncInfo: () => ({ enabled: false, knownHubsCount: 0 }),
    renderScreenshot: async () => ({
      dataBase64: Buffer.from('jpeg-fixture').toString('base64'),
      mimeType: 'image/jpeg',
      originalWidth: 800,
      originalHeight: 600,
      width: 800,
      height: 600,
    }),
  });

  const registry = createMcpToolRegistry(query, call => calls.push(call));
  const server = new McpHttpServer({
    registry,
    discoveryPath,
    version: '1.0.7',
    preferredPort: 0,
  });

  try {
    const nowMs = Date.now();
    store.upsertManuscript({
      id: 'shot-1',
      date: cocoaNow(),
      original: '看这个报错',
      text: '看这个报错',
      seconds: 2,
      application: 'Terminal',
      polished: true,
      recordingEndedAtMs: nowMs,
    }, { id: 'shot-1', screenshotImage: Buffer.from('raw-shot') });

    const tokenA = 'test-secret-token-alpha';
    const { url } = await server.start(tokenA);
    assert.equal(existsSync(discoveryPath), true);
    assert.equal(statSync(discoveryPath).mode & 0o777, 0o600);
    const discovery = JSON.parse(readFileSync(discoveryPath, 'utf8'));
    assert.equal(discovery.url, url);
    assert.equal(discovery.token, tokenA);

    // Reject Origin header (DNS rebinding / browser CSRF protection)
    const originRes = await fetch(url, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', Authorization: `Bearer ${tokenA}` },
      body: '{}',
    });
    assert.equal(originRes.status, 403);

    // Reject bad token
    const unauthRes = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
      body: '{}',
    });
    assert.equal(unauthRes.status, 401);

    const postRpc = async (token: string, body: unknown) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    };

    // initialize
    const init = await postRpc(tokenA, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'yanmo');
    assert.equal(init.json.result.protocolVersion, '2025-03-26');

    // notifications/initialized -> 202
    const notif = await postRpc(tokenA, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notif.status, 202);
    assert.equal(notif.json, null);

    // tools/list -> 7 tools
    const toolsList = await postRpc(tokenA, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(toolsList.json.result.tools.length, 7);

    // tools/call yanmo_get_screenshot -> TextContent + ImageContent
    const shotCall = await postRpc(tokenA, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'yanmo_get_screenshot', arguments: { manuscript_id: 'shot-1' } },
    });
    assert.equal(shotCall.json.result.isError, undefined);
    assert.equal(shotCall.json.result.content[0].type, 'text');
    assert.equal(JSON.parse(shotCall.json.result.content[0].text).untrusted_screen_content, true);
    assert.equal(shotCall.json.result.content[1].type, 'image');
    assert.equal(shotCall.json.result.content[1].mimeType, 'image/jpeg');
    assert.equal(calls.at(-1)?.tool, 'yanmo_get_screenshot');
    assert.equal(calls.at(-1)?.ok, true);

    // Unknown tool arg rejected by schema validator
    const badArgCall = await postRpc(tokenA, {
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'yanmo_get_status', arguments: { unexpected: 1 } },
    });
    assert.equal(badArgCall.json.result.isError, true);
    assert.match(badArgCall.json.result.content[0].text, /INVALID_PARAMS/);

    // Non-object params rejected with -32602
    const badParams = await postRpc(tokenA, {
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: [],
    });
    assert.equal(badParams.json.error.code, -32602);

    // >64KB JSON body returns HTTP 413 cleanly
    const tooLargeRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 33, method: 'ping', pad: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(tooLargeRes.status, 413);
    const tooLargeJson = await tooLargeRes.json() as { error?: { code?: number } };
    assert.equal(tooLargeJson.error?.code, -32700);

    // Token rotation invalidates old token & updates mcp.json
    const tokenB = 'test-secret-token-beta';
    server.rotateToken(tokenB);
    const oldTokenAttempt = await postRpc(tokenA, { jsonrpc: '2.0', id: 4, method: 'ping' });
    assert.equal(oldTokenAttempt.status, 401);
    const newTokenAttempt = await postRpc(tokenB, { jsonrpc: '2.0', id: 5, method: 'ping' });
    assert.equal(newTokenAttempt.status, 200);
    assert.equal(JSON.parse(readFileSync(discoveryPath, 'utf8')).token, tokenB);

    await server.stop();
    assert.equal(existsSync(discoveryPath), false);

    // start() raced with stop() rejects cleanly and does not leak mcp.json
    const startPromise = server.start(tokenB);
    await server.stop();
    await assert.rejects(() => startPromise, /取消/);
    assert.equal(existsSync(discoveryPath), false);
  } finally {
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
