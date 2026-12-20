// E1: the real hook forwarder (scripts/agent-hook-forwarder.mjs) against the real server,
// with the card UI in Firefox. Every test uses its own session_id and unique cwd and finds
// its card by `.argo-card-location[title=<cwd>]`, so other cards never collide.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { freePort, openWs, type WsClient } from '../system/harness.js';
import { startStack, type Stack } from './stack.js';
import { runForwarder } from './forwarder.js';
import {
  notification,
  permissionRequest,
  postToolUse,
  preToolUse,
  sessionEnd,
  stop,
  subagentStop,
  userPromptSubmit
} from './claudeFixtures.js';
import {
  makeTranscriptDir,
  mainTranscriptPath,
  subagentTranscriptPath,
  writeApprovedResult,
  writeRejection,
  writeToolUse
} from './transcripts.js';

let stack: Stack;

before(async () => {
  stack = await startStack();
  await stack.browser.navigate(`${stack.webBase}/`);
  await stack.browser.waitFor(`document.querySelector('.argo-live')`);
});

after(async () => {
  if (stack) await stack.stop();
});

const hookEndpoint = (baseUrl: string): string => `${baseUrl}/api/hooks/claude`;
const newCwd = (): string => `/tmp/e1-${randomUUID()}`;

// A selector scoped to one card's section, through its location element's title attribute.
function scoped(cwd: string, selector: string): string {
  return `.argo-card-location[title=${JSON.stringify(cwd)}] ~ ${selector}`;
}

function cardAttention(cwd: string): string {
  return `(() => {
    const loc = document.querySelector(${JSON.stringify(`.argo-card-location[title=${JSON.stringify(cwd)}]`)});
    return !!loc && loc.closest('.argo-card')?.classList.contains('argo-tone-attention') === true;
  })()`;
}

async function holdPermission(
  target: Stack,
  cwd: string,
  prompt: string
): Promise<ReturnType<typeof runForwarder>> {
  const sessionId = randomUUID();
  const endpoint = hookEndpoint(target.server.baseUrl);
  const prompted = await runForwarder(endpoint, userPromptSubmit({ sessionId, cwd, prompt })).done;
  assert.equal(prompted.code, 0);
  const held = runForwarder(endpoint, permissionRequest({ sessionId, cwd }));
  await target.browser.waitFor(cardAttention(cwd));
  return held;
}

test('Approve on the card makes the forwarder print allow and exit 0', { timeout: 60000 }, async () => {
  const cwd = newCwd();
  const held = await holdPermission(stack, cwd, 'approve me');
  const ws = await openWs(stack.server.baseUrl);
  try {
    await stack.browser.click(scoped(cwd, '.argo-questions .argo-approve'));

    const result = await held.done;
    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout) as { hookSpecificOutput: { decision: { behavior: string } } };
    assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');

    const frame = await ws.next((message) =>
      message.type === 'approval' &&
      (message.payload.payload as { cwd?: string }).cwd === cwd &&
      message.payload.status !== 'pending');
    assert.equal(frame.type === 'approval' && frame.payload.status, 'approved');
    assert.equal(frame.type === 'approval' && frame.payload.resolvedBy, 'dashboard');
  } finally {
    ws.close();
  }
});

test('Reject on the card makes the forwarder print deny without interrupt', { timeout: 60000 }, async () => {
  const cwd = newCwd();
  const held = await holdPermission(stack, cwd, 'reject me');

  await stack.browser.click(scoped(cwd, '.argo-questions .argo-reject'));

  const result = await held.done;
  assert.equal(result.code, 0);
  const body = JSON.parse(result.stdout) as {
    hookSpecificOutput: { decision: { behavior: string; message?: string } };
  };
  assert.equal(body.hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(body.hookSpecificOutput.decision.message, 'Rejected in Agent Monitor');
  assert.equal('interrupt' in body.hookSpecificOutput.decision, false);
});

test('stopping the server mid-hold leaves no decision', { timeout: 120000 }, async () => {
  // Its own stack, so the shared server keeps serving the other tests.
  const own = await startStack();
  try {
    await own.browser.navigate(`${own.webBase}/`);
    await own.browser.waitFor(`document.querySelector('.argo-live')`);
    const cwd = newCwd();
    const held = await holdPermission(own, cwd, 'stop the server');

    await own.server.stop();

    const result = await held.done;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '');
  } finally {
    await own.stop();
  }
});

