// End-to-end test of the card UI in a real browser: the real server (booted by
// tests/system/harness.ts), a Vite dev server on a free port whose VITE_API_BASE
// points at it, and headless Firefox driven over WebDriver BiDi (tests/e2e/bidi.ts).
//
// Every test posts its own session_id and unique cwd and finds *its* card as the
// `.argo-card` whose `.argo-card-location` text equals that cwd, so real sessions
// a host discovery may list can never collide.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  startServer,
  postHook,
  waitFor,
  freePort,
  type RunningServer
} from '../system/harness.js';
import { launchFirefox, type Browser } from './bidi.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

let server: RunningServer;
let webPort: number;
let webBase: string;
let vite: ChildProcess;
let browser: Browser;

before(async () => {
  server = await startServer();

  webPort = await freePort();
  webBase = `http://127.0.0.1:${webPort}`;
  const viteBin = join(repoRoot, 'node_modules', '.bin', 'vite');
  vite = spawn(
    viteBin,
    ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort', 'apps/web'],
    {
      cwd: repoRoot,
      env: { ...process.env, VITE_API_BASE: server.baseUrl },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  let viteOutput = '';
  vite.stdout?.on('data', (chunk: Buffer) => { viteOutput += chunk.toString(); });
  vite.stderr?.on('data', (chunk: Buffer) => { viteOutput += chunk.toString(); });

  await waitFor(async () => {
    try {
      const res = await fetch(`${webBase}/`);
      return res.status === 200 ? true : undefined;
    } catch {
      return undefined;
    }
  }, 30000).catch(() => {
    throw new Error(`vite did not serve ${webBase}/ within 30s.\n--- vite output ---\n${viteOutput}`);
  });

  browser = await launchFirefox();
});

after(async () => {
  if (browser) await browser.close().catch(() => {});
  await stopVite();
  // The last test already stops the server; tolerate that so `after` is safe.
  if (server) await server.stop().catch(() => {});
});

async function stopVite(): Promise<void> {
  if (!vite || vite.exitCode !== null || vite.signalCode !== null) return;
  vite.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => vite.once('exit', () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))
  ]);
  if (!exited) vite.kill('SIGKILL');
}

// --- Claude hook bodies (mirror tests/system/server.system.test.ts) -------------

function claudeBody(sessionId: string, event: Record<string, unknown>, cwd: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd,
    transcript_path: `/tmp/transcript-${sessionId}.jsonl`,
    ...event
  };
}

function userPrompt(sessionId: string, prompt: string, cwd: string): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'UserPromptSubmit', prompt }, cwd);
}

function permissionRequest(
  sessionId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string
): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'PermissionRequest', tool_name: toolName, tool_input: toolInput }, cwd);
}

function stop(sessionId: string, cwd: string): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'Stop' }, cwd);
}

const newCwd = (): string => `/tmp/e2e-${randomUUID()}`;

// --- in-page lookup helpers ------------------------------------------------------

// Returns an expression evaluating to the `.argo-card` whose `.argo-card-location`
// text equals `cwd`, or null.
function cardExpr(cwd: string, get: string): string {
  return `(() => {
    const card = [...document.querySelectorAll('.argo-card')].find((c) =>
      (c.querySelector('.argo-card-location')?.textContent || '').trim() === ${JSON.stringify(cwd)});
    return card ? ${get} : null;
  })()`;
}

// A CSS selector scoped to a single card's question actions via the location
// element's title attribute: the questions section is a later sibling of the
// location element, so `~` reaches it without needing :has().
function scoped(cwd: string, selector: string): string {
  return `.argo-card-location[title=${JSON.stringify(cwd)}] ~ .argo-questions ${selector}`;
}

// Returns the first stylesheet selector text containing `needle`, or '' when none does.
function selectorContainsExpr(needle: string): string {
  return `(() => {
    const needle = ${JSON.stringify(needle)};
    const walk = (rules) => {
      for (const rule of rules) {
        try {
          if (rule.selectorText && rule.selectorText.includes(needle)) return rule.selectorText;
          if (rule.cssRules) { const hit = walk(rule.cssRules); if (hit) return hit; }
        } catch {}
      }
      return '';
    };
    for (const sheet of document.styleSheets) {
      try { const hit = walk(sheet.cssRules); if (hit) return hit; } catch {}
    }
    return '';
  })()`;
}

