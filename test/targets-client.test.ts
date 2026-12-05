import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  CdpClient,
  isLoopbackHost,
  isLoopbackWebSocketUrl,
  listCdpTargets,
  normalizeBrowserUrl,
} from '../src/index.js';

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()!.close();
});

async function httpServer(handler: Parameters<typeof createServer>[0]): Promise<number> {
  const srv: Server = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  servers.push({
    close: () => {
      srv.closeAllConnections();
      srv.close();
    },
  });
  return (srv.address() as AddressInfo).port;
}

describe('normalizeBrowserUrl / loopback checks', () => {
  it('accepts IPv4, localhost, and both IPv6 loopback spellings', () => {
    expect(normalizeBrowserUrl({ browserUrl: 'http://127.0.0.1:9222' })).toBe('http://127.0.0.1:9222');
    expect(normalizeBrowserUrl({ browserUrl: 'http://localhost:9222' })).toBe('http://localhost:9222');
    expect(normalizeBrowserUrl({ browserUrl: 'http://[::1]:9222' })).toBe('http://[::1]:9222');
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
  });

  it('refuses non-loopback endpoints without allowRemote', () => {
    expect(() => normalizeBrowserUrl({ browserUrl: 'http://10.0.0.5:9222' })).toThrow(/non-loopback/);
    expect(() => normalizeBrowserUrl({ browserUrl: 'http://127.0.0.1.evil.com:9222' })).toThrow(/non-loopback/);
    expect(normalizeBrowserUrl({ browserUrl: 'http://10.0.0.5:9222', allowRemote: true })).toBe('http://10.0.0.5:9222');
  });

  it('validates webSocketDebuggerUrl scheme and host', () => {
    expect(isLoopbackWebSocketUrl('ws://127.0.0.1:9222/devtools/page/1')).toBe(true);
    expect(isLoopbackWebSocketUrl('ws://[::1]:9222/devtools/page/1')).toBe(true);
    expect(isLoopbackWebSocketUrl('wss://localhost/devtools/page/1')).toBe(true);
    expect(isLoopbackWebSocketUrl('ws://10.1.2.3:9222/devtools/page/1')).toBe(false);
    expect(isLoopbackWebSocketUrl('http://127.0.0.1:9222/devtools/page/1')).toBe(false);
    expect(isLoopbackWebSocketUrl('not a url')).toBe(false);
  });
});

describe('listCdpTargets hardening', () => {
  it('refuses to follow redirects', async () => {
    const port = await httpServer((_req, res) => {
      res.writeHead(302, { Location: 'http://example.com/json/list' });
      res.end();
    });
    await expect(listCdpTargets({ port })).rejects.toThrow();
  });

  it('rejects non-loopback webSocketDebuggerUrl targets without allowRemote', async () => {
    const port = await httpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { id: '1', type: 'page', title: 'ok', url: 'http://a/', webSocketDebuggerUrl: `ws://127.0.0.1:${9}/devtools/page/1` },
          { id: '2', type: 'page', title: 'evil', url: 'http://b/', webSocketDebuggerUrl: 'ws://203.0.113.9:9222/devtools/page/2' },
        ]),
      );
    });
    await expect(listCdpTargets({ port })).rejects.toThrow(/non-loopback webSocketDebuggerUrl/);
    const remoteOk = await listCdpTargets({ port, allowRemote: true });
    expect(remoteOk).toHaveLength(2);
  });

  it('returns loopback page targets and filters devtools/extension pages', async () => {
    const port = await httpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { id: '1', type: 'page', title: 'app', url: 'http://a/', webSocketDebuggerUrl: 'ws://[::1]:1/devtools/page/1' },
          { id: '2', type: 'page', title: 'dt', url: 'devtools://devtools', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' },
          { id: '3', type: 'service_worker', title: 'sw', url: 'http://a/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:1/y' },
        ]),
      );
    });
    const targets = await listCdpTargets({ port });
    expect(targets.map((t) => t.id)).toEqual(['1']);
  });

  it('aborts a hung discovery request within the timeout', async () => {
    const port = await httpServer(() => {
      /* never respond */
    });
    const started = Date.now();
    await expect(listCdpTargets({ port, timeoutMs: 300 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3000);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(listCdpTargets({ port, signal: controller.signal, timeoutMs: 10_000 })).rejects.toThrow();
  });
});

describe('CdpClient.connect cleanup', () => {
  it('closes the WebSocket and drains pending commands when domain enabling fails', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    servers.push({ close: () => wss.close() });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const port = (wss.address() as AddressInfo).port;

    let serverSideClosed: Promise<void> = Promise.resolve();
    wss.on('connection', (sock) => {
      serverSideClosed = new Promise<void>((r) => sock.once('close', () => r()));
      sock.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id: number; method: string };
        if (msg.method === 'CSS.enable') {
          sock.send(JSON.stringify({ id: msg.id, error: { message: 'CSS domain unavailable' } }));
        } else if (msg.method === 'Page.enable') {
          /* never answer: must be drained, not left dangling */
        } else {
          sock.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    await expect(CdpClient.connect(`ws://127.0.0.1:${port}/devtools/page/1`, 2000)).rejects.toThrow(
      /CSS domain unavailable/,
    );
    await expect(
      Promise.race([serverSideClosed, new Promise((_, rej) => setTimeout(() => rej(new Error('socket left open')), 2000))]),
    ).resolves.toBeUndefined();
  });

  it('times out domain enabling and still closes the socket', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    servers.push({ close: () => wss.close() });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const port = (wss.address() as AddressInfo).port;
    let closed = false;
    wss.on('connection', (sock) => sock.once('close', () => (closed = true)));
    await expect(CdpClient.connect(`ws://127.0.0.1:${port}/devtools/page/1`, 1000)).rejects.toThrow(/timed out/);
    await new Promise((r) => setTimeout(r, 200));
    expect(closed).toBe(true);
  });
});
