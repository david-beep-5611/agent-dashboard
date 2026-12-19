# agent-dashboard

Local web dashboard that watches every AI coding-agent session on this machine (Claude Code, Codex CLI, Grok CLI, OpenCode): live status cards, approval requests and task history. It finds sessions by scanning processes and the CLIs' own session files, and receives CLI hook events over HTTP. npm workspace in TypeScript: Node 22 server (`apps/server`, `node:sqlite`, WebSocket), React 19 + Vite web app (`apps/web`), shared types (`packages/shared`). Forked from an existing project; the README is mostly the upstream one.

## Commands

Run every command from the checkout or worktree you are working in.

| Purpose | Command |
|---|---|
| Unit tests, all | `npm test` |
| Unit tests, one file | `node_modules/.bin/tsx --test <path>.test.ts` |
| System tests (real server, temp data dir, discovery off) | `npm run test:system` |
| End-to-end tests (needs `firefox` on PATH, or `E2E_FIREFOX`) | `npm run test:e2e` |
| Typecheck (no linter is configured) | `npm run typecheck` |
| Build | `npm run build` |
| Dev server (web :5173, API :8787) | `npm run dev` |
| Full check | `npm run typecheck && npm test && npm run test:system && npm run build` |

- A step is done only when the full check passes. Also run `npm run test:e2e` when the diff touches `apps/web/`.
- `npm install` is run by the user only. Agents never install or add dependencies.
- A new worktree has no `node_modules`. Link it from the main checkout: `ln -s "$(git rev-parse --path-format=absolute --git-common-dir)/../node_modules" worktrees/<name>/node_modules`.

## Code map

- `apps/server/src/providers/<provider>/`: one provider per CLI (`claude`, `codex`, `grok`, `opencode`) behind `providers/AgentProvider.ts`.
- `apps/server/src/services/`: `DiscoveryService.ts` (polling) and `StateStore.ts` (live state, approvals). `db/Database.ts` is the history store. `http/router.ts` and `ws/WebSocketHub.ts` serve the web app.
- `scripts/agent-hook-forwarder.mjs`: the hook every CLI calls. `scripts/install-hooks.mjs` writes it into the user's global CLI configs.
- `apps/web/src/`: `argo/` is the card UI, where all UI work goes. `App.tsx` is the classic UI, which is frozen (see Conventions). `api.ts` is all HTTP and WebSocket access.
- Tests: `*.test.ts` next to the source (unit), `*.adversarial.test.ts` next to the source (adversarial pass), `tests/system/`, `tests/e2e/`.

## Conventions

- Classic UI (`apps/web/src/App.tsx`, `apps/web/src/styles.css`, Chinese labels): frozen. No plan, task or fix changes it, and no new feature is added to it. Shared type and API changes must be additive so it keeps compiling untouched. If that is impossible, a step may make only the smallest compile-only edit to it, named in the task's Rules. Tests and e2e tests cover the card UI only.
- Card UI: `apps/web/src/argo/`, with its own CSS file and English labels. All UI work goes here. Logic goes in pure functions in `*Model.ts` files, with `node:test` tests next to them (`*.test.ts`). React components stay thin.
- All HTTP and WebSocket access goes through `apps/web/src/api.ts`. Shared types come from `@agent-monitor/shared` (`packages/shared/src/types.ts`).
- Server: ESM, and relative imports end in `.js`. A test that needs the database sets `AGENT_MONITOR_DATA_DIR` to a `mkdtempSync` dir before a dynamic `import()`. Copy the pattern in `apps/server/src/services/StateStore.discovery.test.ts`.
- Use `import type` for type-only imports. Icons come from `lucide-react`. Provider logos are in `apps/web/public/provider-icon/<provider>.svg`.
- Server code is out of scope unless a plan step says otherwise.

## Machine safety

This app reads data from the whole machine. These rules apply to every agent:

