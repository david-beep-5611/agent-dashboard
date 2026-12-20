// A small pty driver on top of util-linux `script` (no dependency, no tmux).
// `script` gives the child a real terminal, which an interactive TUI needs.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export const ESC = '\u001b';
export const ENTER = '\r';
export const DOWN = '\u001b[B';

const SCREEN_CHARS = 20_000;
// The raw buffer is kept larger than the screen so that escape sequences cut at
// the start do not matter and the strip sees whole sequences.
const RAW_CHARS = 200_000;

// Removes ANSI escape sequences and carriage returns. A cursor-forward move
// becomes one space, so words that a TUI spaces with cursor moves stay apart.
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*C/g, ' ')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()*+][0-9A-Za-z]/g, '')
    .replace(/\u001b[@-Z\\-_=>]/g, '')
    .replace(/\r/g, '');
}

// Removes every whitespace character. The TUI moves the cursor instead of
// printing spaces, so the screen text can lose the spaces between words.
export function squash(text: string): string {
  return text.replace(/\s+/g, '');
}

// The keys that get past Claude Code's "trust this folder" dialog, from the screen
// text. [] when the screen shows no dialog. The default option is "No, exit".
export function trustDialogKeys(screen: string): string[] {
  const squashed = squash(screen);
  if (!squashed.includes('Itrustthisfolder')) return [];
  if (squashed.includes('❯No')) return [DOWN, ENTER];
  return [ENTER];
}

// The text that arrived between two screen snapshots, or undefined when `after`
// does not start with `before` (the window slid): then nothing can be compared.
export function newScreenText(before: string, after: string): string | undefined {
  return after.startsWith(before) ? after.slice(before.length) : undefined;
}

const FAILURE_SCREEN_CHARS = 2000;

// Formats the context block that a failed live scenario appends to its error:
// the end of the terminal screen, the WebSocket frame types seen, and the scratch dir.
export function describeFailure(
  screen: string,
  frames: Array<{ type: string; payload?: unknown }>,
  dir: string,
  hasSettings: boolean,
  helloExists?: boolean,
  hookLog?: string
): string {
  const counts = new Map<string, number>();
  for (const frame of frames) counts.set(frame.type, (counts.get(frame.type) ?? 0) + 1);
  const types = [...counts].map(([type, count]) => `${type} x${count}`).join(', ');
  const tail = screen.length > FAILURE_SCREEN_CHARS ? screen.slice(screen.length - FAILURE_SCREEN_CHARS) : screen;
  return [
    'Terminal screen (last 2000 characters):',
    tail,
    `Hook frames since the start of this scenario: ${frames.length}${types ? ` (${types})` : ''}`,
    `Scratch dir: ${dir}`,
    `Scratch dir .claude/settings.json exists: ${hasSettings ? 'yes' : 'no'}`,
    describeAgentFrames(frames),
    ...(helloExists === undefined ? [] : [`hello.txt exists: ${helloExists ? 'yes' : 'no'}`]),
    describeHookEvents(hookLog)
  ].join('\n');
}

const HOOK_EVENT_LIMIT = 40;

// One line with the hook event names that Claude sent, from the scratch project's
// hook log (lines `<epoch ms> <name>`). Shows only names and the seconds after the
// first event, so no prompt or message text can appear in it.
export function describeHookEvents(logText: string | undefined): string {
  const prefix = 'Hook events (seconds after the first, name): ';
  const events: Array<{ at: number; name: string }> = [];
  for (const line of (logText ?? '').split('\n')) {
    const match = /^(\d+) (\S+)$/.exec(line);
    if (match) events.push({ at: Number(match[1]), name: match[2] });
  }
  if (events.length === 0) return `${prefix}none`;
  const first = events[0].at;
  return `${prefix}${events.slice(-HOOK_EVENT_LIMIT).map((e) => `+${((e.at - first) / 1000).toFixed(1)}s ${e.name}`).join(', ')}`;
}

const AGENT_FRAME_GROUPS = 30;

