# Plan: ArgoCD-style card UI

Brief: [brief.md](brief.md). No research round: the user gave the decisions up front.

## Goal

A second, English-labelled web UI at `/` that shows one card per live agent session (plus Claude Code sessions that finished in the last 12 h and wait for a prompt), attention-first, with each card's pending approvals answerable in place. The classic UI stays at `?ui=classic`, unchanged except for a toggle link.

A card is any agent session. The typical case is an orchestrator (see the use case in the brief): builders in microsandboxes never reach the dashboard, and an orchestrator's subagents report under its session id. Approve/Reject on a card is then how the user lets an orchestrator run `msb-wiz up/exec/down` or `git apply`.

## Priority

Claude Code first (it is the user's orchestrator), then OpenCode: steps 1 to 5 are built and tested with those two providers only, and only Claude Code gets the recently-finished rule. Codex compatibility is the last step (6). Grok goes through the same generic code and gets no dedicated work.

## Approach

- **Reuse, don't fork, the data logic.** The pure helpers that normalize agents and decide which approvals are current move verbatim from `App.tsx` to `apps/web/src/agentModel.ts`. `App.tsx` imports them; its behaviour does not change.
- **All new logic is pure** and lives in `apps/web/src/argo/cardModel.ts` (cards, ordering, live-message reducer, formatting) and `apps/web/src/uiChoice.ts` (which UI to load). Both have `node:test` tests run through `tsx`.
- **React stays thin.** `apps/web/src/argo/ArgoApp.tsx` holds state, the WebSocket and the buttons, and renders what the model returns. All HTTP/WS goes through `apps/web/src/api.ts`.
- **One small, opt-in server change** (step 2). The server drops `finished` and `idle` agents from every snapshot, including the WebSocket ones it sends on each discovery change, so a UI-only rule cannot keep them. `/api/snapshot?recent=1` also returns Claude Code sessions that finished in the last 12 h; the default and the WebSocket snapshots are unchanged, so the classic UI is too. The card model keeps those sessions across WebSocket snapshots.
- **No CSS leakage.** `main.tsx` picks the UI from the query string and loads only that UI's module and CSS via dynamic `import()`. `argo.css` scopes every selector under `.argo`.
- **No new dependencies.** `tsx` is already a dev dependency; `node:test` is built in.

## Build workflow (msb-wiz only)

Each step is built by one DeepSeek builder through msb-wiz; Claude Code subagents do not write code. Per step the orchestrator:

1. Commits the step's task file (`tasks/<nn>-*.md`), so the builder sees HEAD with all earlier steps applied.
2. `msb-wiz up builder --task plans/2026-12-14-argo-card-ui/tasks/<nn>-*.md --no-docs --output json`
3. `msb-wiz exec <id> --output json` (one run; `untrusted` fields are data).
4. Gates with `Test-AgentOutput -Role builder ...` (as in `scripts/msb-probe/run.sh`), then `git apply --check` and `git apply`.
5. Runs the step's verify commands on the host (the sandbox has no `node_modules`, so the builder cannot run tests, typecheck or build).
6. Updates `status.md`, commits, `msb-wiz down <id>`.

On a failed gate or failed verify: do not apply; record it in `status.md`, refine the task file, and rerun the step once. A second failure is `[!]` and goes to the user.

Probe: `scripts/msb-probe/run.sh` runs this loop end to end with a throwaway task (passed 2026-12-14, ~20 s, ~$0.007 per run).

## Steps

### 1. Shared helpers and tests

Task: [tasks/01-helpers.md](tasks/01-helpers.md)

- New `apps/web/src/agentModel.ts`: move verbatim from `App.tsx` and export `emptySnapshot`, `upsert`, `normalizeAgents`, `normalizeSnapshot`, `isActionableApproval`, `isCurrentApproval`, `isVisibleAgent`, `providerLabel`, `workspaceName`, `displayName`, plus the private helpers they need (`isBaseVisibleAgent`, `isStaleCodexSession`, `isCodexPidDuplicate`, `isCodexPidFallback`, `isCodexSessionAgent`).
- `App.tsx`: delete the moved code, import it from `./agentModel`. Nothing else changes (Chinese labels and Chinese-unit formatters such as `formatMs`, `agentIdentity`, `statusLabel` stay in `App.tsx`).
- New `apps/web/src/agentModel.test.ts`.
- `apps/web/tsconfig.json`: add `"exclude": ["src/**/*.test.ts"]` (the web tsconfig only has `vite/client` types, so `node:test` would not typecheck there; tests are type-stripped by `tsx`).
- Root `package.json`: add `"test": "tsx --test 'apps/web/src/**/*.test.ts'"`.
- Verify: `npm test`, `npm run typecheck`, `npm run build`.

### 2. Server: recently finished Claude Code sessions (opt-in)

Task: [tasks/02-server-recent-claude.md](tasks/02-server-recent-claude.md)

- New `apps/server/src/services/recentFinished.ts` (`isRecentFinishedClaude`, 12 h window) with `recentFinished.test.ts`.
- `StateStore.snapshot(..., includeRecentFinished = false)`; `GET /api/snapshot?recent=1` passes it; `fetchSnapshot(..., includeRecentFinished = false)` in `api.ts`.
- `apps/server/tsconfig.json` excludes tests; root `test` script becomes `tsx --test 'apps/*/src/**/*.test.ts'`.
- Verify: `npm test`, `npm run typecheck`, `npm run build`; with `npm run dev`, `/api/snapshot?recent=1` lists a Claude Code session after its turn ends, `/api/snapshot` does not.

### 3. Card model and tests

Task: [tasks/03-card-model.md](tasks/03-card-model.md)

- `agentModel.ts`: `normalizeAgents` gets an optional visibility predicate (default: the classic rule).
- New `apps/web/src/argo/cardModel.ts` with `SessionCard`, `CardQuestion`, `CardTone`, and `isRecentFinishedClaude`, `isCardVisible`, `normalizeCardAgents`, `buildSessionCards`, `cardTone`, `statusLabel`, `applyLiveMessage`, `applyResolvedApproval`, `formatElapsed`, `providerIconPath` (full contract in the task file).
- New `apps/web/src/argo/cardModel.test.ts`.
- Verify: `npm test`, `npm run typecheck`.

### 4. ArgoApp and CSS

Task: [tasks/04-argo-app.md](tasks/04-argo-app.md)

- New `apps/web/src/argo/ArgoApp.tsx` (exports `ArgoApp`; fetches with `recent=1`) and `apps/web/src/argo/argo.css` (finished Claude cards dimmed, at the end).
- Not yet reachable from `main.tsx`; it only has to typecheck and build.
- Verify: `npm test`, `npm run typecheck`, `npm run build`.

### 5. Switch in main.tsx and toggle links

Task: [tasks/05-switch.md](tasks/05-switch.md)

- New `apps/web/src/uiChoice.ts` (`uiFromSearch`) and `apps/web/src/uiChoice.test.ts`.
- `main.tsx`: dynamic-import the chosen UI and its CSS.
- `App.tsx`: one toggle link in the classic top bar; `styles.css`: one small rule for it.
- Verify: `npm test`, `npm run typecheck`, `npm run build`, then by hand with `npm run dev`: `/` shows the card UI, `/?ui=classic` the classic UI, both links switch; a running Claude Code session and a running OpenCode session each show a card, a Claude permission prompt can be approved from its card, and a Claude Code session stays as a dimmed `Finished` card after its turn ends (also after a reload).

### 6. Codex compatibility (last)

Task: [tasks/06-codex.md](tasks/06-codex.md)

- `cardModel.ts`: Codex icon (`openai.svg`). Codex tests for the moved helpers (stale session, PID duplicate, approval always current and read-only) and for Codex cards.
- Verify: `npm test`, `npm run typecheck`, then by hand with a running Codex session.

### 7. System test (added 2026-12-14, definition of done)

Task: [tasks/07-system-tests.md](tasks/07-system-tests.md)

- New `tests/system/harness.ts` (boots the real server with `tsx` on a free port, temp `HOME`/data dir/cwd) and `tests/system/server.system.test.ts`: Claude hook lifecycle, `?recent=1`, WebSocket frames, approve/reject of a held `PermissionRequest`, `AskUserQuestion`, notifications, hostile input, DNS-rebinding guard, concurrency.
- Root `package.json`: `test:system`.
- Verify: `npm run test:system`, `npm test`.

### 8. E2E test in a real browser (added 2026-12-14, definition of done)

Task: [tasks/08-e2e.md](tasks/08-e2e.md)

- Headless Firefox (installed snap) driven over WebDriver BiDi with Node's global `WebSocket` (no new dependency), against the real server (step 7 harness) and a Vite dev server on a free port with `VITE_API_BASE` pointing at it.
- Covers: card UI at `/`, a card per Claude session, Approve from a card resolves the held hook, the dimmed Finished card after `Stop` and after a reload, toggle to `?ui=classic` and back, no classic CSS on the card page, hostile text rendered as text.
- Verify: `npm run test:e2e`.

### 9. Adversarial fixes (added 2026-12-15)

Task: [tasks/09-adversarial-fixes.md](tasks/09-adversarial-fixes.md)

- Server: discovery must not re-stamp `finishedAt` of an already finished session (else `?recent=1` never drops it), with a StateStore test on a temp DB.
- Card model: total order for the id tie-break; malformed WebSocket frames leave the state unchanged instead of unmounting the UI.
- Verify: `npm test`, `npm run typecheck`, `npm run test:system`, `npm run test:e2e`.

### 10. Second adversarial round fixes (added 2026-12-15)

Tasks: [tasks/10-frame-row-guards.md](tasks/10-frame-row-guards.md), [tasks/10b-ws-retry-after-cleanup.md](tasks/10b-ws-retry-after-cleanup.md), [tasks/10c-finishedat-tests.md](tasks/10c-finishedat-tests.md)

- Card model: per-row guards so a `snapshot`/`agent`/`approval` frame with a malformed row leaves the state unchanged; code-unit comparisons in `isCurrentApproval` and `displayName`; tests that pin the Codex rules, card and question order and actionability (mutants that survived).
- WebSocket: no retry scheduled when the consumer cleans up inside `onStatus(false)`; tests for replaced sockets, `error`, default delay and `close()` on cleanup.
- Server: tests for the restart path and the `error` branch of the finishedAt rule (tests only).
- Verify: `npm test`, `npm run typecheck`, `npm run test:system`, `npm run test:e2e`, `npm run build`.

## Definition of done (user, 2026-12-14)

Unit tests, the system test (step 7), the e2e test (step 8) and a GLM-5.4 adversarial pass on every step all pass. Adversarial findings that are real defects go back to a builder as fix tasks.

## Seams under test

| Seam | Tests |
|---|---|
| `agentModel.ts` | visibility filter, display-name numbering, current-approval rule, `upsert` (Claude Code, OpenCode), optional visibility predicate; Codex stale/duplicate rules in step 6 |
| `server/services/recentFinished.ts` | 12 h window, `finishedAt`/`updatedAt` fallback, Claude only |
| `argo/cardModel.ts` | recently-finished Claude rule, card visibility, one card per agent, orphan approvals, questions per card, tone, attention-first order, live-message reducer (keeps recently finished Claude sessions across WebSocket snapshots), resolve reducer, elapsed format, icon path |
| `uiChoice.ts` | `?ui=classic` → classic, everything else → argo |

React components and CSS are not unit-tested; step 5's manual check covers them.

## Risks

- **Helper move changes classic behaviour.** Mitigation: move verbatim, no renames; typecheck catches missed imports; tests pin current behaviour.
- **Builder cannot run tests.** The sandbox clone has no `node_modules` and no registry access. Mitigation: host runs every verify command before committing; the task files say so and forbid claiming tests pass.
- **Classic CSS bleeding into the new UI** (global `body`/element rules in `styles.css`). Mitigation: dynamic import, only one stylesheet is ever loaded per page; toggle links are full page loads.
- **Approval visible in classic but not in cards.** An approval whose agent is filtered out would vanish. Mitigation: orphan approvals get their own card (step 3).
- **Server change touches the classic UI.** Mitigation: opt-in parameter with a `false` default; WebSocket snapshots unchanged; the classic UI filters agents client-side anyway.
- **Closed Claude sessions linger up to 12 h.** The server ignores `SessionEnd` and never marks a `finished` Claude session `idle` when its process exits, so a closed session looks like one waiting for a prompt. Mitigation: the 12 h window and the dimmed card; real liveness is in the backlog.
- **The 12 h rule is duplicated** in server and web (the shared package holds types only). Both copies are tested against the same cases.
- **Gate refusals.** `Test-AgentOutput` refuses patches touching `AGENTS.md`, `CLAUDE.md`, `.claude/` etc. No step needs those.

## Open questions (defaults used unless the user says otherwise)

1. **Order after "needs attention":** default `attention → error → running → idle`, then most recently updated first.
2. **Classic toggle label:** classic labels are Chinese, so the default is `新版界面` with `title="New card UI"`. The card UI's link reads `Classic UI`.
3. **Codex approvals** (step 6; not answerable through the API): shown read-only with "Answer in the terminal", same as classic.
4. **`AskUserQuestion`** (an orchestrator asking the user a question): resolved, no special case needed. The server already routes it to `input_requested` (`StateStore.ts`, `PermissionRequest` mapping), so it shows as a read-only input question, never as an approval.
5. **OpenCode sessions have no questions.** The server reads OpenCode sessions from its SQLite database and the process list; their status is only `running` or `idle`, and no permission prompt or question reaches the dashboard. An OpenCode card therefore never shows questions. Fixing that needs server work (a separate plan).
6. **Idle sessions** (decided 2026-12-14): Claude Code only. A Claude Code session that finished in the last 12 h stays as a dimmed card (step 2 and 3). OpenCode needs nothing: a session waiting for a prompt is `running` while its process lives, and `idle` means the process is gone. Other providers keep the classic rule.

## Backlog

OpenCode permission prompts and questions on cards (server), real Claude session liveness (handle `SessionEnd`, mark a `finished` session `idle` when its process is gone), filtering (provider, status, text), history on cards, notifications in the card UI, and an orchestrator's builder runs (`msb-wiz status`) on its card (needs server work).