// --- tests ----------------------------------------------------------------------

test('card UI: live badge, heading, and a running card for a prompt', { timeout: 60000 }, async () => {
  await browser.navigate(`${webBase}/`);

  await browser.waitFor(`document.querySelector('.argo') && document.querySelector('.argo h1')?.textContent === 'Agent sessions'`);
  assert.equal(await browser.evaluate<string>(`document.querySelector('.argo h1')?.textContent ?? ''`), 'Agent sessions');

  // The live badge is present while the server runs.
  await browser.waitFor(`document.querySelector('.argo-live')`);

  const sessionId = randomUUID();
  const cwd = newCwd();
  const res = await postHook(server.baseUrl, userPrompt(sessionId, 'e2e task', cwd));
  assert.equal(res.status, 200);

  // The card appears over the WebSocket, without a reload.
  await browser.waitFor(cardExpr(cwd, 'true'));

  assert.equal(await browser.evaluate<string>(cardExpr(cwd, `card.querySelector('.argo-pill')?.textContent ?? ''`)), 'Running');
  assert.equal(await browser.evaluate<boolean>(cardExpr(cwd, `card.classList.contains('argo-tone-running')`)), true);
  assert.ok((await browser.evaluate<string>(cardExpr(cwd, `card.innerText`))).includes('e2e task'));

  // A hook-only card has no metrics: both rows show `-`.
  for (const label of ['TTFT', 'Out tok/s']) {
    const row = (get: string) => cardExpr(cwd, `(() => {
      const dt = [...card.querySelectorAll('dt')].find((el) => el.textContent === ${JSON.stringify(label)});
      return dt ? ${get} : null;
    })()`);
    assert.equal(await browser.evaluate<string>(row('dt.textContent')), label);
    assert.equal(await browser.evaluate<string>(row(`dt.nextElementSibling?.textContent ?? ''`)), '-');
  }
});

test('approve from the card resolves a held PermissionRequest with allow', { timeout: 60000 }, async () => {
  const sessionId = randomUUID();
  const cwd = newCwd();
  const ac = new AbortController();
  const held = fetch(`${server.baseUrl}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(permissionRequest(sessionId, 'Bash', { command: 'echo e2e' }, cwd)),
    signal: ac.signal
  });

  try {
    await browser.waitFor(cardExpr(cwd, `card.classList.contains('argo-tone-attention')`));

    assert.equal(await browser.evaluate<string>(cardExpr(cwd, `card.querySelector('.argo-questions h3')?.textContent ?? ''`)), 'Questions (1)');
    assert.equal(await browser.evaluate<string>(cardExpr(cwd, `card.querySelector('.argo-question-tool')?.textContent ?? ''`)), 'Bash');
    assert.ok((await browser.evaluate<string>(cardExpr(cwd, `card.querySelector('.argo-question-summary')?.textContent ?? ''`))).includes('echo e2e'));

    await browser.click(scoped(cwd, '.argo-approve'));

    // The click resolves the approval, which removes the question from the card.
    await browser.waitFor(cardExpr(cwd, `!card.querySelector('.argo-questions')`));

    const res = await held;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { hookSpecificOutput: { decision: { behavior: string } } };
    assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');
  } finally {
    ac.abort();
  }
});

test('reject from the card resolves a held PermissionRequest with deny', { timeout: 60000 }, async () => {
  const sessionId = randomUUID();
  const cwd = newCwd();
  const ac = new AbortController();
  const held = fetch(`${server.baseUrl}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(permissionRequest(sessionId, 'Bash', { command: 'rm -rf /tmp/x' }, cwd)),
    signal: ac.signal
  });

  try {
    await browser.waitFor(cardExpr(cwd, `card.classList.contains('argo-tone-attention')`));

    await browser.click(scoped(cwd, '.argo-reject'));

    await browser.waitFor(cardExpr(cwd, `!card.querySelector('.argo-questions')`));

    const res = await held;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { hookSpecificOutput: { decision: { behavior: string } } };
    assert.equal(body.hookSpecificOutput.decision.behavior, 'deny');
  } finally {
    ac.abort();
  }
});