// One line that shows how the card's status and current tool moved, from the
// `agent` frames only. It reads just `status` and `currentTool`, so no prompt or
// message text can appear in it.
export function describeAgentFrames(frames: Array<{ type: string; payload?: unknown }>): string {
  const prefix = 'Agent frames (status/currentTool, in order): ';
  const groups: Array<{ token: string; count: number }> = [];
  for (const frame of frames) {
    if (frame.type !== 'agent') continue;
    const payload = frame.payload;
    const fields = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
    const status = typeof fields.status === 'string' ? fields.status : '-';
    const tool = typeof fields.currentTool === 'string' ? fields.currentTool : '-';
    const token = `${status}/${tool}`;
    const last = groups.at(-1);
    if (last && last.token === token) last.count += 1;
    else groups.push({ token, count: 1 });
  }
  if (groups.length === 0) return `${prefix}none`;
  return `${prefix}${groups.slice(-AGENT_FRAME_GROUPS).map((g) => `${g.token} x${g.count}`).join(', ')}`;
}

// One line with the status and resolvedBy of every approval frame that has the
// given id, in order. It reads only `id`, `status` and `resolvedBy`, so no command
// text can appear in it.
export function describeRowHistory(
  frames: Array<{ id: string; status: string; resolvedBy?: string }>,
  id: string
): string {
  const prefix = 'Frames for this approval (status/resolvedBy, in order): ';
  const tokens = frames.filter((f) => f.id === id).map((f) => `${f.status}/${f.resolvedBy ?? '-'}`);
  return `${prefix}${tokens.length === 0 ? 'none' : tokens.join(', ')}`;
}

export interface TerminalOptions {
  cwd: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface Terminal {
  send(keys: string): void;
  screen(): string;
  waitFor(pattern: RegExp, timeoutMs: number): Promise<string>;
  // Resolves when the output has not changed for `quietMs` (and there was some).
  waitQuiet(quietMs: number, timeoutMs: number): Promise<string>;
  stop(): Promise<void>;
}

function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export function startTerminal(opts: TerminalOptions): Terminal {
  const commandLine = `stty cols 200 rows 50; ${[opts.command, ...opts.args].map(shellQuote).join(' ')}`;
  const child: ChildProcess = spawn('script', ['-qfec', commandLine, '/dev/null'], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let raw = '';
  let lastOutputAt = Date.now();
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', () => { exited = true; resolve(); });
    child.once('error', () => { exited = true; resolve(); });
  });
  const onData = (chunk: Buffer): void => {
    raw += chunk.toString('utf8');
    if (raw.length > RAW_CHARS) raw = raw.slice(raw.length - RAW_CHARS);
    lastOutputAt = Date.now();
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  // A write to a dead child must not crash the test process.
  child.stdin?.on('error', () => undefined);

  const screen = (): string => {
    const text = stripAnsi(raw);
    return text.length > SCREEN_CHARS ? text.slice(text.length - SCREEN_CHARS) : text;
  };

  return {
    send(keys: string): void {
      if (!exited) child.stdin?.write(keys);
    },
    screen,
    async waitFor(pattern: RegExp, timeoutMs: number): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const text = screen();
        if (pattern.test(text) || pattern.test(squash(text))) return text;
        if (Date.now() >= deadline) {
          throw new Error(`timed out after ${timeoutMs}ms waiting for ${pattern}. Last screen:\n${text.slice(-400)}`);
        }
        await sleep(100);
      }
    },
    async waitQuiet(quietMs: number, timeoutMs: number): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (raw.length > 0 && Date.now() - lastOutputAt >= quietMs) return screen();
        if (Date.now() >= deadline) {
          throw new Error(`the terminal did not go quiet for ${quietMs}ms within ${timeoutMs}ms. Last screen:\n${screen().slice(-400)}`);
        }
        await sleep(100);
      }
    },
    async stop(): Promise<void> {
      try {
        if (exited) return;
        child.kill('SIGTERM');
        const gone = await Promise.race([exitPromise.then(() => true), sleep(3000).then(() => false)]);
        if (!gone) {
          child.kill('SIGKILL');
          await Promise.race([exitPromise, sleep(1000)]);
        }
      } catch {
        // stop never throws.
      }
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
