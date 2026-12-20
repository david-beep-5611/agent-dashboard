# Task 04: card UI, subagent labels and stale clicks

Repository: an npm workspace in TypeScript. Card UI: `apps/web/src/argo/` (React 19, English labels, its own CSS). Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 4. Step 2 is merged: `ApprovalRequest` has `subagentId?` and `subagentType?`, and `cardModel.ts` already shows one row per subagent on a card. Step 3a (outcome fields, server side) is built in parallel in another worktree. Do not touch the server, `packages/shared`, or its files.

## Why

- A subagent row on a card looks like the main session's row. The user cannot tell which agent asks.
- When a row was already answered elsewhere (in the terminal, or in another tab), Approve or Reject on the stale row gets a 404, and the card UI shows an error banner. That is noise: the row should just disappear.

## What to do

1. `apps/web/src/argo/cardModel.ts`:
   - Pure `approvalRowLabel(approval: ApprovalRequest): string | undefined`: returns `subagentType` when it is a non-empty string, else `'subagent'` when only `subagentId` is set (non-empty string), else `undefined`.
   - Expose it on the approval question: `CardQuestion` for `kind: 'approval'` gains `label?: string`, set from `approvalRowLabel` (leave the key out when undefined). The `input` question is unchanged.
   - Pure `removeApproval(snapshot: DashboardSnapshot, id: string): DashboardSnapshot`: returns the snapshot without the approval with that id (same object when there is none). It changes nothing else (no agent status change: the server's next `agent` frame corrects it).
2. `apps/web/src/api.ts`: add
   ```ts
   export async function resolveApprovalIfPending(id: string, action: 'approve' | 'reject'): Promise<ApprovalRequest | undefined>
   ```
   It sends the same request as `resolveApproval` (same URL, method and headers). A 404 returns `undefined`. Any other non-OK status throws `Error('Approval update failed: <status>')`. `resolveApproval` stays exactly as it is (the classic UI uses it).
3. `apps/web/src/argo/ArgoApp.tsx`: `onResolve` uses `resolveApprovalIfPending`. When it returns `undefined`, call `setSnapshot((current) => removeApproval(current, id))` and show no error. Otherwise it behaves as today (`applyResolvedApproval`). The busy-state handling and the error banner for other failures stay. Render the `label` of an approval question as `<span className="argo-question-agent">{label}</span>` next to the tool name (inside the existing `.argo-question-tool` row or right after it, whichever keeps the existing markup valid), only when it is set.
4. `apps/web/src/argo/argo.css`: a small `.argo .argo-question-agent` chip (inline, small, muted background, rounded, `margin-left: 6px`) using the existing CSS variables of the file. Nothing else in the CSS changes.
5. E1 in `tests/e2e/approvals.e2e.test.ts` (use `startStack`, `runForwarder`, `permissionRequest` and the existing helpers; follow the style of the file):
   - Labels: hold a main request and two subagent requests (`agent_type` `builder` and `reviewer`, different `agent_id`, same `session_id`). The card shows a `.argo-question-agent` chip with `builder` and one with `reviewer`, and none on the main row.
   - Stale click: hold one request, then make the server resolve it without the page learning about it, click Approve on the row, and check that no error banner shows and the row is gone. Find a deterministic way: for example, install a script in the page before the click that keeps the app's WebSocket from delivering `approval` frames (inspect `tests/e2e/bidi.ts` and the page's `evaluate` support; do not edit `bidi.ts`), approve the request over HTTP from the test, click the stale button, and assert the banner is absent. If no deterministic way exists with the current helpers, do not use a sleep-based race: keep the stale-click coverage in unit tests (below) and report that in your result.

## Tests

- `apps/web/src/argo/cardModel.test.ts` (extend): `approvalRowLabel` for a type, for an id only, for neither, for an empty string and a non-string; the approval question carries `label` only for subagent rows; `removeApproval` removes only the named row, and returns the same object when the id is absent.
- `apps/web/src/api.test.ts` if there is already a test file for `api.ts` (check first), otherwise a new `apps/web/src/api.resolve.test.ts`: stub `globalThis.fetch` and check `resolveApprovalIfPending` returns the row on 200, `undefined` on 404, and throws on 500; and that `resolveApproval` still throws on 404. Note that `api.ts` may read `import.meta.env`; if importing it under `tsx --test` fails, put the status handling in a tiny pure helper inside `api.ts` that the test can reach without the environment, or report BLOCKED with the exact error.
- E1 as in item 5.

Each test must fail without the change.

## Rules

- Touch only these files:
  - `apps/web/src/argo/cardModel.ts`
  - `apps/web/src/argo/cardModel.test.ts`
  - `apps/web/src/argo/ArgoApp.tsx`
  - `apps/web/src/argo/argo.css`
  - `apps/web/src/api.ts`
  - `apps/web/src/api.resolve.test.ts` (or the existing `api` test file)
  - `tests/e2e/approvals.e2e.test.ts`
- Do not touch the classic UI (`App.tsx`, `styles.css`), the shared `agentModel.ts`, `tests/e2e/bidi.ts`, the harness, or any server or shared-types file. No new dependencies. Icons, if any, come from `lucide-react`; use none unless needed.
- Follow `AGENTS.md` (Conventions: logic in pure functions, thin components) and Machine safety. Work test-first.

## Verify

- `node_modules/.bin/tsx --test apps/web/src/argo/cardModel.test.ts apps/web/src/api.resolve.test.ts`
- `npm run test:e2e`
- `npm run typecheck && npm test && npm run test:system && npm run build`
