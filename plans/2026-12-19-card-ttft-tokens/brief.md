# Research brief: Mean TTFT and output tokens/s from Claude Code and OpenCode session logs

- Date: 2026-12-19
- State: confirmed
- Research: confirmed

## Scope
- In: the local session data these two CLIs write on Linux, in the versions current as of December 2026:
  - Claude Code JSONL transcripts (`~/.claude/projects/<slug>/<session>.jsonl`).
  - OpenCode 2.6.x SQLite store (`session_v2`, `session_message`, `session_part`).
  - Prefer official docs and the tools' public source code over blog posts.
- Out: Codex CLI and Grok CLI (dropped by the user), provider HTTP APIs, OpenCode's HTTP API and `service.json`, telemetry exporters, Windows, and Gemini.
## Purpose
Feeds the decision of how to compute, from local logs only, two metrics per session: mean time to first token (TTFT) and output tokens per second, for practical speed. The plan needs a per-CLI field map (usage, timestamps, how one model response is grouped, how sub-agent or child-session traffic is marked) so each reader can be specified without guessing. Definitions chosen by the user: TTFT is the time to the first token of any kind (thinking included); output tokens are all generated tokens (visible output plus reasoning) divided by generation time.
## Question
For Claude Code and OpenCode 2.6.x, what per-response timing and token usage do the local session logs record, and how can mean TTFT and output tokens per second be derived from them?
1. Claude Code transcripts: which fields carry token usage per assistant message (does `output_tokens` include thinking tokens, and is the per-record value final or a streaming placeholder), when is each record's `timestamp` written (stream start, block end, message end), how are the records of one streamed API response grouped (shared `message.id`, `requestId`), how is the request start recorded (user prompt record, tool result record), and how are sub-agent (sidechain) records marked?
2. OpenCode 2.6.x: which token and time fields do assistant messages and parts carry (for example `time.created`, `time.completed`, part `time.start`/`time.end`, `tokens.input`, `tokens.output`, `tokens.reasoning`), is usage per message or only per session, and which record marks the first token versus the response start and end?
3. For each CLI: is TTFT exactly derivable, only an upper bound, or not derivable, and by what rule; and what is the best available generation-time source?
4. Conventions: how do tools and benchmarks usually define TTFT and output throughput, and do they count reasoning or thinking tokens as output?
5. Known gaps and version differences for each CLI (fields added, renamed or removed in recent versions), and edge cases such as aborted or interrupted responses, retries, and responses with tool calls only.
## Answer format
Per CLI: a field map (file or table, field path, meaning, units), whether TTFT and generation time are exact or approximated and how, and known gaps or version differences. Then a short comparison table (CLI by: usage available, TTFT source, generation-time source, exact or approximate). Cite every claim.
## Grilling log
- Update 2026-12-19: checked against main (91e7aeb, includes OpenCode 2.x support). The Scope paths and tables match the code. OpenCode sessions already expose cumulative `tokens_input` and `tokens_output`.
- Round 1 (answered 2026-12-19):
  - Q1 Metric definitions: session-wide mean TTFT, token-weighted tokens/s; nothing shown until one response completed. Yes.
  - Q2 Approximate values shown with a `~`, unknown shown as `-`. Yes.
  - Q3 Providers: CHANGED. Claude and OpenCode only. Codex and Grok are out of scope.
  - Q4 Tokens: count all generated tokens (output plus reasoning) over generation time; add OpenCode reasoning tokens to make it comparable with Claude's output figure, which already includes thinking. TTFT is time to the first token of any kind. Label "Out tok/s".
  - Q5 Main session only (no Claude sidechain, no OpenCode child sessions). Yes.
  - Q6 Card UI only, rows "TTFT" and "Out tok/s", `-` when unknown. Yes.
  - Q7 Server computes per provider, optional in-memory `metrics` on `AgentStatus`, incremental readers, new files, no database column; no change to Claude Code or OpenCode (no config, no hooks, no `hooks:install`). Yes.
  - Q8 Build this plan first, planned against current main (terminal-first-approvals has no code yet). Yes.
  - Q9 Step 0 orchestrator probe of the real Claude transcripts and OpenCode database, read-only, key names, record types and counts only. Allowed by the user. Yes.
  - Q10 Run deep research, narrowed to Claude Code and OpenCode 2.6.x. Yes.
