# Plan: ArgoCD-style card UI

Brief: [brief.md](brief.md). No research round: the user gave the decisions up front.

## Goal

A second, English-labelled web UI at `/` that shows one card per live agent session, attention-first, with each card's pending approvals answerable in place. The classic UI stays at `?ui=classic`, unchanged except for a toggle link.

A card is any agent session. The typical case is an orchestrator (see the use case in the brief): builders in microsandboxes never reach the dashboard, and an orchestrator's subagents report under its session id. Approve/Reject on a card is then how the user lets an orchestrator run `msb-wiz up/exec/down` or `git apply`.

## Priority

Claude Code and OpenCode sessions first: steps 1 to 4 are built and tested with those two providers only. Codex compatibility is the last step (5). Grok goes through the same generic code and gets no dedicated work.

## Approach

- **Reuse, don't fork, the data logic.** The pure helpers that normalize agents and decide which approvals are current move verbatim from `App.tsx` to `apps/web/src/agentModel.ts`. `App.tsx` imports them; its behaviour does not change.
- **All new logic is pure** and lives in `apps/web/src/argo/cardModel.ts` (cards, ordering, live-message reducer, formatting) and `apps/web/src/uiChoice.ts` (which UI to load). Both have `node:test` tests run through `tsx`.
- **React stays thin.** `apps/web/src/argo/ArgoApp.tsx` holds state, the WebSocket and the buttons, and renders what the model returns. All HTTP/WS goes through `apps/web/src/api.ts` (unchanged).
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

### 2. Card model and tests

Task: [tasks/02-card-model.md](tasks/02-card-model.md)

- New `apps/web/src/argo/cardModel.ts` with `SessionCard`, `CardQuestion`, `CardTone`, and `buildSessionCards`, `cardTone`, `statusLabel`, `applyLiveMessage`, `applyResolvedApproval`, `formatElapsed`, `providerIconPath` (full contract in the task file).
- New `apps/web/src/argo/cardModel.test.ts`.
- Verify: `npm test`, `npm run typecheck`.

### 3. ArgoApp and CSS

Task: [tasks/03-argo-app.md](tasks/03-argo-app.md)

- New `apps/web/src/argo/ArgoApp.tsx` (exports `ArgoApp`) and `apps/web/src/argo/argo.css`.
- Not yet reachable from `main.tsx`; it only has to typecheck and build.
- Verify: `npm test`, `npm run typecheck`, `npm run build`.

### 4. Switch in main.tsx and toggle links

Task: [tasks/04-switch.md](tasks/04-switch.md)

- New `apps/web/src/uiChoice.ts` (`uiFromSearch`) and `apps/web/src/uiChoice.test.ts`.
- `main.tsx`: dynamic-import the chosen UI and its CSS.
- `App.tsx`: one toggle link in the classic top bar; `styles.css`: one small rule for it.
- Verify: `npm test`, `npm run typecheck`, `npm run build`, then by hand with `npm run dev`: `/` shows the card UI, `/?ui=classic` the classic UI, both links switch; a running Claude Code session and a running OpenCode session each show a card, and a Claude permission prompt can be approved from its card.

### 5. Codex compatibility (last)

Task: [tasks/05-codex.md](tasks/05-codex.md)

- `cardModel.ts`: Codex icon (`openai.svg`). Codex tests for the moved helpers (stale session, PID duplicate, approval always current and read-only) and for Codex cards.
- Verify: `npm test`, `npm run typecheck`, then by hand with a running Codex session.

## Seams under test

| Seam | Tests |
|---|---|
| `agentModel.ts` | visibility filter, display-name numbering, current-approval rule, `upsert` (Claude Code, OpenCode); Codex stale/duplicate rules in step 5 |
| `argo/cardModel.ts` | one card per agent, orphan approvals, questions per card, tone, attention-first order, live-message reducer, resolve reducer, elapsed format, icon path |
| `uiChoice.ts` | `?ui=classic` → classic, everything else → argo |

React components and CSS are not unit-tested; step 4's manual check covers them.

## Risks

- **Helper move changes classic behaviour.** Mitigation: move verbatim, no renames; typecheck catches missed imports; tests pin current behaviour.
- **Builder cannot run tests.** The sandbox clone has no `node_modules` and no registry access. Mitigation: host runs every verify command before committing; the task files say so and forbid claiming tests pass.
- **Classic CSS bleeding into the new UI** (global `body`/element rules in `styles.css`). Mitigation: dynamic import, only one stylesheet is ever loaded per page; toggle links are full page loads.
- **Approval visible in classic but not in cards.** An approval whose agent is filtered out would vanish. Mitigation: orphan approvals get their own card (step 2).
- **Gate refusals.** `Test-AgentOutput` refuses patches touching `AGENTS.md`, `CLAUDE.md`, `.claude/` etc. No step needs those.

## Open questions (defaults used unless the user says otherwise)

1. **Order after "needs attention":** default `attention → error → running → idle`, then most recently updated first.
2. **Classic toggle label:** classic labels are Chinese, so the default is `新版界面` with `title="New card UI"`. The card UI's link reads `Classic UI`.
3. **Codex approvals** (step 5; not answerable through the API): shown read-only with "Answer in the terminal", same as classic.
4. **`AskUserQuestion` permission requests** (an orchestrator asking the user a question): shown read-only with "Answer in the terminal", because Approve would only allow the tool, not answer the question. The server does not special-case this tool; unverified how Claude Code behaves if it is approved through the hook.
5. **OpenCode sessions have no questions.** The server reads OpenCode sessions from its SQLite database and the process list; their status is only `running` or `idle`, and no permission prompt or question reaches the dashboard. An OpenCode card therefore never shows questions. Fixing that needs server work (a separate plan).
6. **Idle sessions are hidden** (`normalizeAgents` keeps only running, waiting and error, as the classic UI does). A session waiting for its next prompt (Claude Code after `Stop`, OpenCode `idle`) disappears from the board. Default: keep the classic rule; showing idle sessions would be a card-model change.

## Backlog

OpenCode permission prompts and questions on cards (server), filtering (provider, status, text), history on cards, notifications in the card UI, and an orchestrator's builder runs (`msb-wiz status`) on its card (needs server work).
