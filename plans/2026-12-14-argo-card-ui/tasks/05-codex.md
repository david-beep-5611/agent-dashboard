# Task 5: Codex compatibility in the card UI

Repository: an npm workspace in TypeScript. The web app is `apps/web` (React 19 + Vite). Steps 1 to 4 added `apps/web/src/agentModel.ts` (with the Codex helpers moved from `App.tsx`), `apps/web/src/argo/cardModel.ts` and the card UI, tested with Claude Code and OpenCode only. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 5.

## What to do

1. `apps/web/src/argo/cardModel.ts`: `providerIconPath('codex')` returns `/provider-icon/openai.svg`. Change nothing else unless a test below fails because of the model.
2. `apps/web/src/agentModel.test.ts`: add tests with `codex` fixtures:
   - `normalizeAgents` drops a stale Codex session (provider `codex`, non-numeric `providerInstanceId`, status `running`, no `activeSince`, `currentTool`, `waitingFor`).
   - `normalizeAgents` drops a Codex PID fallback agent (numeric `providerInstanceId`) whose PID is listed in another Codex agent's `metadata.pids`, and keeps it when that other agent is `idle` or has `metadata.discoveryMissing`.
   - `isCurrentApproval` is always true for a Codex approval; `isActionableApproval` is false for it.
3. `apps/web/src/argo/cardModel.test.ts`: add tests that a pending Codex approval is a non-actionable question on its Codex card, and that `providerIconPath('codex')` is the OpenAI icon.

## Rules

- Only these three files. Do not add dependencies.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run the tests or typecheck. Do not try to install anything. In `result.json`, list `npm test` and `npm run typecheck` with result `not-run`, and never claim they pass.
