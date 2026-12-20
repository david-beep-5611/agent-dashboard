// E2: drives a real Claude Code session in a scratch project and checks how the
// dashboard's terminal-first approvals behave against it.
//
// Opt-in: every test is skipped unless AGENT_MONITOR_LIVE=1. It starts real
// Claude sessions (haiku, tiny prompts), so it runs only after the user's
// explicit go, through `npm run test:live`. See the Machine safety exception in
// AGENTS.md. Nothing runs at import time, and a skipped run creates no server,
// scratch project or terminal.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { WsMessage } from '@agent-monitor/shared';
import { startServer, openWs } from '../system/harness.js';
import type { RunningServer, WsClient } from '../system/harness.js';
import { HOOK_LOG_NAME, claudeArgs, createScratch } from './scratch.js';
import type { Scratch } from './scratch.js';
import { ENTER, ESC, describeFailure, describeRowHistory, newScreenText, squash, startTerminal, trustDialogKeys } from './terminal.js';
import type { Terminal } from './terminal.js';

const LIVE = process.env.AGENT_MONITOR_LIVE === '1';
const SKIP = LIVE ? false : 'set AGENT_MONITOR_LIVE=1 to run the live Claude tests (npm run test:live)';
const SCENARIO_TIMEOUT_MS = 120_000;
// L3 waits up to 100 s for the idle Notification after Esc, on top of its set-up.
const L3_TIMEOUT_MS = 200_000;
const PERMISSION_PROMPT = /Do\s*you\s*want\s*to\s*proceed|permission/i;
const TOUCH_PROMPT = 'Run this exact command with the Bash tool and nothing else: touch hello.txt';

// The fields this plan adds to the approval frame. The shared type may not carry
// all of them at every commit, so read them through a local shape.
interface ApprovalFrame {
  id: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'answered_in_terminal';
  resolvedBy?: 'dashboard' | 'terminal' | 'auto-approve';
  subagentId?: string;
  subagentType?: string;
  toolName: string;
}

let server: RunningServer | undefined;
let ws: WsClient | undefined;
let scratch: Scratch | undefined;
let terminal: Terminal | undefined;

