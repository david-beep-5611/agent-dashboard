# Task 5: choose the UI in main.tsx, add toggle links

Repository: an npm workspace in TypeScript. The web app is `apps/web` (React 19 + Vite). Step 4 added `apps/web/src/argo/ArgoApp.tsx` and `apps/web/src/argo/argo.css`; the classic UI is `apps/web/src/App.tsx` with `apps/web/src/styles.css`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 5.

## What to do

1. Create `apps/web/src/uiChoice.ts`:
   ```ts
   export type UiChoice = 'argo' | 'classic';
   export function uiFromSearch(search: string): UiChoice
   ```
   Returns `'classic'` only when `new URLSearchParams(search).get('ui') === 'classic'`; otherwise `'argo'`.
2. Create `apps/web/src/uiChoice.test.ts` (`node:test`, `node:assert/strict`): `''` → argo, `'?ui=classic'` → classic, `'ui=classic'` → classic, `'?ui=argo'` → argo, `'?ui=CLASSIC'` → argo, `'?x=1&ui=classic'` → classic.
3. Rewrite `apps/web/src/main.tsx` so only the chosen UI and its stylesheet are loaded:
   ```tsx
   const root = createRoot(document.getElementById('root')!);
   if (uiFromSearch(window.location.search) === 'classic') {
     void Promise.all([import('./App'), import('./styles.css')]).then(([{ App }]) =>
       root.render(<React.StrictMode><App /></React.StrictMode>));
   } else {
     void Promise.all([import('./argo/ArgoApp'), import('./argo/argo.css')]).then(([{ ArgoApp }]) =>
       root.render(<React.StrictMode><ArgoApp /></React.StrictMode>));
   }
   ```
   Remove the static `import { App }` and `import './styles.css'`.
4. In `apps/web/src/App.tsx`, in the top bar's `topbarActions` div, add as the first child: `<a className="uiSwitch" href="?ui=argo" title="New card UI">新版界面</a>`. Change nothing else in `App.tsx`.
5. In `apps/web/src/styles.css`, append one rule for `.uiSwitch` that matches the look of the existing `.connection` pill in the top bar (reuse its padding, radius and font size; `text-decoration: none; color: inherit`). Change no existing rule.

## Rules

- Only these five files.
- Do not add dependencies.
- Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run tests, typecheck or build. Do not try to install anything. In `result.json`, list `npm test`, `npm run typecheck` and `npm run build` with result `not-run`, and never claim they pass.
