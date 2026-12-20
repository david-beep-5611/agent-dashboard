# Research report, 2026-12-19

Source numbers like [14] and leads like [L5] below are cited from `plan.md`. The report is saved unchanged from `deep-researcher`.

# How Claude Code and OpenCode 2.6.x local logs support TTFT and output tokens per second

## Answer

Neither CLI gives you exact TTFT for every response. OpenCode 2.x comes close: each assistant message has a request-dispatch time and a first-token time, both written at runtime. Claude Code transcripts have no first-token or dispatch time, so TTFT from them is only an upper bound.

### Claude Code: JSONL transcripts in `~/.claude/projects/<slug>/<session>.jsonl`

**Field map**

| Record / field path | Meaning | Units |
|---|---|---|
| top-level `type` = `assistant`, `message.id`, `requestId` | One streamed API response is written as several assistant records, one per content block (thinking, text, each tool_use). They all share `message.id` and `requestId` [1][2][5][6]. Measured ratio: 20,307 records for 11,007 message.ids, about 1.84x, on 2.1.222–2.1.228 [14]. | – |
| `message.content[]` | The single block this record holds (thinking, text or tool_use) [5][6] | – |
| `message.usage.input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (+ `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`) | Prompt-side usage, repeated on every record of the response. Count it once per `message.id` [5][6][7]. | tokens |
| `message.usage.output_tokens` | Output for the response. Includes extended thinking: thinking "is billed as output tokens" [27]. The API's `usage.output_tokens_details.thinking_tokens` is "how many of the billed output tokens were internal reasoning", and appears only on the final `message_delta` [3][4]. Whether the per-record value is final, growing or a placeholder is disputed; see Conflicts. | tokens |
| `message.usage.output_tokens_details.thinking_tokens` | Not confirmed to be written to the JSONL [5][6] | tokens |
| top-level `timestamp` | ISO 8601 time when the record was written or appended [10 low weight][18 single source]. Within one message.id, blocks carry increasing times, e.g. thinking 20:56:23.705Z, tool_use Edit 20:56:34.018Z, tool_use Bash 20:56:40.227Z [16]. Not officially defined. | ISO 8601 |
| `uuid`, `parentUuid` | The records form one linked chain [5][6] | – |
| `type` = `user` record (prompt or `tool_result`) | Starts the request. The prompt is written before the API call [10, lead-weight]. Tool results are user-type records [10]. | – |
| `isSidechain`, `agentId` | Sub-agent records have `isSidechain: true` and `agentId`, and live in `<session>/subagents/agent-<agentId>.jsonl`. Main-file records have `isSidechain: false`. The parent's Agent tool result carries `toolUseResult.agentId` [5][6][23]. | – |
| `type` = `system`, `subtype` = `turn_duration`, `durationMs`, `messageCount` | Wall time of a whole turn, not of one response [21][23]. It is unreliable: in 38 of about 6,160 turns, `durationMs` equalled the time since the last typed prompt, and 107 of 122 turns with long permission waits left the wait out (2.1.310–2.1.339, single reporter) [22]. | ms |
| `model` = `<synthetic>`, `isApiErrorMessage`, `apiErrorStatus`, `error` | Synthetic error rows. Never sum their usage [20][24]. | – |

**TTFT: an upper bound, not exact.** No transcript field records first-token time or API dispatch time [18]. An exact TTFT exists only in OpenTelemetry `api_request.ttft_ms`, which is out of scope. Even that is "until the first event of the API's response stream arrives... that stream event comes before the first token", and needs v2.1.268 or later [17].

Rule:
- Take the start as the timestamp of the user record (prompt or tool_result) that the response's first record points to through `parentUuid`.
- Take the first token as the timestamp of the first record with that `message.id`.
- Because a record appears to be stamped when its block is written, after the block has streamed [16][18], and because the user record is written before the API call [10], this difference is never smaller than the true TTFT.
- The error is at least the time to stream the first block. That is large when the first block is a long thinking block.

**Generation time: approximate.** No end-of-stream timestamp is stored. The best proxy for the end is the timestamp of the last record with that `message.id`, which marks when the last block was written [16][18]. The time from request start to last record is an end-to-end span that includes TTFT. The time from first record to last record is a lower bound on decode time, because it leaves out the first block's generation.

**Output tokens per response:** take the maximum `message.usage.output_tokens` over the records sharing one `message.id`, with `requestId` as a secondary key [13][14][20]. This includes thinking [3][4][27]. Exclude `<synthetic>` and API-error rows [20][24].

**Known gaps and version differences**
- **Subagent placeholder bug.** Through v2.1.292, subagent transcripts had `output_tokens` of 3 to 9 on every entry with `stop_reason: null`. Only the final entry had the real count, and parent and headless transcripts were not affected. Fixed in 2.1.307; the issue closed 2026-11-15 [15]. One searcher wrote this date as 2025-11-15, but the issue was opened 2026-10-07, so 2026 is correct.
- **Value shape changed over versions.** Reports for 2026 versions describe output_tokens as growing (3, 3, 3, 619), as identical on every line, or as "the same final output_tokens value" on every line [2][13][14].
- **Interrupts.** User-type lines such as "[Request interrupted by user for tool use]" mark interrupts, in two spellings [24][L2]. A failed sub-agent call leaves a `<synthetic>` assistant line in the subagent file, and the parent shows only the interrupt marker [24].
- **Retries.** `system/api_retry` (with attempt, max_retries, retry_delay_ms, error_status, error) is documented only for headless stream-json output, not for transcripts [25].
- **Telemetry change (out of scope, but relevant).** In 2.1.349, OTel `llm_request` spans had been omitting the tokens of retried, failed and stopped replies; the fix added `request_status` [26].
- **Format stability.** The official sessions page says the transcript format is internal and changes between versions [9]. There is no official schema.

### OpenCode 2.6.x: SQLite store, `dev` branch source (2.6.0 dated 2026-12-17 [35])

**Field map**

| Table / field path | Meaning | Units |
|---|---|---|
| `session_v2.parent_id` | Parent session for child or sub-agent sessions. It comes from the optional `parentID` on `session.created`. Forks use `fork_session_id` instead [28][31][33][44]. | id |
| `session_v2.cost`, `tokens_input`, `tokens_output`, `tokens_reasoning`, `tokens_cache_read`, `tokens_cache_write` | Session totals, summed per step: `tokens_input + value.tokens.input`, applied on `Step.Ended` and `UsageRecorded` [28][33]. | USD; tokens |
| `session_message` (`id`, `session_id`, `type`, `seq`, `data` JSON) | One row per message. Assistant `data` holds the fields below [28][29]. | – |
| assistant `data.time.created` | Set from `session.step.started.data.started`, documented as "Request dispatch time, before waiting for provider output" [31][32] | DateTime (stored epoch form not confirmed) |
| assistant `data.time.firstToken` (optional) | Set to the envelope time of the `session.step.first-token` event, documented as "when the provider streamed the first output token" [31][32] | DateTime |
| assistant `data.time.streamed` (optional) | Set on `session.step.streamed`, documented as "the provider response-body boundary independently of tool settlement" [31][32] | DateTime |
| assistant `data.time.completed` (optional) | Set on `session.step.ended`, and on `session.step.failed` unless `completed` is already set [32] | DateTime |
| assistant `data.tokens` = `{input, output, reasoning, cache:{read, write}}` | Usage of the step, replaced on each `step.ended` (`draft.tokens = event.data.tokens`) [30][32]. `output` is `visibleOutputTokens` and `reasoning` is `reasoningTokens`, stored separately [34]. There is no stored total [30]. | tokens |
| assistant `data.cost`, `finish`, `error`, `model`, `agent` | Cost is replaced per step. `error` is set on failure, and cost and tokens on failure only if both are present [29][32]. | USD |
| `session_part` (`message_id`, `session_id`, `ordinal`, `type`, `call_id`, `data`) | One row per part: `text` (no time), `reasoning` (`time.created`, `completed?`), `tool` (`time.created`, `ran?`, `completed?`) [28][29]. There are no step-start or step-finish parts in v2 [29][43]. | – |

**TTFT: exact under one condition.** TTFT = `time.firstToken − time.created`. Both are runtime event times: dispatch from `step.started.started`, and first token from the envelope time of `step.first-token` [31][32].

Two things are unverified:
- Whether `step.first-token` fires on the first reasoning or tool delta, or only on text. The schema says "first output token" [31].
- Whether several steps share one assistant message. `step.started` updates an existing message when its `assistantMessageID` matches, and the code then overwrites `time.created` [32]. If steps do share a message, the stored times describe the last step only.

**Generation time: exact for one step.**
- Decode time, excluding TTFT: `time.streamed − time.firstToken`.
- End-to-end, including TTFT: `time.streamed − time.created`.
- Prefer `streamed` over `completed`, because `completed` can include tool settlement [31][32].

**Output tokens:** `tokens.output + tokens.reasoning`, per assistant message [30][34]. Some providers report 0 reasoning tokens, for example Mistral [L11].

**Known gaps and version differences**
- **Optional time fields.** `firstToken`, `streamed`, `completed`, `tokens` and `cost` are all optional [29]. Rows without them must be skipped. I did not find which 2.x version added `firstToken` and `streamed`.
- **Parts moved to their own table.** `session_part` was merged on 2026-10-29. Before that, parts were stored inline in `session_message.data.content` [41], and reports disagree on the exact version [L13][39].
- **`session_v2` history.** The table is seen in 2.0.12 [39] and 2.3.2 [38]. A rename in 2.0.18 rests on a lead only [L9]. Migrations are forward-only [35].
- **1.x layout.** Usage was on `step-finish` parts, with `output` excluding reasoning [37]. The message-level `tokens` field was overwritten on each step while `cost` was summed [36]. The v1 to v2 migration drops `step-start` and `step-finish` parts [43], and may drop compaction summaries and task-tool turns [L14]. The JSON to SQLite import is gated only on whether `opencode.db` exists, so some databases skip it [40].
- **Reasoning token split.** A tok/s bug around the split between visible output and reasoning was fixed by PR #48689 on 2026-09-18 [42].
- **Aborts.** `Idle.outcome` is `succeeded`, `failed` or `interrupted` [29]. A failed step sets `completed` and `error`, but tokens may be absent [32]. Reports differ on whether an aborted message is written before idle [L12][L13].
- **Retries.** `Assistant.Retry` has `attempt`, `at` and `error` in the schema [29]. I did not confirm that it is written in practice.
- **Compaction.** It has its own events, with `reason` (`auto` or `manual`) and a `summary` string [29].

### Comparison

| CLI | Usage available | TTFT source | Generation-time source | Exact or approximate |
|---|---|---|---|---|
| Claude Code (JSONL) | Per API response: max `output_tokens` per `message.id`, thinking included. The value's shape depends on version. | First block record's `timestamp` minus the triggering user record's `timestamp` | Last block record's `timestamp` minus the user record's `timestamp` (end-to-end), or minus the first record's (lower bound on decode) | TTFT is an upper bound; generation time is approximate |
| OpenCode 2.6.x (SQLite) | Per assistant message (one step): `tokens.output + tokens.reasoning`. Session totals in `session_v2`. | `time.firstToken − time.created` | `time.streamed − time.firstToken` (decode) or `− time.created` (end-to-end) | Exact if one message is one step and first-token fires on any delta; both unverified |

### Conventions (sub-question 4)

**TTFT.** Most tools measure from sending the request to the first token of any kind, so for reasoning models it is the first reasoning token:
- Artificial Analysis (AA) defines TTFT this way and publishes a separate "Time to First Answer Token" [45][46].
- NVIDIA AIPerf also measures TTFT to the first token, with a separate TTFO for the "first non-reasoning output token" [47].
- Anyscale defines it as the time "between submitting a prompt and receiving the first token" [49].

This matches the brief's chosen definition.

**Output throughput.** The tools split two ways:
- **Including TTFT:** AA's output speed is "output tokens, including reasoning tokens... over a request's full duration... includes time to first token" [45]. OpenRouter uses "end-to-end output tokens per second" [50]. AIPerf's aggregate throughput divides by the whole benchmark duration [47].
- **Excluding TTFT:** vLLM's TPOT is `(latency - ttft) / (output_len - 1)` [48]. AIPerf's per-user rate is 1/ITL, with ITL = `(latency − TTFT)/(OSL − 1)` [47].

**Reasoning tokens.** These count as output in AA [45], in AIPerf's output sequence length (AIPerf's "Output Token Count" excludes them) [47], and in Anthropic billing [27]. OpenAI lists `reasoning_tokens` separately; that it is part of `completion_tokens` is supported only by secondary sources [52].

## Assumptions

- "Current as of December 2026" means Claude Code 2.1.35x (the changelog runs to 2.1.353, dated 2026-12-18 [26]) and the OpenCode `dev` branch as a stand-in for 2.6.0 (2026-12-17 [35]). No 2.6.0 tag was read.
- Source code was read through a fetch tool that summarises pages. Quotes are close but should be checked against a local clone before a builder relies on exact text.
- For Claude Code, I took TTFT's start as the user record that a response's first record points to through `parentUuid`.

## Findings per sub-question

1. **Claude Code fields.** See the field map above [1]–[27].
2. **OpenCode fields.** See the field map above [28]–[44].
3. **Derivability.**
   - Claude Code TTFT is an upper bound and generation time an approximation [10][16][17][18].
   - OpenCode TTFT and generation time are exact per step, under the two unverified conditions [31][32].
   - Claude Code's per-turn `turn_duration.durationMs` is not usable per response and is unreliable [22].
4. **Conventions.** See the Conventions section above [45]–[52].
5. **Gaps and edge cases.** See the "Known gaps" lists per CLI.
   - **Tool-call-only responses.** Claude Code writes them as tool_use block records with usage, like any other response [2][16]. OpenCode stores them as an assistant message with only `tool` parts [29]. No special handling was documented for either.

## Conflicts between sources

- **What Claude Code's per-record `output_tokens` holds.**
  - The official Agent SDK cost page says assistant messages carry the `message_start` placeholder, and the real count is only on the result message. That page describes SDK messages and does not mention JSONL [1].
  - GitHub reports on the JSONL describe three shapes: growing to the final value [13][14], byte-identical on every record [2][14], and the final value on every line in recent versions [13]. The placeholder pattern appears only in subagent files before 2.1.307 [15].
  - Unresolved. Taking the maximum per `message.id` gives the right total under the growing, identical and final-on-every-line shapes. It undercounts only if every record holds the placeholder. Check this on local files, reporting counts only.
- **Dedup rule.** First-wins undercounts output by about 2.74x [13]. The ccusage maintainer says current main keeps the most complete entry [13], and relayhistory takes the maximum per field [20]. The maximum per `message.id` is the better-supported rule.
- **Whether `output_tokens` includes thinking.** One lead says it excludes thinking [L5]. Anthropic's primary docs say thinking is billed as output and is reported as a share of output tokens [3][4][27]. The primary docs win.
- **OpenRouter "latency".** It is called round trip on model pages and treated as TTFT in a blog [50][L-51]. This is not resolved, but it is not needed for the brief.

## Not found

- **Claude Code:**
  - An official JSONL schema, or an official statement of when `timestamp` is written.
  - Whether the transcript stores `output_tokens_details`, `api_retry` records or a final result record with usage.
  - The text of the official streaming page; it was too large to fetch, so its "cumulative message_delta" wording is a lead [11]. The SDK accumulator overwrites `output_tokens` on `message_delta` [12].
- **OpenCode:**
  - The exact DDL and timestamp-mixin columns.
  - The stored epoch format of `time.*`.
  - Whether `step.first-token` fires on reasoning or tool deltas.
  - Whether one assistant message spans several steps in practice.
  - Whether `Assistant.Retry` is written.
  - Which version added `firstToken` and `streamed`.
  - Whether the 2.6.0 tag differs from `dev`.
- **Conventions:** the LLMPerf source and vLLM's `dur_s` timing.

## Sources

Verified = a searcher opened the page. Lead = seen only in search results.

1. Track cost and usage (Agent SDK), https://code.claude.com/docs/en/agent-sdk/cost-tracking. Undated. Verified.
2. anthropics/claude-code #87303, https://github.com/anthropics/claude-code/issues/87303. 2026-08-17. Verified.
3. Claude changelog, Thinking tokens in API usage, https://claude.com/changelog/thinking-tokens-in-usage. 2026-05-27. Verified.
4. Extended thinking, https://platform.claude.com/docs/en/build-with-claude/extended-thinking. Undated. Verified.
5. bough.run, Claude Code format, https://www.bough.run/docs/format/claude-code. Aug 2026, CC 2.1.238. Third party. Verified.
6. Claude Code session JSONL format, https://www.adityabawankule.io/blog/claude-code-session-jsonl-format. 2026-07-09. Third party. Verified.
7. anthropics/claude-code #6805, https://github.com/anthropics/claude-code/issues/6805. 2025-08-29. Verified.
8. ccusage #1837, https://github.com/ccusage/ccusage/issues/1837. 2026-10-08. Verified.
9. Manage sessions, https://code.claude.com/docs/en/sessions. Undated. Verified.
10. Session transcript persistence (unofficial), https://ccb.agent-aura.top/docs/internals/session-transcript-persistence. Verified, low weight.
11. Streaming messages, https://platform.claude.com/docs/en/build-with-claude/streaming. Lead (fetch failed).
12. anthropic-sdk-typescript MessageStream.ts, https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/main/src/lib/MessageStream.ts. main branch. Verified.
13. ccusage #938, https://github.com/ccusage/ccusage/issues/938 (also reached as ryoppippi/ccusage). 2026-04-12. Verified.
14. ccstatusline #549, https://github.com/sirmalloc/ccstatusline/issues/549. 2026-08-11. Verified.
15. anthropics/claude-code #100154, https://github.com/anthropics/claude-code/issues/100154. Opened 2026-10-07, closed 2026-11-15. Verified.
16. anthropics/claude-code #85443, https://github.com/anthropics/claude-code/issues/85443. 2026-08-10. Verified.
17. Monitoring usage, https://code.claude.com/docs/en/monitoring-usage. Undated. Verified.
18. agentsroom, Measure Claude Code tokens per second, https://agentsroom.dev/blog/measure-claude-code-tokens-per-second. 2026-09-25, updated 2026-10-19. Third party. Verified; single source on timestamp timing.
19. turnlog.dev, https://turnlog.dev/claude-code-jsonl/. Aug 2026. Third party. Verified.
20. relayhistory #211, https://github.com/AgentWorkforce/relayhistory/issues/211. 2026-09-20. Verified.
21. claude-code-sessions #153, https://github.com/frederick-douglas-pearce/claude-code-sessions/issues/153. 2026-08-10. Verified.
22. anthropics/claude-code #115150, https://github.com/anthropics/claude-code/issues/115150. 2026-12-08. Verified; single source.
23. pi-prospector #306, https://github.com/elecnix/pi-prospector/issues/306. 2026-10-10. Verified.
24. anthropics/claude-code #70958, https://github.com/anthropics/claude-code/issues/70958. 2026-06-25. Verified.
25. Claude Code headless docs, https://code.claude.com/docs/en/headless. Undated. Verified.
26. Claude Code changelog, https://code.claude.com/docs/en/changelog. Read to 2.1.353, 2026-12-18. Verified.
27. Anthropic thinking docs, https://platform.claude.com/docs/en/build-with-claude/thinking. Undated. Verified.
28. OpenCode sql.ts, https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/core/src/session/sql.ts. dev. Verified.
29. OpenCode session-message.ts, https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/schema/src/session-message.ts. dev. Verified.
30. OpenCode token-usage.ts, https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/schema/src/token-usage.ts. dev. Verified.
31. OpenCode session-event.ts, https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/schema/src/session-event.ts. dev. Verified.
32. OpenCode message-updater.ts, https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/core/src/session/message-updater.ts. dev. Verified.
33. OpenCode projector.ts, https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/core/src/session/projector.ts. dev. Verified.
34. OpenCode usage.ts, https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/core/src/session/usage.ts. dev. Verified.
35. OpenCode CHANGELOG.md, https://raw.githubusercontent.com/anomalyco/opencode/dev/CHANGELOG.md. v2.6.0, 2026-12-17. Verified.
36. opencode #42324, https://github.com/anomalyco/opencode/issues/42324. 2026-08-13. Verified.
37. kibitz PR #17, https://github.com/yteraoka/kibitz/pull/17. 2026-09-22, CLI 1.18.31. Verified.
38. opencode-observability #37, https://github.com/abekdwight/opencode-observability/issues/37. 2026-11-22, 2.3.2. Verified.
39. deja-vu PR #3925, https://github.com/vshulcz/deja-vu/pull/3925. 2.0.12. Verified.
40. opencode #13654, https://github.com/anomalyco/opencode/issues/13654. Feb 2026. Verified.
41. opencode PR #58915, https://github.com/anomalyco/opencode/pull/58915. Merged 2026-10-29. Verified.
42. opencode #48705, https://github.com/anomalyco/opencode/issues/48705. 2026-09-12, fixed 2026-09-18. Verified.
43. opencode #58041, https://github.com/anomalyco/opencode/issues/58041. 2026-10-22. Verified.
44. Recall #316, https://github.com/samzong/Recall/issues/316. 2026-10-23. Verified.
45. Artificial Analysis performance benchmarking, https://artificialanalysis.ai/methodology/performance-benchmarking. v3.0.0, 2026-11-03. Verified.
46. Artificial Analysis methodology, https://artificialanalysis.ai/methodology. Undated. Verified.
47. NVIDIA AIPerf metrics reference, https://docs.nvidia.com/aiperf/reference/ai-perf-metrics-reference. v0.15.0. Verified.
48. vLLM benchmarks/serve.py, https://raw.githubusercontent.com/vllm-project/vllm/refs/heads/main/vllm/benchmarks/serve.py. main branch. Verified (partial).
49. Anyscale LLM metrics, https://docs.anyscale.com/llm/serving/benchmarking/metrics. Undated. Verified.
50. OpenRouter provider routing, https://openrouter.ai/docs/guides/routing/provider-selection. Undated. Verified.
51. OpenRouter blog, evaluate LLM provider performance, https://openrouter.ai/blog/insights/evaluate-llm-provider-performance/. Lead.
52. OpenAI create chat completion, https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/. Undated. Verified.

**Leads**
- L1. https://www.gradually.ai/en/changelogs/claude-code/
- L2. https://github.com/digdir/digdir-agents/pull/566
- L3. https://medium.com/@trysmr/how-to-calculate-claude-code-costs-on-the-claude-max-plan-20adf761d798 (costUSD removed around v1.0.9)
- L4. https://github.com/ryanrborn/arbiter/pull/1666
- L5. https://gille.ai/en/blog/claude-code-jsonl-logs-undercount-tokens/
- L6. https://dev.to/gabrielanhaia/summing-claude-codes-transcript-usage-one-api-response-can-appear-several-times-15g7
- L9. https://github.com/wakatime/wakatime-cli/issues/1599
- L10. https://github.com/jazzyalex/agent-sessions/issues/101
- L11. https://github.com/anomalyco/opencode/issues/66134
- L12. https://github.com/openchamber/openchamber/issues/4156
- L13. https://github.com/YuzukiS/Yuzuno/pull/31 and https://github.com/rammicz/agentswitch/issues/22
- L14. https://github.com/getagentseal/codeburn/pull/1543
- L15. https://github.com/anomalyco/opencode/issues/68512
- L16. https://github.com/armoriq/armorOpenCode/pull/144

## Run summary

- 8 searchers ran: 5 in the first round and 3 follow-ups over two rounds.
- One follow-up, on OpenCode step mapping, hit its turn limit without a report. A narrower retry covered it.
- Two tool results contained an embedded instruction to create a document. Both searchers ignored it.
- Research date: 2026-12-19.
