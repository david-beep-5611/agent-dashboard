// A minimal WebDriver BiDi client for driving headless Firefox with nothing but
// Node's global WebSocket. See plans/2026-12-14-argo-card-ui/tasks/08-e2e.md.
//
// Firefox (a snap on the host) speaks WebDriver BiDi: launch it with
// `--headless --no-remote --profile <dir> --remote-debugging-port <port>`,
// connect a WebSocket to `ws://127.0.0.1:<port>/session`, then issue commands
// such as session.new, browsingContext.navigate and script.evaluate.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from '../system/harness.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

// The remote value `script.evaluate` returns in `result.result`. `value` holds the
// plain value for string/number/boolean and nested remote values for array/object;
// a DOM node carries only `sharedId` (its `value` is null/absent).
interface RemoteValue {
  type?: string;
  value?: unknown;
}

// Convert a WebDriver BiDi remote value back to a plain JavaScript value. A DOM
// node (type 'node') is represented as the sentinel string '[node]' so a truthy
// check can never mistake a present element for an absent one (null/undefined).
function deserialize(remote: RemoteValue | undefined): unknown {
  if (!remote) return undefined;
  switch (remote.type) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
      return remote.value;
    case 'null':
      return null;
    case 'undefined':
      return undefined;
    case 'node':
      return '[node]';
    case 'array':
      return Array.isArray(remote.value)
        ? remote.value.map((item) => deserialize(item as RemoteValue))
        : remote.value;
    case 'object': {
      const out: Record<string, unknown> = {};
      if (Array.isArray(remote.value)) {
        for (const [key, value] of remote.value as Array<[string, RemoteValue]>) {
          out[key] = deserialize(value);
        }
      }
      return out;
    }
    default:
      return remote.value;
  }
}

export interface Browser {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  navigate(url: string): Promise<void>;
  evaluate<T>(expression: string): Promise<T>;
  waitFor(expression: string, timeoutMs?: number): Promise<true>;
  click(css: string): Promise<void>;
  close(): Promise<void>;
}

class BrowserImpl implements Browser {
  private readonly ws: WebSocket;
  private readonly child: ChildProcess;
  private readonly profileDir: string;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  context: string;

  constructor(ws: WebSocket, child: ChildProcess, profileDir: string) {
    this.ws = ws;
    this.child = child;
    this.profileDir = profileDir;
    this.context = '';
    this.ws.onmessage = (event) => this.onMessage(event);
  }