test('AskUserQuestion shows a read-only question without an approve button', { timeout: 60000 }, async () => {
  const sessionId = randomUUID();
  const cwd = newCwd();
  const res = await postHook(server.baseUrl, permissionRequest(sessionId, 'AskUserQuestion', {
    questions: [{ header: 'Pick one', options: ['a', 'b'] }]
  }, cwd));
  assert.equal(res.status, 200);

  await browser.waitFor(cardExpr(cwd, `card.querySelector('.argo-question-input')`));

  assert.equal(await browser.evaluate<boolean>(cardExpr(cwd, `card.querySelector('.argo-approve') !== null`)), false);
});

test('a finished card stays dimmed, sorts last, and survives reload', { timeout: 60000 }, async () => {
  const sessionId = randomUUID();
  const cwd = newCwd();
  await postHook(server.baseUrl, userPrompt(sessionId, 'finish me', cwd));
  await browser.waitFor(cardExpr(cwd, 'true'));

  await postHook(server.baseUrl, stop(sessionId, cwd));

  await browser.waitFor(cardExpr(cwd, `card.querySelector('.argo-pill')?.textContent === 'Finished'`));

  assert.equal(await browser.evaluate<boolean>(cardExpr(cwd, `card.classList.contains('argo-tone-idle')`)), true);
  assert.ok((await browser.evaluate<number>(cardExpr(cwd, `parseFloat(getComputedStyle(card).opacity)`))) < 1);

  // The idle (finished) card sorts after every non-idle card of this run: nothing
  // after it may be non-idle.
  const sortedLast = await browser.evaluate<boolean>(`(() => {
    const cwd = ${JSON.stringify(cwd)};
    const cards = [...document.querySelectorAll('.argo-card')];
    const mine = cards.findIndex((c) =>
      (c.querySelector('.argo-card-location')?.textContent || '').trim() === cwd);
    if (mine < 0) return false;
    return cards.slice(mine + 1).every((c) => c.classList.contains('argo-tone-idle'));
  })()`);
  assert.equal(sortedLast, true);

  // A full reload keeps it: the initial fetch uses ?recent=1. Defer the reload so
  // the evaluate round-trip completes before the navigation tears the context down.
  await browser.evaluate('(setTimeout(() => location.reload(), 0), true)').catch(() => {});
  await browser.waitFor(cardExpr(cwd, `card.querySelector('.argo-pill')?.textContent === 'Finished'`));
});

test('hostile prompt text is rendered as text, not markup', { timeout: 60000 }, async () => {
  const sessionId = randomUUID();
  const cwd = newCwd();
  const prompt = '<img src=x onerror="window.__xss=1">';
  const res = await postHook(server.baseUrl, userPrompt(sessionId, prompt, cwd));
  assert.equal(res.status, 200);

  await browser.waitFor(cardExpr(cwd, 'true'));

  assert.ok((await browser.evaluate<string>(cardExpr(cwd, `card.innerText`))).includes(prompt));
  assert.equal(
    await browser.evaluate<number>(cardExpr(cwd, `[...card.querySelectorAll('img')].filter((img) => !img.classList.contains('argo-card-icon')).length`)),
    0
  );
  assert.equal(await browser.evaluate<string>(`typeof window.__xss`), 'undefined');
});

test('toggle to classic and back keeps the stylesheets isolated', { timeout: 60000 }, async () => {
  await browser.navigate(`${webBase}/`);

  await browser.waitFor(`document.querySelector('.argo')`);
  // Classic CSS (styles.css, which contains .topbarActions) is not loaded here.
  assert.equal(await browser.evaluate<string>(selectorContainsExpr('topbarActions')), '');

  await browser.click('.argo-switch');

  await browser.waitFor(`window.location.search === '?ui=classic' && !document.querySelector('.argo') && document.querySelector('a.uiSwitch')`);
  // And the card CSS (.argo-*) is gone in the classic UI.
  assert.equal(await browser.evaluate<string>(selectorContainsExpr('.argo-')), '');

  await browser.click('a.uiSwitch');

  await browser.waitFor(`document.querySelector('.argo')`);
});

test('the live badge flips to Offline when the server stops', { timeout: 60000 }, async () => {
  await server.stop();

  await browser.waitFor(`document.querySelector('.argo-offline')?.textContent?.trim() === 'Offline'`, 10000);
  assert.equal(await browser.evaluate<boolean>(`document.querySelector('.argo-offline') !== null`), true);
});