test('a 503 from the server leaves no decision', { timeout: 30000 }, async () => {
  const stub: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        res.statusCode = 503;
        res.end('{"error":"unavailable"}');
      }, 200);
    });
  });
  const port = await freePort();
  await new Promise<void>((resolve) => stub.listen(port, '127.0.0.1', resolve));
  try {
    const result = await runForwarder(
      hookEndpoint(`http://127.0.0.1:${port}`),
      permissionRequest({ sessionId: randomUUID(), cwd: newCwd() })
    ).done;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '');
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
});

test('no server listening leaves no decision', { timeout: 30000 }, async () => {
  const port = await freePort();
  const result = await runForwarder(
    hookEndpoint(`http://127.0.0.1:${port}`),
    permissionRequest({ sessionId: randomUUID(), cwd: newCwd() })
  ).done;
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
});


// The card for one cwd as the page shows it: its status pill and how many questions it lists.
function cardState(cwd: string): string {
  return `(() => {
    const loc = document.querySelector(${JSON.stringify(`.argo-card-location[title=${JSON.stringify(cwd)}]`)});
    const card = loc?.closest('.argo-card');
    return card ? {
      label: card.querySelector('.argo-pill')?.textContent ?? '',
      questions: card.querySelectorAll('.argo-question').length
    } : null;
  })()`;
}

function cardShows(cwd: string, label: string, questions: number): string {
  return `(() => {
    const state = ${cardState(cwd)};
    return !!state && state.label === ${JSON.stringify(label)} && state.questions === ${questions};
  })()`;
}

// Clicks Approve or Reject on the question whose summary contains `command`.
function answer(cwd: string, command: string, button: 'argo-approve' | 'argo-reject'): string {
  return `(() => {
    const loc = document.querySelector(${JSON.stringify(`.argo-card-location[title=${JSON.stringify(cwd)}]`)});
    const question = [...(loc?.closest('.argo-card')?.querySelectorAll('.argo-question-approval') ?? [])]
      .find((el) => el.textContent.includes(${JSON.stringify(command)}));
    const target = question?.querySelector(${JSON.stringify(`.${button}`)});
    if (!target) return false;
    target.click();
    return true;
  })()`;
}

function decisionOf(stdout: string): string {
  return (JSON.parse(stdout) as { hookSpecificOutput: { decision: { behavior: string } } })
    .hookSpecificOutput.decision.behavior;
}

test('a main session and two subagents hold three approvals on one card and settle one by one', { timeout: 90000 }, async () => {
  const sessionId = randomUUID();
  const cwd = newCwd();
  const endpoint = hookEndpoint(stack.server.baseUrl);
  const tag = randomUUID().slice(0, 8);
  const commands = { main: `echo main-${tag}`, a: `echo agent-a-${tag}`, b: `echo agent-b-${tag}` };

  assert.equal((await runForwarder(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'three holds' })).done).code, 0);

  const exited = new Set<string>();
  const hold = (name: string, run: ReturnType<typeof runForwarder>): ReturnType<typeof runForwarder> => {
    void run.done.then(() => exited.add(name));
    return run;
  };

  // One request at a time, so the rows keep the order main, A, B.
  const main = hold('main', runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: commands.main }
  })));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 1));
  const agentA = hold('a', runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: commands.a }, agentId: 'agent-a', agentType: 'builder'
  })));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 2));
  const agentB = hold('b', runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: commands.b }, agentId: 'agent-b', agentType: 'reviewer'
  })));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 3));

  // Approve A: only A's forwarder answers.
  assert.equal(await stack.browser.evaluate<boolean>(answer(cwd, commands.a, 'argo-approve')), true);
  const resultA = await agentA.done;
  assert.equal(resultA.code, 0);
  assert.equal(decisionOf(resultA.stdout), 'allow');
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 2));
  assert.deepEqual([...exited].sort(), ['a']);

  // Reject B.
  assert.equal(await stack.browser.evaluate<boolean>(answer(cwd, commands.b, 'argo-reject')), true);
  const resultB = await agentB.done;
  assert.equal(resultB.code, 0);
  assert.equal(decisionOf(resultB.stdout), 'deny');
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 1));
  assert.deepEqual([...exited].sort(), ['a', 'b']);

  // A sibling tool event while main is still held must not flip the card to running.
  assert.equal((await runForwarder(endpoint, postToolUse({ sessionId, cwd })).done).code, 0);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await stack.browser.evaluate<boolean>(cardShows(cwd, 'Needs approval', 1)), true);
  assert.equal(exited.has('main'), false);

  // Approve main: nothing is pending any more.
  assert.equal(await stack.browser.evaluate<boolean>(answer(cwd, commands.main, 'argo-approve')), true);
  const resultMain = await main.done;
  assert.equal(resultMain.code, 0);
  assert.equal(decisionOf(resultMain.stdout), 'allow');
  await stack.browser.waitFor(cardShows(cwd, 'Running', 0));
});