- Never run `npm run hooks:install` or `npm run hooks:uninstall`. They edit `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.grok/`. Only the user runs them.
- Never write to the real session stores: `~/.claude/projects/`, `~/.codex/`, `~/.grok/`, the OpenCode database, or this repo's `.agent-monitor/`. Do not run `opencode run` or start a CLI session as a test: both add rows to the real stores.
- Exception, `npm run test:live` only: it may start real Claude Code sessions, but only in its own scratch project under the OS temp dir, with hooks set only in that project's `.claude/settings.json` (never `~/.claude/settings.json`, never `npm run hooks:install`). After every run it deletes or reverts everything it changed outside the OS temp dir, and only what it created: the scratch project's session folder under `~/.claude/projects/`, and the scratch project's entry in `~/.claude.json`. It removes that one entry and never restores a whole file from a backup, because other Claude sessions write `~/.claude.json` at the same time. An after-run check then fails the run if anything for the scratch path remains. It runs only after the user's explicit go, each time, and is never part of the full check.
- Read the real stores only when a plan step says so. Report counts and shapes only. Never report message text, prompts or the paths of other projects.
- Tests always use a temp `AGENT_MONITOR_DATA_DIR` and `AGENT_MONITOR_DISCOVERY=0`, as `tests/system/harness.ts` does.
- Never read, print or edit `.env`. Use `.env.example` for variable names.

## Agents

| Agent | Use it for |
|---|---|
| `planner` | Writing a plan. It grills the user into `brief.md`, has `deep-researcher` research it only when the user confirms and no plan exists yet, then writes `plan.md` and `status.md`. It writes only Markdown under `plans/`. When it returns numbered questions, show them to the user and resume it with the answers. |
| `deep-researcher` | Research from a brief (scope, purpose, question). It orchestrates Haiku `searcher` agents and returns a sourced report. Normally started by `planner`. |
| `builder` | Building one task file, test-first, in its own worktree. |
| `reviewer` | Reviewing one step's diff against its task file. Read-only. |
| `debugger` | Bugs, failing tests and errors outside a plan step: root cause first, then a fix plus a regression test. |
| `adversary` | The end-of-plan adversarial pass: fuzz, hostile data and mutation tests. It writes only under `adversary/` and `ADVERSARY_REPORT.md` in its worktree. |

## Plans

Each plan lives in `plans/<YYYY-MM-DD>-<topic>/`:

- `brief.md`: the research brief from grilling.
- `research.md`: the research report, when research ran.
- `plan.md`: goal, approach, numbered steps with files and verify commands, seams under test, risks and open questions.
- `status.md`: one checkbox per step (`[ ]` todo, `[~]` in progress, `[x]` done and verified, `[!]` blocked) plus dated notes. Only the orchestrator edits it.
- `tasks/NN-<slug>.md`: one task file per step, the builder's only spec.
- `adversary-report.md`: the report of the adversarial pass.

A task file has exactly these sections: `# Task NN: <title>`, `## Why`, `## What to do` (numbered, with file paths and signatures), `## Tests` (seams and cases), `## Rules` (the files it may touch, and "no new dependencies"), `## Verify` (the literal commands). Example: `plans/2026-12-19-opencode-v2/tasks/05-history-sync.md`.

## Workflow

One plan is built at a time on branch `feat/<topic>`, checked out in the main checkout. Each step is built in its own worktree on branch `<topic>-NN`, made from `feat/<topic>`. Do the steps below in order. A step with "Done when" is not finished until that check holds.

### A. Start the plan

1. Run `git status --porcelain`. Done when it lists nothing but the new plan folder. Otherwise stop and ask the user.
2. Run `git switch -c feat/<topic> main`, then `git add plans/<plan> && git commit -m "docs(plans): <topic> plan"`.
3. Run `ss -ltn 'sport = :8787'`. If it shows a listener, ask the user to stop the running dashboard: its hook forwarder can interrupt agent tool calls. Done when no listener shows.

### B. Each step NN

Steps run in plan order. Run steps in parallel only when `plan.md` marks them independent.