describe('live Claude Code', () => {
  before(async () => {
    if (!LIVE) return;
    server = await startServer();
    ws = await openWs(server.baseUrl);
    scratch = await createScratch({ forwarderUrl: `${server.baseUrl}/api/hooks/claude` });
  });

  // Runs even when a test failed. Every step runs; the first error is rethrown.
  after(async () => {
    if (!LIVE) return;
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<void> | void): Promise<void> => {
      try {
        await fn();
      } catch (error) {
        errors.push(error);
      }
    };
    await step(() => terminal?.stop());
    await step(() => ws?.close());
    await step(() => server?.stop());
    await step(() => scratch?.cleanup());
    await step(() => scratch?.assertNoTraces());
    if (errors.length > 0) throw errors[0];
  });

  test('L1: the terminal prompt stays open while the hook is held; a dashboard approve runs the tool', { skip: SKIP, timeout: SCENARIO_TIMEOUT_MS }, async () => {
    await withClaude(async (term, from) => {
      await submit(term, TOUCH_PROMPT);
      const pending = await waitApproval(from, (a) => a.status === 'pending' && a.toolName === 'Bash' && !a.subagentId);
      await term.waitFor(PERMISSION_PROMPT, 30_000);
      assert.equal(fileExists('hello.txt'), false, 'the tool must not run before the answer');

      await answerFromDashboard(pending.id, 'approve');

      const resolved = await waitApproval(from, (a) => a.id === pending.id && a.status !== 'pending');
      assert.equal(resolved.status, 'approved');
      assert.equal(resolved.resolvedBy, 'dashboard');
      await waitUntil(() => fileExists('hello.txt'), 30_000, 'hello.txt after the dashboard approve');
    });
  });

  test('L2: an answer in the terminal closes the row as a terminal outcome', { skip: SKIP, timeout: SCENARIO_TIMEOUT_MS }, async () => {
    await withClaude(async (term, from) => {
      await submit(term, TOUCH_PROMPT);
      const pending = await waitApproval(from, (a) => a.status === 'pending' && a.toolName === 'Bash' && !a.subagentId);
      const screen = await term.waitFor(PERMISSION_PROMPT, 30_000);

      // Accept in the terminal: option 1 when the prompt lists it, else ENTER.
      term.send(/1\.\s*Yes/i.test(screen) || /1\.Yes/i.test(squash(screen)) ? '1' : ENTER);

      const resolved = await waitApproval(from, (a) => a.id === pending.id && a.status !== 'pending');
      assert.ok(['approved', 'answered_in_terminal'].includes(resolved.status), `status was ${resolved.status}`);
      assert.equal(resolved.resolvedBy, 'terminal');
      await waitUntil(() => fileExists('hello.txt'), 30_000, 'hello.txt after the terminal answer');
    });
  });

  test('L3: Esc at the prompt is detected as a terminal rejection', { skip: SKIP, timeout: L3_TIMEOUT_MS }, async () => {
    await withClaude(async (term, from) => {
      await submit(term, TOUCH_PROMPT);
      const pending = await waitApproval(from, (a) => a.status === 'pending' && a.toolName === 'Bash' && !a.subagentId);
      await term.waitFor(PERMISSION_PROMPT, 30_000);

      term.send(ESC);

      // Esc kills the held hook, so the row first goes to `expired`. A later event
      // of the same turn raises it to `rejected` / `terminal`. Do not send a new
      // prompt: it would start a new turn, and by the plan's open question 1b an
      // expired row of an older turn is no longer raised. The idle `Notification`
      // of the same turn (about 60 s after Esc) is what is awaited.
      const isTerminal = (a: ApprovalFrame): boolean => a.id === pending.id && a.resolvedBy === 'terminal';
      const resolved = await waitApproval(from, isTerminal, 100_000);
      const history = describeRowHistory(approvalFrames(from), pending.id);
      assert.equal(resolved.status, 'rejected', history);
      assert.equal(resolved.resolvedBy, 'terminal', history);
      assert.equal(fileExists('hello.txt'), false, 'the rejected command must not run');
    });
  });

  test('L4: a background probe subagent carries agent_id and agent_type; a dashboard approve lets it continue', { skip: SKIP, timeout: SCENARIO_TIMEOUT_MS }, async () => {
    await withClaude(async (term, from) => {
      await submit(term, 'Use the probe subagent, in the background, to run exactly this command: touch hello.txt');
      const pending = await waitApproval(
        from,
        (a) => a.status === 'pending' && a.subagentType === 'probe',
        90_000
      );
      assert.equal(pending.subagentType, 'probe');
      assert.ok(typeof pending.subagentId === 'string' && pending.subagentId.length > 0, 'subagentId is set');

      await answerFromDashboard(pending.id, 'approve');

      const resolved = await waitApproval(from, (a) => a.id === pending.id && a.status !== 'pending');
      assert.equal(resolved.status, 'approved');
      assert.equal(resolved.resolvedBy, 'dashboard');
      await waitUntil(() => fileExists('hello.txt'), 60_000, 'hello.txt after the subagent approve');
    });
  });
});

// ---- helpers ---------------------------------------------------------------

function liveScratch(): Scratch {
  if (!scratch) throw new Error('the scratch project is not set up');
  return scratch;
}

function liveWs(): WsClient {
  if (!ws) throw new Error('the WebSocket is not open');
  return ws;
}

