# Task 2: card model for the ArgoCD-style UI, with tests

Repository: an npm workspace in TypeScript. The web app is `apps/web` (React 19 + Vite); shared types are in `packages/shared/src/types.ts`, imported as `@agent-monitor/shared`. Step 1 already moved the shared helpers to `apps/web/src/agentModel.ts`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 2.

## What to do

Create `apps/web/src/argo/cardModel.ts`: pure functions only (no React, no DOM, no `fetch`, no CSS). Import types with `import type` from `@agent-monitor/shared` and helpers from `../agentModel`. All labels are English.

```ts
export type CardTone = 'attention' | 'error' | 'running' | 'idle';

export type CardQuestion =
  | { kind: 'approval'; approval: ApprovalRequest; actionable: boolean }
  | { kind: 'input'; text: string };

export interface SessionCard {
  id: string;               // agent id; `approval:<agentId>` for an orphan approval card
  provider: AgentProviderType;
  title: string;            // agent.name (already display-named by normalizeAgents)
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

- `statusLabel(status: AgentState): string` — `running` → `Running`, `waiting_approval` → `Needs approval`, `waiting_input` → `Needs input`, `finished` → `Finished`, `error` → `Error`, `idle` → `Idle`.
- `cardTone(status: AgentState, questionCount: number): CardTone` — `attention` if `questionCount > 0` or status is `waiting_approval`/`waiting_input`; else `error` for `error`; `running` for `running`; otherwise `idle`.
- `buildSessionCards(agents: AgentStatus[], approvals: ApprovalRequest[]): SessionCard[]` — `agents` are already normalized.
  - Consider only approvals with `status === 'pending'` that pass `isCurrentApproval(approval, agents, approvals)`.
  - One card per agent. Its questions: its approvals (by `agentId`), oldest `createdAt` first, as `{ kind: 'approval', approval, actionable: isActionableApproval(approval) && approval.toolName !== 'AskUserQuestion' }` (an `AskUserQuestion` request is a question for the user, which Approve cannot answer); then, if status is `waiting_input`, `{ kind: 'input', text: agent.waitingFor || 'Waiting for input' }`; if status is `waiting_approval` and it has no approval question, `{ kind: 'input', text: agent.waitingFor || 'Waiting for approval in the terminal' }`.
  - Approvals whose `agentId` matches no agent are grouped by `agentId` into one orphan card each: `id` `approval:<agentId>`, `provider` from the approval, `title` `<providerLabel(provider)> · approval`, `location` = `agentId`, status `waiting_approval`, `updatedAt` = newest `createdAt`, questions as above.
  - Order: tone rank `attention` 0, `error` 1, `running` 2, `idle` 3; then `updatedAt` descending; then `id` ascending.
- `applyLiveMessage(snapshot: DashboardSnapshot, message: WsMessage): DashboardSnapshot`
  - `snapshot` → `normalizeSnapshot(message.payload)`.
  - `agent` → `{ ...snapshot, agents: normalizeAgents(upsert(snapshot.agents, message.payload)) }`.
  - `approval` → pending: `upsert` into `approvals`; any other status: remove it by id.
  - `history`, `error` → return `snapshot` unchanged (same object).
- `applyResolvedApproval(snapshot: DashboardSnapshot, resolved: ApprovalRequest): DashboardSnapshot` — remove the approval by id; on the agent with `id === resolved.agentId` set `status` to `running` if `resolved.status === 'approved'`, else `idle`; clear `currentTool` and `waitingFor`; set `approval: resolved` and `updatedAt: resolved.resolvedAt ?? agent.updatedAt`. Other agents unchanged.
- `formatElapsed(from: string | undefined, nowMs: number): string` — `-` when missing or unparsable; otherwise floor to seconds, never negative: `<s>s` under a minute, `<m>m <s>s` under an hour, `<h>h <m>m` from an hour.
- `providerIconPath(provider: AgentProviderType): string | undefined` — `claude` → `/provider-icon/claude.svg`, `grok` → `/provider-icon/grok.svg`, `opencode` → `/provider-icon/opencode.svg`; `codex` and `gemini` → `undefined` (Codex comes in a later step).

Create `apps/web/src/argo/cardModel.test.ts` with `node:test` and `node:assert/strict`, importing from `./cardModel`. Use local fixture factories with `claude` and `opencode` agents only (Codex is tested in a later step). Cover every bullet above, including: attention cards sort before error/running even when older; an orphan approval yields a card; a Claude `AskUserQuestion` approval is a non-actionable question; a Claude `waiting_input` agent gets an input question with its `waitingFor` text; an OpenCode `running` agent yields a `running` card with no questions and the OpenCode icon; a non-current (older) Claude approval is not shown; `applyLiveMessage` removes an approved approval and drops an agent that became `finished`; `applyLiveMessage` returns the same object for `history`; `formatElapsed` at 0 s, 59 s, 61 s, 3 661 s and for a bad date.

## Rules

- Do not change any existing file. Only the two new files.
- Do not add dependencies.
- Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run the tests or typecheck. Do not try to install anything. In `result.json`, list `npm test` and `npm run typecheck` with result `not-run`, and never claim they pass.
