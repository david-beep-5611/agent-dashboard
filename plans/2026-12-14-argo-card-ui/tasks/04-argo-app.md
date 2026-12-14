# Task 4: ArgoApp component and its CSS

Repository: an npm workspace in TypeScript. The web app is `apps/web` (React 19 + Vite). Steps 1 to 3 added `apps/web/src/agentModel.ts`, the `includeRecentFinished` option of `fetchSnapshot` in `apps/web/src/api.ts`, and `apps/web/src/argo/cardModel.ts` (read all three first). All HTTP and WebSocket access goes through `apps/web/src/api.ts`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 4.

## What to do

Create `apps/web/src/argo/ArgoApp.tsx` exporting `function ArgoApp()`, and `apps/web/src/argo/argo.css`. Do **not** import the CSS from `ArgoApp.tsx` (step 5 loads it from `main.tsx`). Keep the component thin: every decision about cards, order, tone, labels and time format comes from `cardModel.ts`.

### ArgoApp.tsx

- State: `snapshot` (start with `emptySnapshot`), `connected`, `error?: string`, `busy: Set<string>` (approval ids being resolved), `now` (ms, updated every 1000 ms by an interval cleared on unmount).
- On mount: `fetchSnapshot('', 1, 0, 'all', '', false, true)` (the last `true` asks for recently finished Claude sessions), then `.then((next) => setSnapshot({ ...normalizeSnapshot(next), agents: normalizeCardAgents(next.agents, Date.now()) }))`, catching errors into `error`; and `connectWs(onMessage, setConnected)`, returning its cleanup. `onMessage`: for `type === 'error'` set the error; otherwise `setSnapshot(current => applyLiveMessage(current, message, Date.now()))`.
- `cards = useMemo(() => buildSessionCards(snapshot.agents, snapshot.approvals), [...])`.
- Resolve: add the id to `busy`, `await resolveApproval(id, action)`, then `setSnapshot(c => applyResolvedApproval(c, resolved))`; on error set `error`; always remove the id from `busy`.
- Markup (root `<div className="argo">`):
  - Header: `<h1>Agent sessions</h1>`, a summary `<N> need attention · <M> running · <K> total` (counts from card tones), a connection badge `Live` / `Offline`, and a link `<a className="argo-switch" href="?ui=classic">Classic UI</a>`.
  - Error bar when `error` is set, with a `Dismiss` button.
  - Empty state `No active sessions` when there are no cards.
  - Otherwise a `<main className="argo-grid">` of cards. Each card is `<article className={\`argo-card argo-tone-${card.tone}\`}>` with:
    - head: provider icon `<img src={providerIconPath(card.provider)} alt="" />` (only when the path is defined), the title, and a status pill `<span className={\`argo-pill argo-tone-${card.tone}\`}>{card.statusLabel}</span>`;
    - the location in a muted line, full text in `title`;
    - a definition list: `Task` (or `No task`), `Tool` (or `-`), `Active` = `formatElapsed(card.since, now)`, `Updated` = local time of `updatedAt`;
    - when `card.questions.length > 0`: a section `Questions (<n>)`. An approval question shows `toolName` and `summary` (preserve line breaks) and, if `actionable`, `Approve` (lucide `Check`) and `Reject` (lucide `X`) buttons, disabled while its id is in `busy`; if not actionable, the hint `Answer in the terminal`. An input question shows its text read-only.
- Small components (`SessionCardView`, `QuestionView`) may live in the same file. Use `import type` for types; icons only from `lucide-react`.

### argo.css

- Every selector starts with `.argo`. No element selectors at top level (no bare `body`, `button`, `*`).
- ArgoCD look: light grey page (`#dee6eb`), white cards with a 4px left border in the tone colour, small radius, subtle shadow, sans-serif, compact spacing. Responsive grid `repeat(auto-fill, minmax(340px, 1fr))`.
- `.argo-card.argo-tone-idle` is dimmed (opacity about 0.7): finished Claude sessions waiting for a prompt.
- Tone colours as CSS variables on `.argo`: attention `#f4c030`, error `#e96d76`, running `#0dadea`, idle `#8fa4b1`. `.argo-tone-*` sets the border colour on cards and the background on pills.
- Questions section visually separated (top border, light amber background for attention cards). Approve is green (`#18be94`), Reject red outline.

## Rules

- Only the two new files. Do not change `main.tsx`, `App.tsx`, `styles.css`, `api.ts`, the server or the model files.
- Do not add dependencies.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot typecheck or build. Do not try to install anything. In `result.json`, list `npm run typecheck` and `npm run build` with result `not-run`, and never claim they pass.
