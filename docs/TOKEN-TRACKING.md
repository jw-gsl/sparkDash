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

## 6a. Other harnesses: Pi and the Codex "DeepSeek" harness

Rule for any harness: the **server-side trackers (A and B) already count every client**, so cached tokens are captured as long as vLLM has the section 2 flags. A harness only needs configuring if you want *its own* stats (per-session cache, cost) to be right, or if you want the cache to actually hit. Three things decide that, for every harness:

1. **The request must ask for usage.** On streaming Chat Completions that means `stream_options: {"include_usage": true}`; otherwise vLLM returns no usage block and the harness logs zeros.
2. **vLLM must report cached tokens in that usage block**: `--enable-prompt-tokens-details` gives `usage.prompt_tokens_details.cached_tokens` (Chat Completions). For the Responses API the equivalent field is `input_tokens_details.cached_tokens` **(unverified on this vLLM build)**.
3. **The prompt prefix must be stable between turns**, or the prefix cache misses regardless of logging: no timestamps or random ids in the system prompt, tool definitions in a fixed order, history only appended to.

### Pi (not installed on Ember, so the following comes from Pi's documentation, not from testing here)

Source: [Pi `models.md`, v0.83.0](https://app.unpkg.com/@earendil-works/pi-coding-agent@0.83.0/files/docs/models.md). Pi reads custom providers from `~/.pi/agent/models.json`; vLLM is listed as supported through the `openai-completions` API type. Settings relevant to token and cache logging:

| Setting | Why it matters |
|---------|----------------|
| `compat.supportsUsageInStreaming` | Default `true`; Pi then sends `stream_options: {include_usage: true}`. Leave it `true` for vLLM. If it is set to `false`, no usage comes back and Pi logs no tokens. |
| `compat.supportsDeveloperRole: false` | Recommended for vLLM so the system prompt is sent as a `system` message. |
| `compat.thinkingFormat` | Pick the format matching the served model (docs list `deepseek`, `qwen`, `chat-template`, `qwen-chat-template`, among others). A wrong format changes the request and can change the prompt, which affects cache hits. |
| `compat.sessionAffinityFormat` | Optional session-affinity headers for `openai-completions`; useful if requests are routed through a proxy or load balancer in front of vLLM. Not needed for a single vLLM endpoint. |
| `models[].cost` `{input, output, cacheRead, cacheWrite}` | Per-million-token rates. **Defaults to all zeros**, so Pi shows $0 for local models until you set them. Copy the rates from `model_pricing.py` (section 5). |
| `models[].contextWindow`, `maxTokens` | Match the server (`--max-model-len`, 262144 on Ember). |

Starting point for the second machine (head Spark's endpoint, adjust the id to the served model name):

```json
{
  "providers": {
    "local-dspark": {
      "baseUrl": "http://127.0.0.1:8889/v1",
      "api": "openai-completions",
      "apiKey": "<the vLLM key>",
      "compat": { "supportsDeveloperRole": false, "supportsUsageInStreaming": true },
      "models": [{
        "id": "Qwen3.8-Flash-Next-NVFP4",
        "contextWindow": 262144,
        "maxTokens": 32000,
        "cost": { "input": 0.15, "output": 0.47, "cacheRead": 0.016, "cacheWrite": 0 }
      }]
    }
  }
}
```

Check the exact top-level key names against the docs for the installed Pi version; the rates above are the Qwen3.8-Flash figures from `model_pricing_overrides.json`.

**Not confirmed:** whether Pi fills its `cacheRead` stat from vLLM's `prompt_tokens_details.cached_tokens`, and where Pi stores its session logs. I found nothing that says either way. Verify after installing (see "How to verify a harness" below).

### Codex "DeepSeek" harness (on Ember)

What exists on Ember (verified):

- Launchers `~/.local/bin/codex-local` and `~/.local/bin/codex-deepseek` are **identical**: they export `VLLM_API_KEY` from `~/.dspark_api_key` and run `codex --profile local-model`. The `deepseek` name is historical; it uses whichever model is served.
- `~/.codex/local-model.config.toml` and `deepseek.config.toml` are identical: provider `local-dspark`, `base_url = http://127.0.0.1:8889/v1`, **`wire_api = "responses"`** (the OpenAI Responses API, not Chat Completions), `model_context_window = 262144`, `model_reasoning_effort = "low"`, and `model_catalog_json = ~/.codex/local-models.json`.
- `~/.codex/local-models.json` still labels the model "DeepSeek V4 Flash 0731 DSpark" while the slug is `Qwen3.8-Flash-Next-NVFP4`. Cosmetic, but anything keyed on the display name will be wrong.
- Codex writes one `token_usage_record` per response into `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, with `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`. (Seen in a 26 Sep session on an OpenAI model.)

What is **not** confirmed: I found no recent Codex session against the local vLLM model, so I could not confirm that vLLM's Responses endpoint returns cached-token counts that Codex records. To check it:

```bash
codex-local exec "reply with the word ok"      # run twice with the same long prompt
f=$(ls -t ~/.codex/sessions/*/*/*/*.jsonl | head -1)
grep token_usage_record "$f" | python3 -c "import sys,json;[print(json.loads(l)['payload']['usage']) for l in sys.stdin]"
```

If `cached_input_tokens` stays 0 on the second run while vLLM's `prefix_cache_hits_total` rises, the server is caching but the Responses usage block is not carrying the count. The server counters (trackers A and B) are still correct in that case.

DeepSeek's own hosted API reports cache hits as `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` in `usage` (from my knowledge of that API, not verified here). Local vLLM does not emit those; it uses the OpenAI-style `prompt_tokens_details.cached_tokens`. A harness written for the hosted DeepSeek API, or a proxy that normalises its fields, will read zero cache hits from vLLM unless it also understands the OpenAI-style field.

### How to verify a harness is logging cache correctly

1. Note the server counters: `curl -s 127.0.0.1:8889/metrics | grep -E '^vllm:prefix_cache_(queries|hits)_total'`.
2. In the harness, send the same long prompt (a few thousand tokens) twice in the same session.
3. Re-read the server counters: hits should rise by roughly the prompt length on the second request.
4. Compare with what the harness reports for that request (Pi's cache-read figure, Codex's `cached_input_tokens`, OpenCode's `tokens.cache.read`). If the server rose and the harness did not, the harness is not reading the usage field (flags 1 or 2 above). If neither rose, the prefix is not stable (flag 3).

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
   **Pi / Codex:** set `supportsUsageInStreaming`, per-model `cost` rates and a stable prompt prefix as in section 6a, then run its "How to verify a harness" check.
9. **Back up** `~/.hermes/server_tokens.json` and `sparkDash/config/llm-token-totals.json`: they are the only copy of the history, because vLLM counters reset.

## 9. Known gaps and caveats

- **Two ledgers, two methods.** SparkDash and Hermes read the same vLLM counters but run separately, so their totals can differ slightly (different sampling intervals, different reset handling, and the backfill is a one-time merge).
- **Restart gap.** Both trackers can miss the tokens served between the last scrape and a vLLM restart.
- **SparkDash retention.** Daily buckets last 35 days and hourly 72 hours; all-time totals are kept. The Hermes ledger keeps 730 daily snapshots and 400 sessions.
- **SparkDash series for non-running models.** `ember:8888` (DeepSeek) and `ember:8890` (GLM) remain in the ledger as historical series with `null` live counters, because those engines are not currently running.
- **Cost is an estimate** and only appears in the Mattermost TokenReport, not in SparkDash.
- **OpenCode** reports `cost: 0` for local models and its cache-read figure differs from vLLM's (section 6).
- **Single-port collector** **(unverified)**: `server_tokens_collect.py` reads one `VLLM_PORT`.

## 10. Quick verification commands

```bash
python3 ~/.hermes/scripts/server_tokens_collect.py --status          # Hermes ledger summary
python3 ~/.hermes/scripts/tokenreport.py --dry-run | head -40        # report incl. est. cost
python3 ~/.hermes/scripts/model_pricing.py "<model name>"            # price resolution
curl -s localhost:<sparkdash-port>/api/llm-token-totals?range=all    # SparkDash all-time (needs SPARKDASH_TOKEN if auth is on)
curl -s 127.0.0.1:8889/metrics | grep -E '^vllm:(prompt|generation)_tokens_total'
```
