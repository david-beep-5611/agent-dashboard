// E1: the real hook forwarder (scripts/agent-hook-forwarder.mjs) against the real server,
// with the card UI in Firefox. Every test uses its own session_id and unique cwd and finds
// its card by `.argo-card-location[title=<cwd>]`, so other cards never collide.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { freePort, openWs } from '../system/harness.js';
import { startStack, type Stack } from './stack.js';
import { runForwarder } from './forwarder.js';
import { permissionRequest, postToolUse, userPromptSubmit } from './claudeFixtures.js';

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