// The chips of one card, as text, per question: the main row has none.
function chipsOf(cwd: string): string {
  return `(() => {
    const loc = document.querySelector(${JSON.stringify(`.argo-card-location[title=${JSON.stringify(cwd)}]`)});
    const rows = [...(loc?.closest('.argo-card')?.querySelectorAll('.argo-question-approval') ?? [])];
    return rows.map((row) => [...row.querySelectorAll('.argo-question-agent')].map((el) => el.textContent).join(','));
  })()`;
}

test('subagent rows show a chip with their type and the main row shows none', { timeout: 90000 }, async () => {
  const sessionId = randomUUID();
  const cwd = newCwd();
  const endpoint = hookEndpoint(stack.server.baseUrl);
  assert.equal((await runForwarder(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'labels' })).done).code, 0);

  // One request at a time, so the rows keep the order main, builder, reviewer.
  const held = [
    runForwarder(endpoint, permissionRequest({ sessionId, cwd, toolInput: { command: 'echo main-label' } }))
  ];
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 1));
  held.push(runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: 'echo builder-label' }, agentId: 'agent-a', agentType: 'builder'
  })));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 2));
  held.push(runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: 'echo reviewer-label' }, agentId: 'agent-b', agentType: 'reviewer'
  })));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 3));

  assert.deepEqual(await stack.browser.evaluate<string[]>(chipsOf(cwd)), ['', 'builder', 'reviewer']);

  // Release the three holds.
  for (const command of ['echo main-label', 'echo builder-label', 'echo reviewer-label']) {
    assert.equal(await stack.browser.evaluate<boolean>(answer(cwd, command, 'argo-approve')), true);
  }
  for (const run of held) assert.equal((await run.done).code, 0);
});

test('Approve on a row that was answered elsewhere removes the row without an error banner', { timeout: 90000 }, async () => {
  // Its own stack: the page gets a script that swallows every WebSocket frame on demand,
  // so it never learns that the server resolved the row.
  const own = await startStack();
  try {
    await own.browser.send('script.addPreloadScript', {
      functionDeclaration: `() => {
        window.__dropFrames = false;
        window.WebSocket = new Proxy(window.WebSocket, {
          construct(target, args) {
            const socket = new target(...args);
            socket.addEventListener('message', (event) => {
              if (window.__dropFrames) event.stopImmediatePropagation();
            });
            return socket;
          }
        });
      }`
    });
    await own.browser.navigate(`${own.webBase}/`);
    await own.browser.waitFor(`document.querySelector('.argo-live')`);

    const cwd = newCwd();
    const held = await holdPermission(own, cwd, 'answered elsewhere');
    await own.browser.waitFor(cardShows(cwd, 'Needs approval', 1));

    // From here the page hears nothing. Answer the row over HTTP, as the terminal would.
    await own.browser.evaluate(`(window.__dropFrames = true)`);
    const snapshot = await (await fetch(`${own.server.baseUrl}/api/snapshot`)).json() as {
      approvals: Array<{ id: string; status: string }>;
    };
    const pending = snapshot.approvals.filter((item) => item.status === 'pending');
    assert.equal(pending.length, 1);
    const direct = await fetch(`${own.server.baseUrl}/api/approvals/${pending[0].id}/approve`, { method: 'POST' });
    assert.equal(direct.status, 200);
    const result = await held.done;
    assert.equal(decisionOf(result.stdout), 'allow');

    // The page still shows the stale row. Its Approve button now gets a 404.
    assert.equal(await own.browser.evaluate<boolean>(`document.querySelectorAll('.argo-question-approval').length === 1`), true);
    await own.browser.click(scoped(cwd, '.argo-questions .argo-approve'));

    await own.browser.waitFor(`document.querySelectorAll('.argo-question-approval').length === 0`);
    assert.equal(await own.browser.evaluate<boolean>(`document.querySelector('.argo-error') === null`), true);
  } finally {
    await own.stop();
  }
});


// ---- Terminal-first: answers given in the terminal are detected from later events. ----


