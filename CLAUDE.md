@AGENTS.md

## Claude Code notes

- Subagents are in `.claude/agents/`. Skills are links in `.claude/skills/`, installed from ai-library and gitignored.
- Only the orchestrator edits `status.md` and `plans/`.
- UI work goes only into the card UI (`apps/web/src/argo/`). The classic UI is frozen (see Conventions in `AGENTS.md`). Tell `planner` so in every planning prompt. Reject a task file or diff that changes `App.tsx` or `styles.css`, unless its Rules name a compile-only edit.
- Code is built by local Sonnet `builder` subagents in worktrees, not by msb-wiz sandboxes. The msb-wiz rules in `.claude/settings.json` stay for later use.

## Roles

- The main session orchestrates and runs the Workflow in `AGENTS.md`. It writes task files, owns `status.md`, runs every check itself, commits, merges and opens the PR. It writes code only when a step escalates after 2 review rounds.
- `planner` writes the plan. Start it with `subagent_type: planner` and the user's request. Relay its numbered questions to the user unchanged, and resume it with `SendMessage` and the answers.
- `builder` builds one task file. Run it on Sonnet, in its own worktree.
- `reviewer` (Sonnet, set in its frontmatter) reviews one step. It never edits.
- `adversary` (Sonnet, set in its frontmatter) runs the end-of-plan pass.
- `debugger` handles bugs outside a plan. Inside a plan, a failing step goes back to its builder.

## Agent calls

Use these prompts as written, with the placeholders filled in. Use absolute paths.

`builder` (B.3): `subagent_type: builder`, `model: sonnet`, prompt:

```text
Work only in <abs path>/worktrees/<topic>-NN. Do not cd to the main checkout.
Task: <abs path>/plans/<plan>/tasks/NN-<slug>.md. Plan for context: <abs path>/plans/<plan>/plan.md.
Follow AGENTS.md. Touch only the files the task's Rules allow. Do not edit status.md or anything under plans/.
Do not commit, push, switch branches or create worktrees.
Run the task's Verify commands and report their real output counts.
If the task does not match the code, is unclear, or needs something its Rules do not allow, stop and report BLOCKED: with numbered questions and your recommended answers. Do not wait for an answer.
```

Review findings (B.5): send them to the same builder with `SendMessage`, then repeat B.4. After the 2nd round with findings, stop using the builder and fix the step yourself.

`reviewer` (B.5): `subagent_type: reviewer`, prompt:

```text
Repository: <abs path>/worktrees/<topic>-NN. Fixed point: feat/<topic>. Review the uncommitted diff and any commits since the fixed point.
Spec: <abs path>/plans/<plan>/tasks/NN-<slug>.md. Standards: AGENTS.md (Conventions, Machine safety, Rules).
Also check that every changed file is allowed by the task's Rules, and that the tests would fail without the change.
```

`adversary` (C.1): `subagent_type: adversary`, prompt:

```text
Work only in <abs path>/worktrees/<topic>-adv. Base for regressions: main.
Plan: <abs path>/plans/<plan>/plan.md. Task files: <abs path>/plans/<plan>/tasks/.
Attack the change that feat/<topic> makes against main (git diff main...HEAD).
```

## When an agent returns

Check every report against these cases before going on:

1. A `planner` report with numbered questions is grilling. Relay the questions to the user unchanged, then resume the planner with the answers.
2. Any other agent's report starts with `BLOCKED:` or ends with questions. If `plans/<plan>/plan.md`, the task file or `AGENTS.md` answers a question, answer it from there and quote the line. Ask the user every other question with `AskUserQuestion`, unchanged and with the agent's recommended answer first. Then resume the same agent with `SendMessage` and the answers. Never start a new agent for the same task.
3. It has no results because its own agents are still running (for example `deep-researcher` before its searchers return). Resume it with `SendMessage`: "Wait for every result, then send the full report. Start no new searches."
4. It reports passes. Re-run the checks yourself (Workflow B.4) before you accept them.

## Session rules

- Before any `git commit`, `git merge` or `gh pr create`, run `git branch --show-current` and confirm it is not `main`.
- Background agents: wait for their completion notification. Do not poll their output.
- If an agent stops mid-task without a report, check `ss -ltn 'sport = :8787'` first (see Workflow A.3) before starting it again.
