import WebSocket from 'ws';
import type { RuntimeLogEntry } from '../types.js';

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CdpClient {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<number, PendingCommand>();
  private logs: RuntimeLogEntry[] = [];
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.on('message', (data) => this.handleMessage(data.toString('utf8')));
    this.ws.on('close', () => this.rejectAll(new Error('CDP WebSocket closed')));
    this.ws.on('error', (err) => this.rejectAll(err instanceof Error ? err : new Error(String(err))));
  }

  /**
   * Open a CDP session and enable the core domains. `timeoutMs` is ONE absolute budget covering the
   * WebSocket handshake AND every domain-enable call; the socket is terminated when it runs out.
   */
  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
    const deadline = Date.now() + timeoutMs;
    const remaining = () => deadline - Date.now();
    const timeoutError = () => new Error(`Timed out connecting to CDP endpoint: ${wsUrl} (${timeoutMs}ms budget)`);
    if (remaining() <= 0) throw timeoutError();
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(timeoutError());
      }, Math.max(1, remaining()));
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });

    const client = new CdpClient(ws);
    try {
      if (remaining() <= 0) throw timeoutError();
      const budget = Math.max(1, remaining());
      await Promise.all([
        client.send('Runtime.enable', {}, budget),
        client.send('DOM.enable', {}, budget),
        client.send('CSS.enable', {}, budget),
        client.send('Page.enable', {}, budget),
      ]);
    } catch (error) {
      // Never leak an open socket or dangling pending commands when domain init fails.
      client.rejectAll(error instanceof Error ? error : new Error(String(error)));
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
      throw error;
    }
    return client;
  }

  private handleMessage(raw: string): void {
    let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }

    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message));
      else entry.resolve(msg.result);
      return;
    }

    if (msg.method === 'Runtime.exceptionThrown') {
      const details = (msg.params as { exceptionDetails?: { text?: string; exception?: { description?: string } } })
        ?.exceptionDetails;
      const text = details?.exception?.description ?? details?.text ?? 'Uncaught exception';
      this.pushLog('exception', text);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const p = msg.params as {
        type?: string;
        args?: Array<{ value?: unknown; description?: string }>;
      };
      if (p.type === 'error' || p.type === 'warning') {
        const text = (p.args ?? []).map((a) => a.description ?? String(a.value ?? '')).join(' ');
        this.pushLog(p.type === 'error' ? 'error' : 'warn', text);
      }
    }
  }

  private pushLog(level: RuntimeLogEntry['level'], text: string): void {
    this.logs.push({ level, text: text.slice(0, 2000), timestamp: new Date().toISOString() });
    if (this.logs.length > 200) this.logs.shift();
  }

  /** Number of in-flight CDP commands (exposed for diagnostics and tests). */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** True once the client has been closed or its socket failed. */
  get isClosed(): boolean {
    return this.closed;
  }

  private rejectAll(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  getRuntimeLogs(): RuntimeLogEntry[] {
    return [...this.logs];
  }

  clearRuntimeLogs(): void {
    this.logs = [];
  }

  async send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP connection is not open (cannot send ${method})`);
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = unknown>(expression: string, awaitPromise = false, timeoutMs = 15_000): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    }, timeoutMs);
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Runtime.evaluate error',
      );
    }
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.rejectAll(new Error('CDP client closed'));
    this.ws.close();
  }
}