// The next `approval` frame of this cwd and command with the given status.
async function frameFor(ws: WsClient, cwd: string, command: string, status: string): Promise<ApprovalRequest> {
  const frame = await ws.next((message) =>
    message.type === 'approval' &&
    (message.payload.payload as { cwd?: string }).cwd === cwd &&
    message.payload.summary.includes(command) &&
    message.payload.status === status, 15000);
  assert.equal(frame.type, 'approval');
  return (frame as { payload: ApprovalRequest }).payload;
}

function questionCount(cwd: string, count: number): string {
  return `(() => {
    const state = ${cardState(cwd)};
    return (state?.questions ?? 0) === ${count};
  })()`;
}

// Sends one hook event through its own forwarder and checks that it exits cleanly.
async function sendEvent(endpoint: string, payload: Record<string, unknown>): Promise<void> {
  const result = await runForwarder(endpoint, payload).done;
  assert.equal(result.code, 0);
}

function track(run: ReturnType<typeof runForwarder>): { exited: () => boolean } {
  let done = false;
  void run.done.then(() => { done = true; });
  return { exited: () => done };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('rule 1: a rejection in the transcript releases a held hook at the next event', { timeout: 90000 }, async () => {
  const transcripts = makeTranscriptDir();
  const ws = await openWs(stack.server.baseUrl);
  try {
    const sessionId = randomUUID();
    const cwd = newCwd();
    const endpoint = hookEndpoint(stack.server.baseUrl);
    const main = mainTranscriptPath(transcripts.dir, sessionId);
    const tag = randomUUID().slice(0, 8);
    const mainCommand = `echo r1-main-${tag}`;
    const subCommand = `echo r1-sub-${tag}`;
    await sendEvent(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'rule one' }));

    const heldMain = runForwarder(endpoint, permissionRequest({
      sessionId, cwd, toolInput: { command: mainCommand }, transcriptPath: main
    }));
    await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 1));
    const heldSub = runForwarder(endpoint, permissionRequest({
      sessionId, cwd, toolInput: { command: subCommand }, agentId: 'agent-r1', agentType: 'builder', transcriptPath: main
    }));
    await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 2));

    // The terminal prompts were answered "no": Claude wrote both rejections.
    writeToolUse(main, { id: 'toolu_main', input: { command: mainCommand } });
    writeRejection(main, 'toolu_main');
    const subFile = subagentTranscriptPath(main, 'agent-r1');
    writeToolUse(subFile, { id: 'toolu_sub', input: { command: subCommand } });
    writeRejection(subFile, 'toolu_sub');

    await sendEvent(endpoint, notification({ sessionId, cwd }));

    for (const held of [heldMain, heldSub]) {
      const result = await held.done;
      assert.equal(result.code, 0);
      assert.equal(result.stdout, '');
    }
    await stack.browser.waitFor(questionCount(cwd, 0));
    for (const command of [mainCommand, subCommand]) {
      const frame = await frameFor(ws, cwd, command, 'rejected');
      assert.equal(frame.resolvedBy, 'terminal');
    }
  } finally {
    ws.close();
    transcripts.cleanup();
  }
});

test('rule 2: only a matching PostToolUse of the same agent approves the row', { timeout: 90000 }, async () => {
  const transcripts = makeTranscriptDir();
  const ws = await openWs(stack.server.baseUrl);
  try {
    const sessionId = randomUUID();
    const cwd = newCwd();
    const endpoint = hookEndpoint(stack.server.baseUrl);
    const command = `echo r2-${randomUUID().slice(0, 8)}`;
    // A call that ran is not a rejection.
    const main = mainTranscriptPath(transcripts.dir, sessionId);
    writeToolUse(main, { id: 'toolu_ran', input: { command } });
    writeApprovedResult(main, 'toolu_ran');
    await sendEvent(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'rule two' }));

    const held = runForwarder(endpoint, permissionRequest({
      sessionId, cwd, toolInput: { command }, transcriptPath: main
    }));
    const state = track(held);
    await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 1));

    // None of these is the answer to this prompt.
    await sendEvent(endpoint, preToolUse({ sessionId, cwd, toolInput: { command } }));
    await sendEvent(endpoint, postToolUse({ sessionId, cwd, toolName: 'Bash', toolInput: { command: `${command} --other` } }));
    await sendEvent(endpoint, postToolUse({
      sessionId, cwd, toolName: 'Bash', toolInput: { command }, agentId: 'someone-else', agentType: 'builder'
    }));
    await sleep(500);
    assert.equal(state.exited(), false);
    assert.equal(await stack.browser.evaluate<boolean>(cardShows(cwd, 'Needs approval', 1)), true);

    await sendEvent(endpoint, postToolUse({ sessionId, cwd, toolName: 'Bash', toolInput: { command } }));

    const result = await held.done;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '');
    await stack.browser.waitFor(questionCount(cwd, 0));
    const frame = await frameFor(ws, cwd, command, 'approved');
    assert.equal(frame.resolvedBy, 'terminal');
  } finally {
    ws.close();
    transcripts.cleanup();
  }
});

