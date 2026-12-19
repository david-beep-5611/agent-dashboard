import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DashboardSnapshot, WsMessage } from '@agent-monitor/shared';

// tests/system/harness.ts sits two levels below the repository root.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export interface RunningServer {
  port: number;
  baseUrl: string;
  stop(): Promise<void>;
}

// Listen on port 0, read the assigned port, then release it for the server.
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

// Boot the real server process via tsx, isolated from the developer's HOME,
// .env and data dir, and drive it only over HTTP/WebSocket.
export interface StartServerOptions {
  // Extra child env; spread last, so it can override the defaults below.
  env?: Record<string, string>;
  // Runs after the home dir exists and before the server is spawned.
  seedHome?: (homeDir: string) => void | Promise<void>;
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const port = await freePort();
  const tempDir = await mkdtemp(join(tmpdir(), 'agent-monitor-sys-'));
  const homeDir = join(tempDir, 'home');
  await mkdir(homeDir, { recursive: true });
  await options.seedHome?.(homeDir);

  const tsxBin = join(repoRoot, 'node_modules', '.bin', 'tsx');
  const entry = join(repoRoot, 'apps', 'server', 'src', 'index.ts');

  const child = spawn(tsxBin, [entry], {
    cwd: tempDir,
    env: {
      // Deliberately minimal: no inherited AGENT_MONITOR_* or token, and a
      // fresh HOME so ~/.claude, ~/.local/share/opencode and ~/.grok are empty.
      PATH: process.env.PATH ?? '',
      HOME: homeDir,
      AGENT_MONITOR_HOST: '127.0.0.1',
      AGENT_MONITOR_PORT: String(port),
      AGENT_MONITOR_DATA_DIR: join(tempDir, 'data'),
      AGENT_MONITOR_WINDOWS_PS: '0',
      // Discovery is off, so the startup poll and interval never run. The
      // startup poll would otherwise shell out (ps, claude agents --json) and
      // finish after the test posts its hooks, marking hook-only agents idle.
      AGENT_MONITOR_DISCOVERY: '0',
      AGENT_MONITOR_POLL_MS: '3600000',
      ...options.env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });

  let exited = false;
  const exitPromise = once(child, 'exit');
  child.on('exit', () => { exited = true; });

  const baseUrl = `http://127.0.0.1:${port}`;
  const ready = await (async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (exited) return false;
      try {
        const res = await fetch(`${baseUrl}/api/snapshot`);
        if (res.status === 200) return true;
      } catch {
        // Not listening yet.
      }
      await sleep(100);
    }
    return false;
  })();

  if (!ready) {
    if (!exited) child.kill('SIGKILL');
    throw new Error(
      `Agent Monitor server did not answer GET /api/snapshot with 200 within 20s.\n` +
      `--- child output ---\n${output}`
    );
  }

  let stopped = false;
  return {
    port,
    baseUrl,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const terminated = await Promise.race([
          exitPromise.then(() => true),
          sleep(3000).then(() => false)
        ]);
        if (!terminated) {
          child.kill('SIGKILL');
          await exitPromise;
        }
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  };
}

// Claude Code's hook endpoint, with a JSON body.
export async function postHook(baseUrl: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseUrl}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

export async function snapshot(baseUrl: string, query = ''): Promise<DashboardSnapshot> {
  const url = query ? `${baseUrl}/api/snapshot?${query}` : `${baseUrl}/api/snapshot`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`GET ${url} returned ${res.status}`);
  }
  return res.json() as Promise<DashboardSnapshot>;
}

export interface WsClient {
  messages: WsMessage[];
  next(pred: (message: WsMessage) => boolean, timeoutMs?: number): Promise<WsMessage>;
  close(): void;
}

// Node 22 ships a global WebSocket. Frames are accumulated so a test can both
// inspect everything received and await the next frame matching a predicate.
export async function openWs(baseUrl: string): Promise<WsClient> {
  const url = new URL('/ws', baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);

  const messages: WsMessage[] = [];
  const waiters: Array<{
    pred: (message: WsMessage) => boolean;
    resolve: (message: WsMessage) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as WsMessage;
    messages.push(message);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i];
      if (waiter.pred(message)) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(message);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
  });

  return {
    messages,
    next(pred, timeoutMs = 5000) {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<WsMessage>((resolve, reject) => {
        const waiter = {
          pred,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error('timed out waiting for a WebSocket message'));
          }, timeoutMs)
        };
        waiters.push(waiter);
      });
    },
    close() {
      socket.close();
    }
  };
}

// Poll fn every 50 ms until it yields a defined value, then return it.
export async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(
    `waitFor timed out after ${timeoutMs}ms` +
    (lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : '')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