  private onMessage(event: { data: unknown }): void {
    let message: { id?: unknown; type?: unknown; error?: unknown; message?: unknown; result?: unknown };
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    // Events (e.g. log.entryAdded) carry no id; only command replies do.
    if (typeof message.id !== 'number') return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (message.type === 'error') {
      entry.reject(new Error(`BiDi ${String(message.error)}: ${String(message.message)}`));
    } else {
      entry.resolve(message.result);
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async navigate(url: string): Promise<void> {
    await this.send('browsingContext.navigate', { context: this.context, url, wait: 'complete' });
  }

  async evaluate<T>(expression: string): Promise<T> {
    // Deserialize the BiDi remote value directly rather than JSON.stringify-ing
    // the expression: JSON.stringify cannot serialize a DOM element (it throws
    // "cyclic object value"), and a raw element would otherwise come back as a
    // null/absent value and be mistaken for "not found".
    const result = (await this.send('script.evaluate', {
      expression,
      target: { context: this.context },
      awaitPromise: true
    })) as {
      type?: string;
      exceptionDetails?: { text?: string };
      result?: RemoteValue;
    };

    if (result.type === 'exception') {
      throw new Error(`script.evaluate threw: ${result.exceptionDetails?.text ?? 'unknown exception'}`);
    }
    return deserialize(result.result) as T;
  }

  async waitFor(expression: string, timeoutMs = 10000): Promise<true> {
    const deadline = Date.now() + timeoutMs;
    let lastError: string | undefined;
    while (Date.now() < deadline) {
      try {
        // Coerce the expression to a boolean inside the page, so a DOM element, a
        // string or null all reduce to a plain true/false instead of reaching the
        // serializer as an un-stringifiable node.
        if (await this.evaluate<boolean>(`(() => Boolean((${expression})))()`)) {
          return true;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await sleep(100);
    }

    let body = '';
    let argo = '';
    try {
      body = await this.evaluate<string>(`document.body ? document.body.innerText.slice(0, 500) : ''`);
    } catch {
      // The page may be mid-navigation; the excerpt is best-effort.
    }
    try {
      argo = await this.evaluate<string>(`document.querySelector('.argo')?.outerHTML.slice(0, 800) ?? ''`);
    } catch {
      // The card UI may not be mounted; best-effort.
    }
    throw new Error(
      `waitFor timed out after ${timeoutMs}ms` +
      (lastError ? `; last error: ${lastError}` : '') +
      `; body: ${body}` +
      `; .argo: ${argo}`
    );
  }

  async click(css: string): Promise<void> {
    const located = (await this.send('browsingContext.locateNodes', {
      context: this.context,
      locator: { type: 'css', value: css }
    })) as { nodes?: Array<{ sharedId?: string }> };
    const node = located.nodes?.[0];
    if (!node?.sharedId) {
      throw new Error(`click: no element matches ${css}`);
    }
    await this.send('input.performActions', {
      context: this.context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', origin: { type: 'element', element: { sharedId: node.sharedId } }, x: 0, y: 0 },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 }
          ]
        }
      ]
    });
  }

  async close(): Promise<void> {
    try {
      await Promise.race([this.send('session.end', {}), sleep(2000)]);
    } catch {
      // The session may already be gone; the WebSocket close below is enough.
    }
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGKILL');
      await Promise.race([
        new Promise<void>((resolve) => this.child.once('exit', () => resolve())),
        sleep(3000)
      ]);
    }
    await rm(this.profileDir, { recursive: true, force: true });
  }
}

export async function launchFirefox(): Promise<Browser> {
  const binary = process.env.E2E_FIREFOX ?? 'firefox';
  const port = await freePort();

  // The Firefox snap cannot see the host /tmp, so put the profile under the
  // snap's own common dir when it exists; otherwise fall back to os.tmpdir().
  const snapCommon = join(homedir(), 'snap', 'firefox', 'common');
  const base = existsSync(snapCommon) ? snapCommon : tmpdir();
  const profileDir = await mkdtemp(join(base, 'argo-e2e-'));

  const child = spawn(
    binary,
    ['--headless', '--no-remote', '--profile', profileDir, '--remote-debugging-port', String(port), 'about:blank'],
    {
      env: process.env, // keep the real HOME; the snap relies on it
      stdio: ['ignore', 'ignore', 'pipe']
    }
  );

  const stderrChunks: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => { stderrChunks.push(Buffer.from(chunk)); });
  let exited = false;
  child.on('exit', () => { exited = true; });

  const deadline = Date.now() + 20_000;
  let listening = false;
  while (Date.now() < deadline && !listening && !exited) {
    if (/WebDriver BiDi listening/.test(Buffer.concat(stderrChunks).toString('utf8'))) {
      listening = true;
      break;
    }
    await sleep(50);
  }
  if (!listening) {
    if (!exited) child.kill('SIGKILL');
    await rm(profileDir, { recursive: true, force: true });
    throw new Error(
      'firefox did not print the WebDriver BiDi listening line within 20s.\n' +
      `--- stderr ---\n${Buffer.concat(stderrChunks).toString('utf8')}`
    );
  }

  const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('WebSocket to firefox failed to open')));
  });

  const browser = new BrowserImpl(ws, child, profileDir);

  await browser.send('session.new', { capabilities: {} });
  const tree = (await browser.send('browsingContext.getTree', {})) as {
    contexts?: Array<{ context: string }>;
  };
  const top = tree.contexts?.[0];
  if (!top) {
    await browser.close();
    throw new Error('firefox reported no top-level browsing context');
  }
  browser.context = top.context;
  return browser;
}
