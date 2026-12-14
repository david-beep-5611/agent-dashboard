# Task 1: move the pure helpers out of App.tsx, add tests

Repository: an npm workspace in TypeScript. The web app is `apps/web` (React 19 + Vite); shared types are in `packages/shared/src/types.ts`, imported as `@agent-monitor/shared`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 1.

## What to do

1. Create `apps/web/src/agentModel.ts`. **Move** (cut from `apps/web/src/App.tsx`, do not copy) these functions and constants, with their bodies unchanged, and `export` the ones listed as exported:
   - exported: `emptySnapshot`, `upsert`, `normalizeAgents`, `normalizeSnapshot`, `isActionableApproval`, `isCurrentApproval`, `isVisibleAgent`, `providerLabel`, `workspaceName`, `displayName`
   - not exported (only used inside the module): `isBaseVisibleAgent`, `isStaleCodexSession`, `isCodexPidDuplicate`, `isCodexPidFallback`, `isCodexSessionAgent`
   - Use `import type { ... } from '@agent-monitor/shared'` for types. The module must not import React, `lucide-react`, `./api` or any CSS.
2. In `App.tsx`, import the exported names from `./agentModel` and delete the moved code. Change nothing else in `App.tsx`: no renames, no label changes (labels there are Chinese and stay so), and keep `agentIdentity`, `statusLabel`, `formatMs` and the other formatters where they are. If `App.tsx` no longer needs a type import after the move, remove only that unused import.
3. Create `apps/web/src/agentModel.test.ts` using `node:test` (`import test from 'node:test'`, `import assert from 'node:assert/strict'`) and importing from `./agentModel`. Build `AgentStatus` / `ApprovalRequest` fixtures with a small local factory. Cover at least:
   - `normalizeAgents` keeps `running`, `waiting_approval`, `waiting_input`, `error` and drops `idle` and `finished`.
   - `normalizeAgents` drops a stale Codex session (provider `codex`, non-numeric `providerInstanceId`, status `running`, no `activeSince`, `currentTool`, `waitingFor`).
   - `normalizeAgents` drops a Codex PID fallback agent (numeric `providerInstanceId`) whose PID is listed in another Codex agent's `metadata.pids`.
   - `normalizeAgents` names agents `Claude · <last cwd segment>` and numbers duplicates `#2` by `providerInstanceId` order.
   - `workspaceName` handles a trailing slash and a Windows path, and falls back to `PID <pid>` and to the first 8 chars of `providerInstanceId`.
   - `isCurrentApproval`: a Codex approval is always current; for Claude only the newest approval of an agent is current, and only while that agent is `waiting_approval` (or its `approval.id` matches).
   - `isActionableApproval` is true for `claude` and `grok`, false for `codex`.
   - `upsert` replaces in place and prepends a new row.
4. `apps/web/tsconfig.json`: add `"exclude": ["src/**/*.test.ts"]` next to `"include"`.
5. Root `package.json`: add the script `"test": "tsx --test 'apps/web/src/**/*.test.ts'"` (keep the other scripts as they are).

## Rules

- Do not add dependencies or edit `package-lock.json`.
- Do not touch any other file.
- Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run the tests, typecheck or build. Do not try to install anything. In `result.json`, list the commands the host should run (`npm test`, `npm run typecheck`, `npm run build`) with result `not-run`, and never claim they pass.
