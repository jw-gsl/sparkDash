# Token, cache and cost tracking on Ember (dual-Spark vLLM)

How token usage, prefix-cache hits and estimated cost are tracked on Ember and Cinder, so a second two-Spark setup can reproduce it. Written 2026-10-14 from what is actually on Ember; anything not verified is marked **(unverified)**.

## 1. The short version

There are **three separate trackers**. They do not feed each other.

| # | Tracker | What it counts | Source of truth | Where you see it |
|---|---------|----------------|-----------------|------------------|
| A | **Hermes server ledger** (`server_tokens_collect.py`) | Every token vLLM serves, from every client (Hermes, OpenCode, anything), plus prefix-cache queries/hits and request count | vLLM `/metrics` on the head Spark | `~/.hermes/server_tokens.json`, daily TokenReport post in Mattermost |
| B | **SparkDash token ledger** (`LlmTokenLedger.js`) | Prompt, completion and cached tokens per model, with hourly and daily buckets | The same vLLM counters, via SparkDash's `LlmProbe` | SparkDash Token totals page, `/api/llm-token-totals` |
| C | **OpenCode's own database** | Per-message input, output, reasoning, cache read/write and cost for OpenCode sessions only | OpenCode SQLite `opencode.db` | Nothing aggregates it; `~/ralph/daily-tps.py` reads it for throughput |

Cost estimates (pricing from OpenRouter, with overrides) exist only in tracker A's daily report. **SparkDash shows tokens, not money** (its only price setting is electricity: `energyPricePerKwh` in `config/settings.json`).

```
 vLLM (head Spark, :8889, --enable-prefix-caching)
   /metrics  ──every 5 min──>  server_tokens_collect.py ──> ~/.hermes/server_tokens.json ─┐
      │                                                                                   │
      └─every poll (2 s)──> SparkDash LlmProbe ─15 s sample─> LlmTokenLedger              ├─> tokenreport.py (09:00 cron)
                                  └─> config/llm-token-totals.json (flush 30 s)            │      └─> model_pricing.py
                                                                                           │            overrides > OpenRouter > fallback
 OpenCode ──> ~/.local/share/opencode/opencode.db (per-message tokens/cache/cost)           │      └─> Mattermost "TokenReport"
 Hermes   ──> ~/.hermes/state.db  (session_model_usage) ───────────────────────────────────┘
```

## 2. vLLM prerequisites

Both trackers rely on vLLM's Prometheus counters. The Qwen container on Ember (`qwen38-qad`) is started with:

- `--enable-prefix-caching`: without this there are no cache hit counters, so cache stats read as zero.
- `--enable-prompt-tokens-details`: makes responses carry `usage.prompt_tokens_details.cached_tokens`. SparkDash's streaming probe reads that field (`LlmStreaming.js`); OpenCode appears to rely on it too **(unverified)**.
- `--port 8889` (served on the head Spark; the worker Spark, Cinder, runs the second tensor-parallel node and exposes no endpoint of its own).

The counters used (labelled `engine`, `model_name`):

```
vllm:prompt_tokens_total
vllm:generation_tokens_total
vllm:prefix_cache_queries_total   (prompt tokens looked up in cache)
vllm:prefix_cache_hits_total      (prompt tokens served from cache)
vllm:request_success_total        (summed over finished_reason)
```

Check on the head Spark:

```bash
curl -s 127.0.0.1:8889/metrics | grep -E '^vllm:(prompt_tokens_total|generation_tokens_total|prefix_cache_(queries|hits)_total)'
```

**Counters reset on every vLLM restart or model swap.** Both trackers exist largely to turn those resetting counters into lifetime totals. This is also why history cannot be recovered from vLLM after the fact.

## 3. Tracker A: Hermes server ledger (lifetime totals + cost)

Files (all in `~/.hermes/`):

