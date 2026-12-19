// E1: the real hook forwarder (scripts/agent-hook-forwarder.mjs) against the real server,
// with the card UI in Firefox. Every test uses its own session_id and unique cwd and finds
// its card by `.argo-card-location[title=<cwd>]`, so other cards never collide.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { freePort } from '../system/harness.js';
import { startStack, type Stack } from './stack.js';
import { runForwarder } from './forwarder.js';
import { permissionRequest, userPromptSubmit } from './claudeFixtures.js';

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

  await stack.browser.click(scoped(cwd, '.argo-questions .argo-approve'));

  const result = await held.done;
  assert.equal(result.code, 0);
  const body = JSON.parse(result.stdout) as { hookSpecificOutput: { decision: { behavior: string } } };
  assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');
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

