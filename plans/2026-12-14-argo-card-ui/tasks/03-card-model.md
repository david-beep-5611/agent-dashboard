# Task 3: card model for the ArgoCD-style UI, with tests

Repository: an npm workspace in TypeScript. The web app is `apps/web` (React 19 + Vite); shared types are in `packages/shared/src/types.ts`, imported as `@agent-monitor/shared`. Step 1 moved the shared helpers to `apps/web/src/agentModel.ts`; step 2 added `?recent=1` to `/api/snapshot`, which also returns Claude Code sessions that finished in the last 12 h (rule: `apps/server/src/services/recentFinished.ts`). Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 3.

## What to do

### 1. One optional parameter in `apps/web/src/agentModel.ts`

Give `normalizeAgents` an optional second parameter `isVisible: (agent: AgentStatus) => boolean = (agent) => isVisibleAgent(agent)` and use it in place of the current `isVisibleAgent(agent, rows)` filter. The Codex duplicate filter and the naming stay as they are. `App.tsx` calls it with one argument, so the classic UI is unchanged.

### 2. `apps/web/src/argo/cardModel.ts`

Pure functions only (no React, no DOM, no `fetch`, no CSS). Import types with `import type` from `@agent-monitor/shared` and helpers from `../agentModel`. All labels are English.

```ts
export type CardTone = 'attention' | 'error' | 'running' | 'idle';

export type CardQuestion =
  | { kind: 'approval'; approval: ApprovalRequest; actionable: boolean }
  | { kind: 'input'; text: string };

export interface SessionCard {
  id: string;               // agent id; `approval:<agentId>` for an orphan approval card
  provider: AgentProviderType;
  title: string;            // agent.name (already display-named)
  location: string;         // agent.cwd, else `PID <pid>`, else providerInstanceId
  status: AgentState;
  statusLabel: string;
  tone: CardTone;
  task?: string;
  tool?: string;            // agent.waitingFor ?? agent.currentTool
  since?: string;           // agent.activeSince ?? agent.startedAt
  updatedAt: string;
  questions: CardQuestion[];
}
```

Functions:

- `RECENT_FINISHED_MS = 12 * 60 * 60 * 1000` and `isRecentFinishedClaude(agent: AgentStatus, nowMs: number): boolean` — the same rule as the server's: `provider === 'claude'`, `status === 'finished'`, and `Date.parse(agent.finishedAt ?? agent.updatedAt)` finite and `>= nowMs - RECENT_FINISHED_MS`. (Duplicated on purpose: the shared package holds types only.)
- `isCardVisible(agent: AgentStatus, nowMs: number): boolean` — `isVisibleAgent(agent) || isRecentFinishedClaude(agent, nowMs)`.
- `normalizeCardAgents(rows: AgentStatus[], nowMs: number): AgentStatus[]` — `normalizeAgents(rows, (agent) => isCardVisible(agent, nowMs))`.
- `statusLabel(status: AgentState): string` — `running` → `Running`, `waiting_approval` → `Needs approval`, `waiting_input` → `Needs input`, `finished` → `Finished`, `error` → `Error`, `idle` → `Idle`.
- `cardTone(status: AgentState, questionCount: number): CardTone` — `attention` if `questionCount > 0` or status is `waiting_approval`/`waiting_input`; else `error` for `error`; `running` for `running`; otherwise `idle` (this includes a finished Claude session).
- `buildSessionCards(agents: AgentStatus[], approvals: ApprovalRequest[]): SessionCard[]` — `agents` are already normalized.
  - Consider only approvals with `status === 'pending'`. For an approval whose `agentId` matches one of `agents`, keep it only if it passes `isCurrentApproval(approval, agents, approvals)`. For an approval whose `agentId` matches **no** agent (an orphan), `isCurrentApproval` is always false for Claude/Grok (it needs the agent), so use this rule instead: keep it if it is the newest pending approval (by `createdAt`; ties broken by `id` ascending) among the pending approvals with the same `agentId` and `provider`; Codex/OpenCode/Gemini orphans are always kept. (A first attempt that used `isCurrentApproval` for orphans dropped every Claude orphan card; a held Claude permission prompt would then be invisible.)
  - One card per agent. Its questions: its approvals (by `agentId`), oldest `createdAt` first, as `{ kind: 'approval', approval, actionable: isActionableApproval(approval) }`; then, if status is `waiting_input`, `{ kind: 'input', text: agent.waitingFor || 'Waiting for input' }`; if status is `waiting_approval` and it has no approval question, `{ kind: 'input', text: agent.waitingFor || 'Waiting for approval in the terminal' }`. (The server already turns a Claude `AskUserQuestion` into `waiting_input`, never into an approval.)
  - Approvals whose `agentId` matches no agent are grouped by `agentId` into one orphan card each: `id` `approval:<agentId>`, `provider` from the approval, `title` `<providerLabel(provider)> · approval`, `location` = `agentId`, status `waiting_approval`, `updatedAt` = newest `createdAt`, questions as above.
  - Order: tone rank `attention` 0, `error` 1, `running` 2, `idle` 3; then `updatedAt` descending; then `id` ascending.