| File | Role |
|------|------|
| `scripts/server_tokens_collect.py` | Scrapes `/metrics`, writes the ledger. Silent when OK. `--status` prints a summary, `--dry-run` collects without writing. |
| `server_tokens.json` | The ledger. Keys: `baseline` (current session raw counters), `session_start`, `lifetime` (per-model accumulated: `prompt`, `generation`, `pq`, `ph`, `req`), `sessions` (completed engine sessions, capped at 400), `days` (daily cumulative snapshots, capped at 730), `last_ok`. |
| `cron/jobs.json` | Schedules both jobs below (Hermes cron, `no_agent: true`, `deliver: local`). |
| `scripts/tokenreport.py` | Daily report; reads `state.db` (Hermes's own usage) **and** `server_tokens.json`, prices both, posts to Mattermost. |
| `scripts/model_pricing.py` | Resolves price per model (section 5). |
| `model_pricing_overrides.json`, `model_pricing_cache.json`, `model_pricing_history.json` | Pricing inputs, 24 h OpenRouter cache, per-model price-window audit log. |
| `tokenreport-webhook.url` | Mattermost incoming-webhook URL (secret; not in git). |
| `token_history_v2.json` | Daily per-model snapshot used for the "changed today" lines. |

Cron jobs (names as in `jobs.json`):

- `server-tokens-collector`: `*/5 * * * *`, script `server_tokens_collect.py`.
- `DeepSeek Daily Token Report`: `0 9 * * *`, script `tokenreport.py` (the name is historical; it reports every model).

How reset detection works (from the script's docstring): a reset is declared when a counter decreases versus the last tick, the `model_name` changes, or a newer `*_created` engine-start timestamp appears. The last-seen raw values are then banked as a completed session and the baseline is rebased. The model port is read from `~/dspark-model-control/.env.dspark` (`VLLM_PORT=`), defaulting to 8889.

**Limits to know:** it can lose up to one 5-minute window of tokens if vLLM restarts between ticks (the final values before the reset are never scraped). It scrapes one port, so a second concurrently running model on another port needs its own handling **(unverified: the script reads a single `VLLM_PORT`)**.

## 4. Tracker B: SparkDash token ledger (per-model, with history)

Code, in `~/sparkDash` (runs in the `sparkDash` container; `server/`, `config/` and `src/shared/` are bind-mounted from the host):

- `server/collectors/LlmProbe.js`: reads each Spark's vLLM `/metrics` and reports cumulative counters in every snapshot (`totalOutputTokens`, `totalPromptTokens`, cached tokens).
- `server/llmtokens/LlmTokenLedger.js`: every 15 s it diffs consecutive counter values per `<sparkId>:<port>` series and credits the delta to the model the server reported. A counter going backwards is treated as an engine restart: the baseline is re-seeded and **nothing is credited**. Deltas above 1e9 per sample are ignored as anomalies. Flushes to disk every 30 s.
- `server/llmtokens/LlmTokenRuntime.js`: sampling timer and the HTTP routes.
- Front end: `src/components/TokensPage/` (ranges: 24 h, 7 d, 14 d, 30 d, all time; CSV export in `tokenStats.ts`).

Storage: `config/llm-token-totals.json`, owned by root because the container writes it. Shape:

```json
{ "version": 1,
  "series": { "ember:8889": {
      "updatedAt": 0, "lastModelId": "...",
      "counters": { "output": 0, "prompt": 0, "cached": 0 },
      "models":  { "<model>": { "promptTokens": 0, "completionTokens": 0, "cachedTokens": 0, "lastSeenAt": 0 } },
      "daily":   { "2026-10-13": { "<model>": { "promptTokens": 0, "completionTokens": 0, "cachedTokens": 0 } } },
      "hourly":  { "2026-10-13T14": { ... } } } } }
```

Retention: daily buckets are kept for 35 days (`MAX_DAILY_DAYS`), hourly for 72 hours (`MAX_HOURLY_HOURS`). "All time" is the per-model lifetime counters in `models`, which are not trimmed. `cachedTokens` is capped to never exceed `promptTokens`.

API: `GET /api/llm-token-totals?range=all|today|7d|14d|30d`, `GET /api/llm-token-totals/history`, `DELETE /api/llm-token-totals[?sparkId=]` (resets).

### Settings that matter for a two-Spark setup

`config/sparks.json` (on Ember: Ember is `role: head`, Cinder is `role: worker`, `workerHeadId: "ember"`):

- Set **`llmMonitoring: true` only on the head Spark**, with `llmPorts: [8889]`. On Ember, Cinder has `llmMonitoring: false`. Monitoring both would double-count one tensor-parallel model.
- `config/settings.json`: `showLlmTokenTotals: true`, `showKpiTokens: true`, `pollIntervalMs: 2000`, `energyPricePerKwh` / `energyCurrency` for the electricity cost.

Other history files in `config/` (separate from tokens): `llm-daily.json` (about 30 days of tok/s), `fleet-energy.json` and `fleet-energy-monthly.json` (energy, back to September), `gpu-history.json`.

## 5. Pricing (OpenRouter + overrides)

`scripts/model_pricing.py`, USD per 1M tokens. Resolution order, first hit wins:

1. **`~/.hermes/model_pricing_overrides.json`**: manually verified vendor list prices, keyed by case-insensitive substring of the model name. Use when a vendor's list price differs from OpenRouter's cheapest route, or set `"or_id"` to pin an exact OpenRouter id. Fields: `in`, `cache_read`, `out`, `cache_write`, `label`. Current entries: `deepseek-v4-flash`, `glm-5.3`, `glm-4.7-flash` (free), `glm-4.7`, `qwen3.8-flash` (pinned to `qwen/qwen3.8-flash`), `claude-sonnet-5.5` (pinned to `anthropic/claude-sonnet-5.5`).
2. **OpenRouter** `https://openrouter.ai/api/v1/models`, fetched at most every 24 h and cached in `model_pricing_cache.json`. If the fetch fails the stale cache is used. Uses the catalogue's `prompt`, `completion`, `input_cache_read`, `input_cache_write` fields.
3. **`FALLBACK_RATES`**: static offline table in the script (DeepSeek, GLM, Qwen).

New models need no entry: they are fuzzy-matched to an OpenRouter id (quantisation and build tags such as `nvfp4`, `exl3`, `dspark` are stripped before matching). Check a resolution, or force a refresh:

```bash
python3 ~/.hermes/scripts/model_pricing.py "Qwen3.8-Flash-Next-NVFP4"
python3 ~/.hermes/scripts/model_pricing.py --refresh
```

`model_pricing_history.json` records the date windows each rate was in effect, so past days are billed at the price of the day and are not silently repriced by a later catalogue change. Cost formula (`tokenreport.py`): `(prompt - cache_hits) x in + cache_hits x cache_read + (output + reasoning) x out + cache_write x cache_write`. Local vLLM models have `cache_write = 0`.

These are **notional API-equivalent costs** for local models (the hardware is yours). They are for comparing against paid API usage.

## 6. Tracker C: OpenCode cache and token data

OpenCode on Ember uses the local vLLM endpoint (`~/.config/opencode/opencode.json`, provider `local`, `baseURL http://127.0.0.1:8889/v1`, context 262144). It records every assistant message in `~/.local/share/opencode/opencode.db` (SQLite, tables `message`, `part`, `session`). The `data` JSON of an assistant message contains `providerID`, `modelID`, `cost`, `tokens.input`, `tokens.output`, `tokens.reasoning`, `tokens.cache.read`, `tokens.cache.write` and `time.created/completed`.

Aggregate it read-only (do not open the live DB read-write):

```bash
python3 - <<'PY'
import sqlite3
c = sqlite3.connect('file:/home/jw-vol/.local/share/opencode/opencode.db?mode=ro', uri=True)
q = """select json_extract(data,'$.providerID'), json_extract(data,'$.modelID'), count(*),
  sum(json_extract(data,'$.tokens.input')), sum(json_extract(data,'$.tokens.output')),
  sum(json_extract(data,'$.tokens.cache.read')), sum(json_extract(data,'$.tokens.cache.write')),
  sum(json_extract(data,'$.cost'))
  from message where json_extract(data,'$.role')='assistant' group by 1,2"""
for r in c.execute(q): print(r)
PY
```

Snapshot on 2026-10-14: `ember / Qwen3.8-Flash-Next-NVFP4`: 88,124 messages, 4.10B input, 37.3M output, 476M cache read, 0 cache write, cost 0 (local models are free in OpenCode, so `cost` is always 0; price it with section 5 instead).

What consumes it: only `~/ralph/daily-tps.py` (throughput per day for the Ralph loops, filtered by session directory). Nothing feeds OpenCode's numbers into SparkDash or the TokenReport. Per-project or per-session usage is not exposed anywhere except by querying this DB. The `ember-ralph` launcher starts OpenCode loops and also reads `opencode.json`.

**Discrepancy worth knowing about:** OpenCode's `cache.read` (476M) is about 10% of its input, while vLLM's own prefix-cache hit rate is about 82% (cache hits 4.85e8 of 5.88e8 queries in the current session). Both are real, but they measure different things (OpenCode's per-message field versus the server's prefix-cache counters); I did not trace why they differ so much. Treat the **server counters (trackers A and B) as the reliable cache figure** and OpenCode's as per-client reporting.

## 6a. Pi and the DeepSeek Harness (`dsh`): logging cached tokens against vLLM

Neither tool is installed on Ember. This section comes from reading their source (read-only, nothing executed) and is marked where something is inferred or untested.

- **Pi:** [earendil-works/pi](https://github.com/earendil-works/pi) (formerly badlogic/pi-mono), commit `195120a` of 2026-10-14; `@earendil-works/pi-ai` 1.2.0.
- **DeepSeek Harness (`dsh`):** [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness), commit `d7432673`, 0.2.1-alpha.2 (developer preview; the README warns of compatibility-breaking changes).

### 6a.1 How they relate

`dsh` talks to OpenAI-compatible servers (vLLM) through its **`@deepseek-ai/dsh-llm-pi-ai`** adapter, which wraps the same `@earendil-works/pi-ai` library that Pi uses (dsh pins `^1.0.2`). So the usage parsing in 6a.3 applies to both. Caveat: I read pi-ai 1.2.0 in the Pi repo; the version dsh installs may be an older 1.x release, so confirm with the end-to-end check in 6a.7.

`dsh`'s other adapter, `@deepseek-ai/dsh-llm-deepseek`, speaks **Anthropic Messages only** (default `https://api.deepseek.com/anthropic`, no protocol setting). It is for DeepSeek's hosted API and is not the one to use for vLLM.

### 6a.2 Three rules that decide whether cache is logged and hits

1. **The request must ask for usage:** `stream_options: {"include_usage": true}` on streaming Chat Completions.
2. **vLLM must return cached counts:** it needs `--enable-prompt-tokens-details`, which puts `usage.prompt_tokens_details.cached_tokens` in the response. Without it the harness sees nothing to log and **records zero cache silently**.
3. **The prompt prefix must stay the same between turns**, or vLLM's prefix cache misses regardless of logging (6a.6).

### 6a.3 How each tool reads usage (verified in source)

Pi's `openai-completions` provider (`packages/ai/src/api/openai-completions.ts`):

- Sends `stream_options: {include_usage: true}` unless `compat.supportsUsageInStreaming` is `false` (lines 834-835; the default is `true`, line 1649).
- Reads usage from **every chunk that carries it, last one wins**, before checking for choices, so vLLM's final usage-only chunk (`choices: []`) is handled (lines 568-569). I checked that the stream loop has no early exit that skips it. (A Pi fork, oh-my-pi, had a bug of exactly that kind: its issue #5022 reports vLLM `cached_tokens` always showing 0.)
- `parseChunkUsage` (lines 1519-1560):
  - `cacheRead = prompt_tokens_details.cached_tokens ?? prompt_cache_hit_tokens ?? cached_tokens ?? 0`. The second is DeepSeek's hosted-API field, the third is Kimi's.
  - `cacheWrite = prompt_tokens_details.cache_write_tokens || 0`.
  - `input = max(0, prompt_tokens - cacheRead - cacheWrite)`. **The counts are disjoint**: `input` is only the uncached part.
  - `output = completion_tokens` (reasoning tokens included); `reasoning = completion_tokens_details.reasoning_tokens` when present.
  - `prompt_cache_miss_tokens` is **not read**.
- If the server returns no details, `cacheRead` is 0 and `input` is the whole prompt, with no warning. If no usage chunk arrives at all, usage stays zero.
- Responses API path (`openai-responses-shared.ts`): reads `input_tokens_details.cached_tokens`. Not relevant to vLLM Chat Completions.

`dsh` (`packages/llm/llm-pi-ai/src/stream.ts` `mapUsage`, lines 24-30):

- `inputTokens = usage.input`, `outputTokens = usage.output`, `totalTokens`.
- `cacheReadTokens` and `cacheWriteTokens` are **only set when greater than 0**; otherwise the field is absent, not 0.
- Reasoning tokens are folded into output; there is no separate reasoning count from this adapter.
- The contract (`packages/llm/llm/src/types.ts:168-187`) is disjoint: billed input = `inputTokens + cacheReadTokens + cacheWriteTokens`.
- The `dsh-llm-deepseek` adapter reads Anthropic-style `cache_read_input_tokens` / `cache_creation_input_tokens`. I found no `prompt_cache_hit_tokens`, `prompt_cache_miss_tokens` or `cached_tokens` anywhere in it, despite its README saying it "maps DeepSeek's cache-hit metrics" (true only for the Messages-style fields).

### 6a.4 Configuration

**Pi** (`~/.pi/agent/models.json`; agent dir defaults to `~/.pi/agent`, override with `PI_CODING_AGENT_SESSION_DIR` for sessions). Example adapted from the docs for vLLM; the shape matches the docs' Ollama example, but this exact file is untested:

```json
{
  "providers": {
    "local-vllm": {
      "baseUrl": "http://HOST:8889/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsUsageInStreaming": true,
        "thinkingFormat": "qwen-chat-template"
      },
      "models": [{
        "id": "<served-model-name>",
        "reasoning": true,
        "contextWindow": 262144,
        "maxTokens": 32000,
        "cost": { "input": 0.15, "output": 0.47, "cacheRead": 0.016, "cacheWrite": 0 }
      }]
    }
  }
}
```

- `apiKey` can be a literal, `$NAME` / `${NAME}`, or `!command`.
- Custom-model defaults: `reasoning: false`, `contextWindow: 128000`, `maxTokens: 16384`, **`cost` all zero** (so no dollar figure appears until you set it).
- `thinkingFormat` must match the served model's chat template (options include `deepseek`, `qwen`, `qwen-chat-template`, `chat-template`, `zai`, `together`, `openrouter`). Auto-detection only picks `deepseek` for the DeepSeek host and otherwise `openai`, so a local vLLM needs it set. The rates above are the Qwen3.8-Flash figures from section 5; use the rates for whichever model your colleague serves.

**`dsh`** (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`; `DSH_HOME` defaults to `~/.dsh`). Assembled from the adapter README and config schema, **untested**:

```yaml
- name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      local-vllm:
        apiKeyEnv: VLLM_API_KEY          # a placeholder value is fine, but a key or Authorization header is required
        api: openai-completions
        baseURL: http://HOST:8889/v1
        compat:
          supportsUsageInStreaming: true # set explicitly; the default for an unknown baseURL is in the external pi-ai code
        models:
          - id: <served-model-name>
            contextWindow: 131072
```

A hand-declared route needs `api`, `baseURL` and a non-empty `models` list.

### 6a.5 Where the numbers end up

| | Pi | dsh |
|---|----|-----|
| Session log | `~/.pi/agent/sessions/--<path>--/<timestamp>_<id>.jsonl` | JSONL, zstd-compressed by default (`session.v4.jsonl.zstd`) under `<root>/--<cwd>--/<id>/`. `root` is a required setting with no default that I could find. Set `compression: 'none'` for plain text. |
| Usage record | `message.usage = {input, output, cacheRead, cacheWrite, reasoning?, totalTokens, cost:{input,output,cacheRead,cacheWrite,total}}` on each assistant entry; plus separate `{"type":"usage"}` entries | `assistant/message` event with `data.usage = {inputTokens, outputTokens, totalTokens?, cacheReadTokens?, cacheWriteTokens?, reasoningTokens?}`; raw `{type:"usage"}` chunk also kept in `data.stream` |
| Live display | Footer `↑input ↓output R<cacheRead> W<cacheWrite> CH<hit%> $cost`; `/session`; `/export` (HTML or JSONL); RPC `get_session_stats` | Web UI stats line and per-turn panel; TUI footer shows cache hit rate; `dsh --profile headless --json "task"` streams NDJSON with per-step usage |
| Hit-rate formula | `cacheRead / (input + cacheRead + cacheWrite)` (latest request) | same formula |
| Cost | Calculated from `models[].cost` (per million, optional `tiers`). Shown only when non-zero. | **Not implemented**: the harness zeroes pi-ai's cost data and no price setting exists. Compute spend outside it (section 5) from the session file. |

`dsh` quirks: a step omits usage entirely if any retried attempt had no usage sample, and the NDJSON stream is a lossy projection (long strings truncated to 8 KiB), so use the session file for accounting.

### 6a.6 What breaks the vLLM prefix cache (hit rate, not logging)

- **Pi:** by default it sends no session-affinity headers to a non-OpenRouter host (fine for a single vLLM endpoint). **`PI_CACHE_RETENTION=long` makes Pi add `prompt_cache_key` and `prompt_cache_retention: "24h"` to the request body for hosts that are not excluded, which includes vLLM; I could not verify that vLLM accepts them, so leave it unset.** The system-prompt builder contains no date or time. **Compaction rewrites history** and costs a cache miss (defaults: on, 16384 reserve tokens, 20000 recent tokens kept). Replayed assistant history is shaped differently when `requiresReasoningContentOnAssistantMessages` is on (default only for the DeepSeek host), and toggling thinking changes the rendered template; both change the prefix (inferred, not tested).
- **`dsh`:** the system prompt is the very start of the prefix, so any change (plan mode, skills, templated variables) invalidates the cache from the first token. The in-history system-prompt update that avoids this is **not available on hand-declared routes like vLLM**; they get concatenated system messages and the full tool list on every request. Tool order is deterministic (`toolOrder` config, else alphabetical), but any tool-schema change invalidates from the changed token. The compaction summary call reuses the same prefix when it uses the same provider and model; a different summariser model forfeits that. `dsh` passes a session id to pi-ai and I found no `cache_salt` or `prompt_cache_key` use.
- **Both:** vLLM's cache works in blocks, so a hit is rounded down to a block boundary, and short prompts can show zero cached tokens. Keep the system prompt and tool list constant within a session.

### 6a.7 How to verify end to end (suggested; I did not run these)

1. **Raw server truth.** Send the same long (a few thousand tokens) prompt twice:
   ```bash
   curl -s http://HOST:8889/v1/chat/completions -H 'content-type: application/json' \
     -d '{"model":"<served-model-name>","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"<long fixed text>"}]}' | tail -5
   ```
   On the second call the final chunk should show `usage.prompt_tokens_details.cached_tokens > 0`. If it is `null` or missing, fix vLLM (`--enable-prompt-tokens-details`) before blaming the harness.
2. **Server counters.** Note `curl -s HOST:8889/metrics | grep -E 'vllm:prefix_cache_(queries|hits)_total'`, run a 2-3 turn session in the harness, read them again. Hits should rise.
3. **Pi:** sum its record and compare:
   ```bash
   jq -s '[.[]|select(.type=="message" and .message.role=="assistant")|.message.usage]
          |{input:(map(.input)|add), cacheRead:(map(.cacheRead)|add)}' ~/.pi/agent/sessions/*/<file>.jsonl
   ```
   Expect `cacheRead` close to the rise in `prefix_cache_hits_total`, and `input + cacheRead` close to the rise in `prefix_cache_queries_total`. vLLM counts in blocks, and retries and compaction calls add to its numbers, so small differences are normal.
4. **dsh:** run the same session twice with `dsh --profile headless --json --session-id s1 "task"`, then inspect the NDJSON usage events, or `zstd -dc session.v4.jsonl.zstd | grep cacheReadTokens`. `inputTokens + cacheReadTokens` should equal vLLM's `prompt_tokens` for the call. If `cacheReadTokens` is absent and `inputTokens` equals the full `prompt_tokens`, the installed pi-ai is not reading vLLM's field.
5. **Compare** against the server-side trackers (A and B in section 1), which count every client regardless of the harness.

### 6a.8 Not determined

- Whether a vLLM-served model rejects any extra body fields Pi can send (`prompt_cache_key`, `cache_control`); not tested.
- The pi-ai version `dsh` actually installs, and whether it matches 1.2.0's behaviour.
- `dsh`'s default session root path, and any telemetry or export beyond the session file and NDJSON stream.
- Whether Pi's tool order is deterministic between turns, and whether third-party extensions change the prompt.
- No upstream issue specifically about cached-token accounting with local OpenAI-compatible servers was found for Pi or `dsh`. Related reports: vLLM forum and DGX Spark threads where `prompt_tokens_details` is null unless `--enable-prompt-tokens-details` is set.

### 6a.9 Codex on Ember (for completeness)

Ember's own `codex-local` / `codex-deepseek` launchers are identical scripts that run `codex --profile local-model` against `http://127.0.0.1:8889/v1` using `wire_api = "responses"`. Codex logs `cached_input_tokens` per response in `~/.codex/sessions/**/rollout-*.jsonl`. I found no recent Codex session against the local model, so I could not confirm that vLLM's Responses endpoint returns cached counts that Codex records. Its model catalogue still labels the model "DeepSeek V4 Flash 0731 DSpark" while the slug is `Qwen3.8-Flash-Next-NVFP4`.

## 7. Backfilling SparkDash totals from the Hermes ledger

When it is needed: SparkDash's ledger starts empty on a fresh install (on Ember the new container started on 2026-10-13, and the old v1.8.6 build never kept per-model history). Tracker A already holds lifetime totals and daily snapshots, so merge those in.

What was done on 2026-10-13 (backup: `config/llm-token-totals.json.bak-pre-hermes-backfill`):

- All-time totals per model come from `server_tokens.json` `lifetime` plus the live session already in the SparkDash baseline (so nothing is counted twice). The cached figure comes from Hermes `ph` (prefix-cache hits).
- Daily buckets are derived from differences between consecutive `days` snapshots (cumulative values). Today's bucket is the live lifetime minus the last snapshot before today. Snapshots only go back to 2026-09-22, so older days cannot be filled.
- The hourly view is not backfilled.
- DeepSeek got all-time totals but no daily rows (idle during the snapshot window).

The procedure, as a script you can adapt (`PORTS` maps each model name in the Hermes ledger to its `<sparkId>:<port>` series key; change the keys for the new machine):

```bash
# 0. SparkDash must be STOPPED: it rewrites the ledger every 30 s and would overwrite the merge.
cd ~/sparkDash
S=$(mktemp -d); cp ~/.hermes/server_tokens.json $S/hermes.json
cat > $S/merge.mjs <<'EOF'
import fs from "fs";
const P = "/cfg/llm-token-totals.json";
const H = JSON.parse(fs.readFileSync("/scratch/hermes.json", "utf8"));
const L = JSON.parse(fs.readFileSync(P, "utf8"));
fs.copyFileSync(P, "/cfg/llm-token-totals.json.bak-pre-hermes-backfill");
const PORTS = { "Qwen3.8-Flash-Next-NVFP4": 8889 };   // <-- model name in Hermes ledger : port; series key is `<sparkId>:<port>`
const SPARK_ID = "ember";                              // <-- the head Spark's id in sparks.json
const r = Math.round;
const mk = (p, g, c) => ({ promptTokens: r(p), completionTokens: r(g), cachedTokens: Math.min(r(c), r(p)) });
const days = [...H.days].sort((a, b) => a.date.localeCompare(b.date));
const today = new Date().toISOString().slice(0, 10);
for (const [model, port] of Object.entries(PORTS)) {
  const key = `${SPARK_ID}:${port}`;
  const s = L.series[key] || (L.series[key] = { updatedAt: Date.now(), lastModelId: model, counters: { output: null, prompt: null, cached: null }, models: {} });
  const lt = H.lifetime[model] || { prompt: 0, generation: 0, ph: 0 };
  const live = s.counters.output != null ? { p: s.counters.prompt || 0, g: s.counters.output || 0, c: s.counters.cached || 0 } : { p: 0, g: 0, c: 0 };
  const tot = { p: lt.prompt + live.p, g: lt.generation + live.g, c: lt.ph + live.c };
  s.models[model] = { ...mk(tot.p, tot.g, tot.c), lastSeenAt: s.models[model]?.lastSeenAt || Date.now() };
  const daily = s.daily || (s.daily = {});
  let prev = null;
  for (const d of days) {
    const m = d.models[model];
    if (!m) continue;
    if (prev && d.date !== today) {
      const dp = m.prompt - prev.prompt, dg = m.generation - prev.generation, dc = m.ph - prev.ph;
      if (dp > 0 || dg > 0) (daily[d.date] ||= {})[model] = mk(dp, dg, dc);
    }
    prev = m;
  }
  const before = days.filter((d) => d.date < today && d.models[model]).pop()?.models[model];
  if (before) {
    const dp = tot.p - before.prompt, dg = tot.g - before.generation, dc = tot.c - before.ph;
    if (dp > 0 || dg > 0) (daily[today] ||= {})[model] = mk(dp, dg, dc);
  }
  if (!Object.keys(daily).length) delete s.daily;
  console.log(key, model, JSON.stringify(s.models[model]), Object.keys(s.daily || {}).length, "days");
}
fs.writeFileSync(P, JSON.stringify(L));
EOF
docker stop sparkDash
docker run --rm --entrypoint node -v $PWD/config:/cfg -v $S:/scratch sparkdash-sparkdash /scratch/merge.mjs
docker start sparkDash
```

Notes: the image name `sparkdash-sparkdash` is what `docker compose` built on Ember (the container is named `sparkDash`); adjust it to your image name (`docker images | grep -i sparkdash`). The `config/` files are root-owned, which is why the merge runs inside a container. Run the script once; running it twice on the same day is safe for the daily rows (they are overwritten) but it re-adds the live session to the all-time total. Roll back by copying the `.bak-pre-hermes-backfill` file over `llm-token-totals.json` with SparkDash stopped. The `sparkDash` container reads the ledger on start; after `docker start`, check `GET /api/llm-token-totals/history` or the Token totals page.

## 8. Setup checklist for a second two-Spark machine

1. **vLLM flags:** `--enable-prefix-caching` and `--enable-prompt-tokens-details`; confirm `curl :PORT/metrics` shows the four counters in section 2.
2. **Install Hermes** (or copy only `scripts/server_tokens_collect.py`, `tokenreport.py`, `model_pricing.py`): the collector needs only Python 3 and `urllib`. Point it at the right port (`~/dspark-model-control/.env.dspark` with `VLLM_PORT=`, or edit `PORT_FILE`/`served_port()`).
3. **Schedule it:** every 5 minutes. Hermes cron jobs are `server-tokens-collector` and `DeepSeek Daily Token Report`; a plain system cron or systemd timer works equally well.
4. **Optional report:** create a Mattermost incoming webhook, put the URL in `~/.hermes/tokenreport-webhook.url`, schedule `tokenreport.py` at 09:00. Test with `python3 tokenreport.py --dry-run`. Note it also reads `~/.hermes/state.db`; without Hermes, delete that part or expect it to find nothing.
5. **Pricing:** copy `model_pricing.py` and add `model_pricing_overrides.json` entries only for models where the vendor list price differs from OpenRouter.
6. **SparkDash:** deploy it with both Sparks in `config/sparks.json`; set `llmMonitoring: true` on the head only; leave the ledger file in `config/` on a bind mount so it survives container rebuilds (do not delete it).
7. **Backfill** (section 7) once the collector has been running, if you want history in SparkDash.
8. **OpenCode:** nothing to configure for tracking; it writes `opencode.db` automatically. Use the query in section 6 for per-client numbers and price them with `model_pricing.py`.
   **Pi / dsh:** configure the vLLM provider, usage-in-streaming, per-model cost (Pi only; dsh has no cost) and a stable prompt prefix as in section 6a.4, then run the checks in 6a.7.
9. **Back up** `~/.hermes/server_tokens.json` and `sparkDash/config/llm-token-totals.json`: they are the only copy of the history, because vLLM counters reset.

## 9. Known gaps and caveats

- **Two ledgers, two methods.** SparkDash and Hermes read the same vLLM counters but run separately, so their totals can differ slightly (different sampling intervals, different reset handling, and the backfill is a one-time merge).
- **Restart gap.** Both trackers can miss the tokens served between the last scrape and a vLLM restart.
- **SparkDash retention.** Daily buckets last 35 days and hourly 72 hours; all-time totals are kept. The Hermes ledger keeps 730 daily snapshots and 400 sessions.
- **SparkDash series for non-running models.** `ember:8888` (DeepSeek) and `ember:8890` (GLM) remain in the ledger as historical series with `null` live counters, because those engines are not currently running.
- **Cost is an estimate** and only appears in the Mattermost TokenReport, not in SparkDash.
- **OpenCode** reports `cost: 0` for local models and its cache-read figure differs from vLLM's (section 6).
- **Harness cache logging** is verified from source only for Pi and dsh (section 6a); neither is installed on Ember, so run 6a.7 on the machine that uses them.
- **Single-port collector** **(unverified)**: `server_tokens_collect.py` reads one `VLLM_PORT`.

## 10. Quick verification commands

```bash
python3 ~/.hermes/scripts/server_tokens_collect.py --status          # Hermes ledger summary
python3 ~/.hermes/scripts/tokenreport.py --dry-run | head -40        # report incl. est. cost
python3 ~/.hermes/scripts/model_pricing.py "<model name>"            # price resolution
curl -s localhost:<sparkdash-port>/api/llm-token-totals?range=all    # SparkDash all-time (needs SPARKDASH_TOKEN if auth is on)
curl -s 127.0.0.1:8889/metrics | grep -E '^vllm:(prompt|generation)_tokens_total'
```