test('rule 3: Stop, SubagentStop and SessionEnd close only their own rows', { timeout: 120000 }, async () => {
  const ws = await openWs(stack.server.baseUrl);
  const sessionId = randomUUID();
  const cwd = newCwd();
  const endpoint = hookEndpoint(stack.server.baseUrl);
  const tag = randomUUID().slice(0, 8);
  const commands = { main: `echo r3-main-${tag}`, a: `echo r3-a-${tag}`, b: `echo r3-b-${tag}`, c: `echo r3-c-${tag}` };
  await sendEvent(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'rule three' }));

  const runs = {
    main: runForwarder(endpoint, permissionRequest({ sessionId, cwd, toolInput: { command: commands.main } })),
    a: undefined as ReturnType<typeof runForwarder> | undefined,
    b: undefined as ReturnType<typeof runForwarder> | undefined,
    c: undefined as ReturnType<typeof runForwarder> | undefined
  };
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 1));
  runs.a = runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: commands.a }, agentId: 'agent-a', agentType: 'builder'
  }));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 2));
  runs.b = runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: commands.b }, agentId: 'agent-b', agentType: 'reviewer'
  }));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 3));
  runs.c = runForwarder(endpoint, permissionRequest({
    sessionId, cwd, toolInput: { command: commands.c }, agentId: 'agent-c', agentType: 'probe'
  }));
  await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 4));
  const states = { main: track(runs.main), a: track(runs.a), b: track(runs.b), c: track(runs.c) };

  try {
    // SubagentStop closes agent A only.
    await sendEvent(endpoint, subagentStop({ sessionId, cwd, agentId: 'agent-a', agentType: 'builder' }));
    const resultA = await runs.a.done;
    assert.equal(resultA.code, 0);
    assert.equal(resultA.stdout, '');
    assert.equal((await frameFor(ws, cwd, commands.a, 'answered_in_terminal')).resolvedBy, 'terminal');
    await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 3));
    assert.deepEqual([states.main.exited(), states.b.exited(), states.c.exited()], [false, false, false]);

    // The other subagent's row is still actionable on the dashboard.
    assert.equal(await stack.browser.evaluate<boolean>(answer(cwd, commands.b, 'argo-approve')), true);
    const resultB = await runs.b.done;
    assert.equal(decisionOf(resultB.stdout), 'allow');
    await stack.browser.waitFor(cardShows(cwd, 'Needs approval', 2));

    // A main Stop closes the main row, and the subagent C keeps waiting.
    await sendEvent(endpoint, stop({ sessionId, cwd }));
    const resultMain = await runs.main.done;
    assert.equal(resultMain.code, 0);
    assert.equal(resultMain.stdout, '');
    assert.equal((await frameFor(ws, cwd, commands.main, 'answered_in_terminal')).resolvedBy, 'terminal');
    await sleep(500);
    assert.equal(states.c.exited(), false);

    // SessionEnd closes whatever is left.
    await sendEvent(endpoint, sessionEnd({ sessionId, cwd }));
    const resultC = await runs.c.done;
    assert.equal(resultC.code, 0);
    assert.equal(resultC.stdout, '');
    assert.equal((await frameFor(ws, cwd, commands.c, 'answered_in_terminal')).resolvedBy, 'terminal');
    await stack.browser.waitFor(questionCount(cwd, 0));
  } finally {
    ws.close();
    for (const run of [runs.main, runs.a, runs.b, runs.c]) run?.kill('SIGKILL');
  }
});

test('rule 4: a killed hook expires the row without an outcome owner', { timeout: 60000 }, async () => {
  const ws = await openWs(stack.server.baseUrl);
  try {
    const cwd = newCwd();
    const command = `echo r4-kill-${randomUUID().slice(0, 8)}`;
    const held = runForwarder(hookEndpoint(stack.server.baseUrl), permissionRequest({
      sessionId: randomUUID(), cwd, toolInput: { command }
    }));
    await stack.browser.waitFor(cardAttention(cwd));

    // Claude kills the hook at its 600 s limit.
    held.kill('SIGTERM');
    await held.done;

    const frame = await frameFor(ws, cwd, command, 'expired');
    assert.equal(frame.resolvedBy, undefined);
  } finally {
    ws.close();
  }
});