- `applyLiveMessage(snapshot: DashboardSnapshot, message: WsMessage, nowMs: number): DashboardSnapshot`
  - `snapshot` → `normalizeSnapshot(message.payload)`, then set `agents` to `normalizeCardAgents([...message.payload.agents, ...kept], nowMs)`, where `kept` are the current agents with `isRecentFinishedClaude(agent, nowMs)` whose id is not in the payload (WebSocket snapshots use the server default, which leaves them out).
  - `agent` → `{ ...snapshot, agents: normalizeCardAgents(upsert(snapshot.agents, message.payload), nowMs) }`.
  - `approval` → pending: `upsert` into `approvals`; any other status: remove it by id.
  - `history`, `error` → return `snapshot` unchanged (same object).
- `applyResolvedApproval(snapshot: DashboardSnapshot, resolved: ApprovalRequest): DashboardSnapshot` — remove the approval by id; on the agent with `id === resolved.agentId` set `status` to `running` if `resolved.status === 'approved'`, else `idle`; clear `currentTool` and `waitingFor`; set `approval: resolved` and `updatedAt: resolved.resolvedAt ?? agent.updatedAt`. Other agents unchanged.
- `formatElapsed(from: string | undefined, nowMs: number): string` — `-` when missing or unparsable; otherwise floor to seconds, never negative: `<s>s` under a minute, `<m>m <s>s` under an hour, `<h>h <m>m` from an hour.
- `providerIconPath(provider: AgentProviderType): string | undefined` — `claude` → `/provider-icon/claude.svg`, `grok` → `/provider-icon/grok.svg`, `opencode` → `/provider-icon/opencode.svg`; `codex` and `gemini` → `undefined` (Codex comes in a later step).

### 3. `apps/web/src/argo/cardModel.test.ts`

`node:test` and `node:assert/strict`, importing from `./cardModel`. Local fixture factories with `claude` and `opencode` agents only (Codex is tested in a later step). Cover every bullet above, including:

- attention cards sort before error/running even when older; a finished Claude card sorts last with tone `idle`;
- `isRecentFinishedClaude` at 1 h and 13 h, with and without `finishedAt`, and false for an OpenCode `finished` agent;
- `normalizeCardAgents` keeps a Claude `finished` agent from 1 h ago and drops one from 13 h ago, an `idle` Claude agent and a `finished` OpenCode agent;
- a Claude orphan approval (no agents at all) yields a card; of two Claude orphan approvals for the same `agentId` only the newest is shown; a non-current (older) Claude approval of a known agent is not shown;
- a Claude `waiting_input` agent gets an input question with its `waitingFor` text; an OpenCode `running` agent yields a `running` card with no questions and the OpenCode icon;
- `applyLiveMessage`: a WebSocket `snapshot` without a recently finished Claude agent keeps it, but drops one older than 12 h; an `agent` message that turns a Claude agent `finished` keeps its card; an `agent` message that turns an OpenCode agent `idle` removes it; an approved approval is removed; `history` returns the same object;
- `formatElapsed` at 0 s, 59 s, 61 s, 3 661 s and for a bad date.

## Rules

- Change only `apps/web/src/agentModel.ts` (the one parameter above) and create the two new files.
- Do not add dependencies.
- Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run the tests or typecheck. Do not try to install anything. In `result.json`, list `npm test` and `npm run typecheck` with result `not-run`, and never claim they pass.
