@AGENTS.md

## Claude Code notes

- Subagents are in `.claude/agents/`. Skills are links in `.claude/skills/`, installed from ai-library and gitignored.
- These rules override the agent templates where they differ. In particular, only the orchestrator edits `status.md` and `plans/`, even though the `builder` template says otherwise.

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

## Session rules

- Before any `git commit`, `git merge` or `gh pr create`, run `git branch --show-current` and confirm it is not `main`.
- Background agents: wait for their completion notification. Do not poll their output.
- If an agent stops mid-task without a report, check `ss -ltn 'sport = :8787'` first (see Workflow A.3) before starting it again.
