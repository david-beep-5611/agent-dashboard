# Task 8b: e2e waitFor coerces to boolean; Task tooltip nit in ArgoApp

Repository: an npm workspace in TypeScript. Step 8 added `tests/e2e/bidi.ts` (a WebDriver BiDi client for headless Firefox) and `tests/e2e/ui.e2e.test.ts`. Read both. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 8.

## What failed on the host (5 of 8 pass)

The page is correct (a DOM dump shows `<span class="argo-badge argo-live">Live</span>`, the summary and the switch link), but three tests time out in `browser.waitFor(...)`:

- `waitFor("document.querySelector('.argo-live')")` → `last value: null`: `script.evaluate` returns a BiDi remote value of type `node` for a DOM element, which the client's deserializer turns into `null`, so the condition is never truthy.
- `waitFor(cardExpr(cwd, "card.querySelector('.argo-question-input')"))` and `waitFor("... document.querySelector('a.uiSwitch')")` → `script.evaluate threw: TypeError: cyclic object value` (a DOM element reaches `JSON.stringify`).

## What to do

1. `tests/e2e/bidi.ts`: make `waitFor` a pure condition wait: evaluate `Boolean(<expression>)` — wrap the expression as `(() => Boolean((<expression>)))()` or equivalent so any value (element, null, string) becomes a boolean inside the page — and resolve with `true` (change its return type to `Promise<true>` and fix call sites that use the result, if any). Keep the timeout message with the last error and the body excerpt, and add `document.querySelector('.argo')?.outerHTML.slice(0, 800)` to the excerpt to make failures diagnosable.
2. In `evaluate`, deserialize a BiDi remote value of type `node` as the string `'[node]'` instead of `null`, so no future check mistakes an element for absence; keep the other types as they are.
3. `apps/web/src/argo/ArgoApp.tsx` (review nit from step 4): in the Task cell, the `title` uses `card.task ?? 'No task'` while the text uses `card.task || 'No task'`; use `||` for both so an empty task shows `No task` in both places. Change nothing else in that file.

## Rules

- Only `tests/e2e/bidi.ts`, `tests/e2e/ui.e2e.test.ts` (only if a call site needs it) and `apps/web/src/argo/ArgoApp.tsx` (that one line). No new dependencies.
- `node_modules` is not in this checkout and there is no browser or npm registry access, so you cannot run anything. In `result.json`, list `npm run test:e2e`, `npm test` and `npm run typecheck` with result `not-run`; never claim they pass.