1. Write `plans/<plan>/tasks/NN-<slug>.md` and set the step to `[~]` in `status.md`. Run `git add plans/<plan> && git commit -m "docs(plans): task NN <slug>"`.
2. Run `git worktree add worktrees/<topic>-NN -b <topic>-NN feat/<topic>`, then link `node_modules` (see Commands).
3. Start `builder` on the task file in that worktree. The exact call is in `CLAUDE.md`.
4. Check the result yourself in the worktree:
   - `git -C worktrees/<topic>-NN status --short` lists only files that the task's Rules allow.
   - Run the task's Verify commands and the full check in the worktree. Done when all of them pass in your own run. Never accept a pass that the builder only reported.
5. Start `reviewer` with fixed point `feat/<topic>` and spec `plans/<plan>/tasks/NN-<slug>.md`. Send its findings back to the same builder, then repeat 4 and 5. After 2 review rounds, the orchestrator fixes the step itself.
6. Commit in the worktree, naming each file. Never use `git add -A` or `git add .`. Run `git -C worktrees/<topic>-NN add <files> && git -C worktrees/<topic>-NN commit -m "<type>(<area>): <step title>"`.
7. In the main checkout, run `git merge --no-ff <topic>-NN`, then the full check. Done when it passes.
8. Set the step to `[x]` in `status.md` with a dated note: test counts, deviations from the task, and what was left open. Run `git add plans/<plan> && git commit -m "docs(plans): step NN done"`.
9. Run `git worktree remove worktrees/<topic>-NN && git branch -d <topic>-NN`.

### C. End the plan

1. Run `git worktree add worktrees/<topic>-adv -b <topic>-adv feat/<topic>`, link `node_modules`, and start `adversary` there. The exact call is in `CLAUDE.md`.
2. Copy `worktrees/<topic>-adv/ADVERSARY_REPORT.md` to `plans/<plan>/adversary-report.md`. If it lists real defects, add a step `NN-adversarial-fixes` to `plan.md` and `status.md` and run it through B. That task keeps the tests that found defects, as `*.adversarial.test.ts` next to the source. A defect left unfixed stays as a `test.todo` naming its finding ID.
3. Run `git worktree remove --force worktrees/<topic>-adv && git branch -D <topic>-adv`.
4. Run the full check plus `npm run test:e2e`. Done when all pass.
5. Run `git push -u origin feat/<topic>`. Write the PR body with the `pr` skill into a temp file, using the sections of `.github/pull_request_template.md` and linking the plan folder. Then run `gh pr create --base main --head feat/<topic> --title "feat: <topic>" --body-file <file>`, and report the PR URL.
6. Only the user merges into `main`.

## Git

- Never commit or push to `main`. Never use `--no-verify`, and never force-push.
- Branches: `feat/<topic>` per plan, `<topic>-NN` per step, `<topic>-adv` for the adversarial pass. Work outside a plan goes on `fix/<topic>`, `docs/<topic>` or `chore/<topic>` from `main` and ends in a PR the same way.
- Commit messages are conventional: `feat(<area>):`, `fix(<area>):`, `test(<area>):`, `docs(plans):`, `chore:`. The areas are `server`, `web`, `shared` and `scripts`.
- The author is the configured git identity only. No `Co-Authored-By` lines and no AI attribution lines in commits or PRs.
- Worktrees stay inside this project, in `worktrees/<name>` or Claude Code's `.claude/worktrees/`. Both are gitignored. Never create a worktree outside the project.

## Known gotchas

- `npm run typecheck` does not typecheck test files. A wrong property in a test fails only at run time, so always run the test.
- History older than `AGENT_MONITOR_HISTORY_DAYS` (default 14) is skipped. Test timestamps must be relative to `Date.now()`.
- Module-level state in the server (for example `syncState` in `syncHistory.ts`) persists between tests in one file. Use a different session id in each test.

## Rules

- Do what the plan step asks and nothing more. Report other problems in the step's notes instead of fixing them.
- When a requirement is unclear, do not guess. The main session asks the user. A subagent cannot ask and never waits for an answer. It ends its turn with a report that starts with `BLOCKED:` and lists numbered questions, each with a recommended answer.
- An agent that starts other agents waits for all of their results before it reports.
- Do not add dependencies.