function fileExists(name: string): boolean {
  return fs.existsSync(path.join(liveScratch().dir, name));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms: ${what}`);
    await sleep(200);
  }
}

// Starts one Claude session in the scratch dir and hands the test the terminal and
// the index of the first WebSocket frame that belongs to it. Always stops the terminal.
async function withClaude(body: (term: Terminal, from: number) => Promise<void>): Promise<void> {
  const dir = liveScratch().dir;
  fs.rmSync(path.join(dir, 'hello.txt'), { force: true });
  fs.rmSync(path.join(dir, HOOK_LOG_NAME), { force: true });
  const from = liveWs().messages.length;

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.AGENT_MONITOR_TOKEN;
  delete env.GROK_HOOK_EVENT;
  const term = startTerminal({
    cwd: dir,
    command: 'claude',
    args: claudeArgs(),
    env
  });
  terminal = term;
  try {
    await waitReady(term);
    await body(term, from);
  } catch (error) {
    const original = error instanceof Error ? error.message : String(error);
    const hasSettings = fs.existsSync(path.join(dir, '.claude', 'settings.json'));
    const helloExists = fileExists('hello.txt');
    let hookLog: string | undefined;
    try {
      hookLog = fs.readFileSync(path.join(dir, HOOK_LOG_NAME), 'utf8');
    } catch {
      hookLog = undefined;
    }
    const block = describeFailure(term.screen(), liveWs().messages.slice(from), dir, hasSettings, helloExists, hookLog);
    throw new Error(`${original}\n${block}`, { cause: error });
  } finally {
    await term.stop();
    fs.rmSync(path.join(dir, 'hello.txt'), { force: true });
  }
}

// Waits until the start-up output settles, getting past the trust-folder dialog.
// The dialog's default is "No, exit", so the keys come from trustDialogKeys.
// The screen text only grows, so after each answer only the output that arrived
// since then is checked: the dismissed dialog stays in the older text.
async function waitReady(term: Terminal): Promise<void> {
  const failure = /didn'?tstartbecausethisfolderisn'?ttrusted/i;
  const refused = (text: string): boolean => failure.test(squash(text));
  const fail = (): never => {
    throw new Error('Claude Code did not accept the trust dialog');
  };

  await term.waitQuiet(2500, 60_000);
  let fresh = term.screen();
  for (let attempt = 0; ; attempt++) {
    if (refused(fresh)) fail();
    const keys = trustDialogKeys(fresh);
    if (keys.length === 0) break;
    if (attempt >= 3) fail();
    const before = term.screen();
    for (const [index, key] of keys.entries()) {
      if (index > 0) await sleep(300);
      term.send(key);
    }
    await sleep(1000);
    await term.waitQuiet(2500, 60_000);
    const after = term.screen();
    const added = newScreenText(before, after);
    if (added === undefined) {
      // Cannot tell what is new: assume no dialog and send no more keys. Failure
      // text cannot be old here (it would have thrown), so any in `after` is new.
      if (refused(after)) fail();
      break;
    }
    fresh = added;
  }
  if (term.screen().trim() === '') throw new Error('Claude printed nothing after start-up');
}

// Types the text, then presses ENTER separately so the TUI does not read it as a paste.
async function submit(term: Terminal, text: string): Promise<void> {
  term.send(text);
  await sleep(500);
  term.send(ENTER);
}

function approvalFrames(from: number): ApprovalFrame[] {
  return liveWs().messages
    .slice(from)
    .filter((m): m is Extract<WsMessage, { type: 'approval' }> => m.type === 'approval')
    .map((m) => m.payload as unknown as ApprovalFrame);
}

async function tryWaitApproval(
  from: number,
  pred: (approval: ApprovalFrame) => boolean,
  timeoutMs: number
): Promise<ApprovalFrame | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = approvalFrames(from).find(pred);
    if (found) return found;
    if (Date.now() >= deadline) return undefined;
    await sleep(100);
  }
}

async function waitApproval(
  from: number,
  pred: (approval: ApprovalFrame) => boolean,
  timeoutMs = 60_000
): Promise<ApprovalFrame> {
  const found = await tryWaitApproval(from, pred, timeoutMs);
  if (!found) {
    const seen = approvalFrames(from).map((a) => `${a.toolName}:${a.status}:${a.resolvedBy ?? '-'}:${a.subagentType ?? '-'}`);
    throw new Error(`no matching approval frame within ${timeoutMs}ms. Frames seen: ${JSON.stringify(seen)}`);
  }
  return found;
}

async function answerFromDashboard(id: string, action: 'approve' | 'reject'): Promise<void> {
  if (!server) throw new Error('the server is not running');
  const res = await fetch(`${server.baseUrl}/api/approvals/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
  assert.equal(res.status, 200, `POST /api/approvals/<id>/${action} returned ${res.status}`);
}
