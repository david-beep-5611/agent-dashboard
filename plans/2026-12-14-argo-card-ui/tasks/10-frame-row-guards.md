# Task 10: per-row guards for live frames, total order in agentModel, and missing model tests

Repository: an npm workspace in TypeScript. Web app `apps/web` (React 19 + Vite); shared types in `packages/shared/src/types.ts` (`AgentInstance`, `AgentStatus`, `ApprovalRequest`). Read first: `apps/web/src/argo/cardModel.ts` (`applyLiveMessage`, `isNonEmptyObject`, `buildSessionCards`), `apps/web/src/agentModel.ts` (`isCurrentApproval`, `displayName`, `workspaceName`, `normalizeAgents`, the Codex stale/PID-fallback rules), and their tests `apps/web/src/argo/cardModel.test.ts` and `apps/web/src/agentModel.test.ts`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 10.

## Why (verified on the host by the orchestrator)

GLM adversaries (steps 6 and 9) showed that step 9's "a malformed frame leaves the snapshot unchanged" still has holes, and that some comparisons still use `localeCompare` (not a total order). A mutation check also showed rules that no test pins.

1. `applyLiveMessage` throws (and so unmounts the card UI, because it runs inside a React state updater) on:
   - an `agent` frame whose `providerInstanceId` is a number (`TypeError: agent.providerInstanceId.slice is not a function` from `workspaceName`), or whose `cwd` is a number/object (`agent.cwd.replace is not a function`);
   - a `snapshot` frame with `agents: [null]`, `agents: [valid, null]`, or `agents: [{ id: 'x', status: 'running' }]` (missing fields);
   - a `snapshot` frame with `approvals: [null]`: accepted, and the poisoned state then crashes `buildSessionCards`.
2. `isCurrentApproval` (`agentModel.ts`) picks the newest approval with `b.createdAt.localeCompare(a.createdAt)`; `displayName` sorts same-name rows with `a.providerInstanceId.localeCompare(...)`. Collation-equal strings (for example `ab` and `a\u0001b`) make the result depend on input order.

## What to do

### A. Row guards in `cardModel.ts`

Add two private predicates:

- `isAgentRow(value)`: a non-null, non-array object where `id`, `provider`, `providerInstanceId`, `name`, `status` and `updatedAt` are strings; `cwd`, `task`, `currentTool`, `waitingFor`, `lastResult`, `activeSince`, `startedAt`, `finishedAt` are each `undefined`, `null` or a string; `pid` is `undefined`, `null` or a number; `metadata` is `undefined`, `null` or a non-array object. (`null` is allowed for optional fields because the server's database stores missing values as NULL.)
- `isApprovalRow(value)`: a non-null, non-array object where `id`, `agentId`, `provider`, `status` and `createdAt` are strings, and `toolName` and `summary` are `undefined`, `null` or strings.

Use them in `applyLiveMessage`; in every case below return the **same** `snapshot` object unchanged (no partial apply):

- `snapshot` frame: any element of `agents` fails `isAgentRow`, or any element of `approvals` fails `isApprovalRow`.
- `agent` frame: the payload fails `isAgentRow`.
- `approval` frame with `status === 'pending'`: the payload fails `isApprovalRow`. A non-pending approval frame still only needs a string `id` (it only removes).

Keep everything else as it is. Tests in `cardModel.test.ts` (result `===` input for each): the five shapes in "Why" item 1, plus `agents: [{ ...valid, metadata: [] }]`, plus an `approval` pending frame `{ id: 'a1' }` (missing fields). Also check that a valid `snapshot` frame whose agents have `cwd: null`, `task: null` and `pid: null` **is** applied and that `buildSessionCards` on the result does not throw.

### B. Total order in `agentModel.ts`

In `isCurrentApproval` and `displayName`, replace `localeCompare` with a plain code-unit comparison (`x < y ? -1 : x > y ? 1 : 0`), keeping the same direction (newest `createdAt` first; `providerInstanceId` ascending). Tests in `agentModel.test.ts`: two pending Claude approvals for one `waiting_approval` agent with `createdAt` `ab` and `a\u0001b` give the same current approval for both input orders; two Claude rows with the same workspace and `providerInstanceId` `ab` / `a\u0001b` get the same names for both input orders.

### C. Tests that pin existing behaviour (no code change)

Read the code first and write each test so it **passes against the current code**. If a case below disagrees with the code, do not change the code: leave the test out and say so in `result.json`.

`agentModel.test.ts` (`normalizeAgents`, Codex rules):
- a Codex **session** (non-numeric `providerInstanceId`) in `waiting_approval`, `waiting_input` and `error` with no `activeSince`/`currentTool`/`waitingFor` is kept (only `running` without markers is stale);
- a running Codex session whose only marker is `waitingFor` is kept; the same with only `currentTool`;
- a Codex PID fallback (`providerInstanceId: '4242'`) is hidden when a live Codex session lists `metadata.pids: ['4242']` (string) and when it lists `metadata.pids: [111, 4242]` (several pids, one matches);
- an agent of another provider with a numeric `providerInstanceId` is not treated as a Codex fallback (it is kept when a Codex session lists that pid);
- a non-Codex agent that lists the pid in `metadata.pids` does not hide the Codex fallback.

`cardModel.test.ts` (`buildSessionCards`):
- within one tone, the card with the newer `updatedAt` comes first;
- two pending approvals on one card are ordered as the code orders them (check: by `createdAt`, oldest first);
- a Claude approval question is `actionable: true`; an OpenCode approval question is `actionable: false`;
- a Codex approval whose agent is not in the list gets its own orphan card; two pending Codex approvals on one Codex agent are both kept, in `createdAt` order;
- an orphan card's `updatedAt` is the newest `createdAt` of its group; for two Claude orphan approvals with the same `agentId` and the same `createdAt`, the current one is chosen by the id tie-break (pin whichever id the code picks, for both input orders).

## Rules

- Only `apps/web/src/argo/cardModel.ts`, `apps/web/src/argo/cardModel.test.ts`, `apps/web/src/agentModel.ts` (the two comparisons only) and `apps/web/src/agentModel.test.ts`. No new dependencies. Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. In `result.json`, list `npm test` and `npm run typecheck` with result `not-run`; never claim they pass.
