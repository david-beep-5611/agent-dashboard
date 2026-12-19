# Task 9: quiet the OpenCode 「待命题」 placeholder in the web app (option b)

Repository: an npm workspace in TypeScript. The web app is `apps/web` (React 19 + Vite). Read `AGENTS.md` "Conventions" first.

## Why

The server reports an OpenCode TUI with no session row yet (a fresh window, nothing typed) as a placeholder card: `provider: 'opencode'`, `status: 'waiting_input'`, `task: '待命题'`, `metadata.pendingSession: true`. The web app treats every `waiting_input` agent as "the agent asked you something":
- the card UI adds a "Waiting for input" question and gives the card the `attention` tone;
- the classic UI sends a 「待传言」 notification and counts the agent as waiting.

For the placeholder this is noise. The user chose: no notification, no attention and no waiting count for the placeholder. Real `waiting_input` agents, including OpenCode sessions that finished a reply, keep today's behaviour.

## What to do

1. `apps/web/src/agentModel.ts`: export a pure helper:
   ```ts
   // An OpenCode TUI that has not created a session yet; it is idle, not asking for anything.
   export function isPendingSessionPlaceholder(agent: AgentStatus): boolean
   ```
   It is true only when `agent.provider === 'opencode'` and `agent.metadata?.pendingSession === true`. Visibility rules (`isBaseVisibleAgent` etc.) stay unchanged, so the card still shows.
2. `apps/web/src/argo/cardModel.ts`, agent cards:
   - for a placeholder, do not push the `input` question;
   - set tone `'idle'`;
   - set the status label `'Ready'`.
   Keep `statusLabel`/`cardTone` signatures for other callers, and add the placeholder handling where the agent card is built. Everything else on the card stays as it is.
3. `apps/web/src/App.tsx` (classic UI; do not restyle, translate or add Chinese strings):
   - `maybeNotify`: no `waitingInput` notification for a placeholder;
   - `buildStats`: placeholders are not counted in `waiting`.
   - Nothing else.
4. Tests:
   - `apps/web/src/agentModel.test.ts`: the helper is true for the placeholder, and false for an OpenCode `waiting_input` session without `pendingSession`, for another provider with `pendingSession: true`, and for `pendingSession: 'true'`.
   - `apps/web/src/argo/cardModel.test.ts`: a placeholder card has no questions, tone `idle` and label `Ready`. A normal OpenCode `waiting_input` card still has the input question and the `attention` tone.
   - `maybeNotify` and `buildStats` live inside `App.tsx` and are not exported, so they have no unit tests. Keep the App.tsx change to calls of the helper.

## Rules

- Only the files above. No server, shared-type or CSS changes. Do not add dependencies. Use `import type` for type-only imports.
- Run `node_modules/.bin/tsx --test apps/web/src/agentModel.test.ts apps/web/src/argo/cardModel.test.ts`, then `npm test`, `npm run typecheck` and `npm run build`.