test('rule 4: the server timeout expires the row and gives no decision', { timeout: 90000 }, async () => {
  const own = await startStack({ AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS: '1500' });
  const ws = await openWs(own.server.baseUrl);
  try {
    const cwd = newCwd();
    const command = `echo r4-timeout-${randomUUID().slice(0, 8)}`;
    const result = await runForwarder(hookEndpoint(own.server.baseUrl), permissionRequest({
      sessionId: randomUUID(), cwd, toolInput: { command }
    })).done;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '');
    const frame = await frameFor(ws, cwd, command, 'expired');
    assert.equal(frame.resolvedBy, undefined);
  } finally {
    ws.close();
    await own.stop();
  }
});

test('the terminal is master: an expired row is upgraded and then final', { timeout: 120000 }, async () => {
  const transcripts = makeTranscriptDir();
  const ws = await openWs(stack.server.baseUrl);
  try {
    const sessionId = randomUUID();
    const cwd = newCwd();
    const endpoint = hookEndpoint(stack.server.baseUrl);
    const main = mainTranscriptPath(transcripts.dir, sessionId);
    const tag = randomUUID().slice(0, 8);
    const approvedCommand = `echo master-ok-${tag}`;
    const rejectedCommand = `echo master-no-${tag}`;
    await sendEvent(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'terminal is master' }));

    const ids: Record<string, string> = {};
    for (const command of [approvedCommand, rejectedCommand]) {
      const held = runForwarder(endpoint, permissionRequest({
        sessionId, cwd, toolInput: { command }, transcriptPath: main
      }));
      ids[command] = (await frameFor(ws, cwd, command, 'pending')).id;
      held.kill('SIGTERM');
      await held.done;
      await frameFor(ws, cwd, command, 'expired');
    }

    // A matching PostToolUse and a transcript rejection upgrade the expired rows.
    await sendEvent(endpoint, postToolUse({ sessionId, cwd, toolName: 'Bash', toolInput: { command: approvedCommand } }));
    assert.equal((await frameFor(ws, cwd, approvedCommand, 'approved')).resolvedBy, 'terminal');
    writeToolUse(main, { id: 'toolu_master', input: { command: rejectedCommand } });
    writeRejection(main, 'toolu_master');
    await sendEvent(endpoint, notification({ sessionId, cwd }));
    assert.equal((await frameFor(ws, cwd, rejectedCommand, 'rejected')).resolvedBy, 'terminal');

    // A dashboard click on an upgraded row finds nothing to change.
    for (const command of [approvedCommand, rejectedCommand]) {
      const click = await fetch(`${stack.server.baseUrl}/api/approvals/${ids[command]}/approve`, { method: 'POST' });
      assert.equal(click.status, 404);
    }
    const dashboardFrames = ws.messages.filter((message) =>
      message.type === 'approval' &&
      (message.payload.payload as { cwd?: string }).cwd === cwd &&
      message.payload.resolvedBy === 'dashboard');
    assert.equal(dashboardFrames.length, 0);
  } finally {
    ws.close();
    transcripts.cleanup();
  }
});

test('the terminal is master only within the turn: a new prompt ends the upgrade window (1b)', { timeout: 90000 }, async () => {
  const ws = await openWs(stack.server.baseUrl);
  try {
    const sessionId = randomUUID();
    const cwd = newCwd();
    const endpoint = hookEndpoint(stack.server.baseUrl);
    const command = `echo turn-${randomUUID().slice(0, 8)}`;
    await sendEvent(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'first turn' }));
    const held = runForwarder(endpoint, permissionRequest({ sessionId, cwd, toolInput: { command } }));
    await frameFor(ws, cwd, command, 'pending');
    held.kill('SIGTERM');
    await held.done;
    await frameFor(ws, cwd, command, 'expired');

    await sendEvent(endpoint, userPromptSubmit({ sessionId, cwd, prompt: 'second turn' }));
    await sendEvent(endpoint, postToolUse({ sessionId, cwd, toolName: 'Bash', toolInput: { command } }));
    await sleep(500);

    const upgraded = ws.messages.some((message) =>
      message.type === 'approval' &&
      (message.payload.payload as { cwd?: string }).cwd === cwd &&
      message.payload.status === 'approved');
    assert.equal(upgraded, false);
  } finally {
    ws.close();
  }
});
