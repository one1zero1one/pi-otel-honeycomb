# pi-otel-honeycomb

OpenTelemetry tracing for [pi-coding-agent](https://github.com/earendil-works/pi-mono) →
[Honeycomb](https://honeycomb.io). **Single file, zero dependencies beyond Node.js and
pi's extension API.** Emits OTel GenAI semantic-convention spans, correlates subagent
processes into the same trace, and exports child spans directly to the backend (no
file-handoff race).

## What you get in Honeycomb

```
agent_loop (root)                          gen_ai.operation.name=invoke_agent
├─ llm_turn × N                            gen_ai.operation.name=chat
│  ├─ <tool_name>                          gen_ai.operation.name=execute_tool
│  └─ subagent                             gen_ai.tool.name=subagent
│     └─ agent_loop (nested!)              from the subagent's own process
│        ├─ llm_turn × M
│        │  └─ <tool_name>
│        └─ ...
```
<img width="1276" height="920" alt="image" src="https://github.com/user-attachments/assets/821c29d3-4078-4719-a403-ded475e8ca6f" />


Attributes follow [OTel GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
(`gen_ai.*`) plus parallel `agent.*` names so worker-style SDK queries keep working.

## Install

Install it as a pi package from GitHub. From your project dir:

```bash
pi install -l git:github.com/one1zero1one/pi-otel-honeycomb
```

This adds the package to `.pi/settings.json`:

```json
{
  "packages": ["git:github.com/one1zero1one/pi-otel-honeycomb"]
}
```

The package is not on npm.

Or drop the file directly into `.pi/extensions/` (single-file install — no npm needed):

```bash
curl -o .pi/extensions/honeycomb-tracing.ts \
  https://raw.githubusercontent.com/one1zero1one/pi-otel-honeycomb/main/honeycomb-tracing.ts
```

## Configure

Set these env vars before running pi:

| Variable | Required | Default | Notes |
|---|---|---|---|
| `HONEYCOMB_API_KEY` | yes | — | Your Honeycomb ingest key. |
| `HONEYCOMB_ENDPOINT` | no | `https://api.honeycomb.io/v1/traces` | Use `https://api.eu1.honeycomb.io/v1/traces` for EU. |
| `HONEYCOMB_DATASET` | no | `pi` | The dataset name spans land in. |

That's it. Start pi, run a session, traces appear in Honeycomb within a second.

## Why a custom extension and not the OTel SDK?

Pi is intentionally minimal. So is this:

- **No `@opentelemetry/*` SDK dependency.** OTLP/HTTP JSON payloads built by hand and `fetch()`d to Honeycomb. ~50 LOC of OTLP encoding. Trade-off: no `BatchSpanProcessor`, no resource detectors, no propagation libs — but also no 8 MB of `node_modules` to maintain.
- **One trace across parent + subagent processes.** When pi spawns a subagent, the child's spans get nested under the parent's subagent tool span via standard W3C `parent_span_id` linkage — exactly what OTel recommends for synchronous, single-parent, trusted-boundary calls ([spec](https://opentelemetry.io/docs/specs/otel/overview/)).
- **Honeycomb-direct.** POSTs OTLP/HTTP straight to `api.honeycomb.io/v1/traces` with the `x-honeycomb-team` header. Simpler for a single-machine setup; if you want durability and retries, run a local [OTel Collector](https://opentelemetry.io/docs/collector/) with `file_storage` and point `HONEYCOMB_ENDPOINT` at it.

## The subagent linking mechanism (`PI_TRACEPARENT`)

When the parent's LLM dispatches a subagent, the extension:

1. **`tool_execution_start` (parent):** sets `process.env.PI_TRACEPARENT = "00-<traceId>-<spanId>-01"`. The W3C traceparent format under a custom env-var name to avoid inheriting stale ambient `TRACEPARENT` values from the shell.
2. **`session_start` (child):** reads `PI_TRACEPARENT`, parses it, stores as `inheritedContext`.
3. **`before_agent_start` (child):** inherits the parent's trace ID; its `agent_loop` span sets `parent_span_id` to the parent's subagent tool span.
4. **`agent_end` (child):** POSTs its own spans directly to Honeycomb via OTLP/HTTP. Awaits the response so pi's hook system holds the process open until export completes.
5. **`tool_execution_end` (parent):** clears `PI_TRACEPARENT`. Nothing else — the child already exported.
6. **`agent_end` (root parent):** flushes its own spans (just parent-process spans; the child sent its own).

Both flushes share the same `traceId`. **Honeycomb stitches the unified trace
server-side** via `parent_span_id`. This is the mainstream pattern across
[Claude Code Agent SDK](https://code.claude.com/docs/en/agent-sdk/observability),
[Datadog LLM Observability](https://docs.datadoghq.com/llm_observability/instrumentation/sdk/),
[OpenAI Agents SDK](https://openai.github.io/openai-agents-python/tracing/),
[OpenInference / Phoenix](https://github.com/Arize-ai/openinference/blob/main/spec/semantic_conventions.md),
and [Traceloop OpenLLMetry](https://www.traceloop.com/docs/openllmetry/contributing/semantic-conventions).

## Compatibility — tested subagent packages

The subagent linking mechanism above assumes **subprocess-isolated subagents** —
each child runs in its own Node process, inherits `PI_TRACEPARENT` from the
parent's env, and re-runs `session_start` on its own. Not every pi subagent
package follows that model.

| Package | Tool name | Process model | Trace correlation |
|---|---|---|---|
| [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) (nicobailon) | `subagent` | Subprocess | Verified — parent and child stitch into one trace via `parent_span_id`. |
| [`@tintinweb/pi-subagents`](https://www.npmjs.com/package/@tintinweb/pi-subagents) | `Agent` | In-process | **Not correlated.** Subagent spans land in Honeycomb but as separate root traces. |

The in-process case is a known limitation, not a bug in either package — the
extension's `PI_TRACEPARENT` propagation needs a forked child to read it, and
the tool-name check on `"subagent"` doesn't match `"Agent"`. Tracking issue and
design notes: [#1 — Trace correlation for in-process subagent packages](https://github.com/one1zero1one/pi-otel-honeycomb/issues/1).

## Bounded export flush — known limitation

A child process that's `SIGKILL`'d mid-fetch loses in-flight spans. This is the same
failure class Anthropic's own Agent SDK documents as inherent: *"On a clean process
exit it attempts to flush pending data, but the flush is bounded by a short timeout,
so spans can still be dropped"* ([source](https://code.claude.com/docs/en/agent-sdk/observability)).

Mitigations (not yet adopted in this extension — PRs welcome):

- **Atomic exit handlers** — `SIGTERM` / `SIGINT` / `SIGHUP` / `uncaughtException` / `unhandledRejection` all calling the same idempotent flush.
- **Local OTel Collector with persistent disk queue** — `file_storage` extension + `sending_queue`. Child POSTs to `localhost:4318` (sub-ms), Collector owns durability and retries to Honeycomb. Reference: [OTel Collector resiliency](https://opentelemetry.io/docs/collector/resiliency/).

## Schema reference

Attributes emitted on each span (the authoritative list is the source file itself).

**Resource attributes** (attached to every span batch):
- `service.name=pi`
- `user.email`, `user.name` — from `git config --global` if available
- `host.name` — from `os.hostname()`
- `deployment.environment` — from `NODE_ENV`, defaults to `dev`

**`agent_loop` (root span per session):**
- `session.id`, `cwd`, `prompt`, `model`
- `agent.tokens.input` / `.output` / `.cache_read` / `.cache_write` / `.total`
- `agent.cost_usd`
- `agent.llm_turn_count`, `agent.tool_call_count`, `agent.duplicate_tool_calls`
- `agent.stop_reason` (`completed` / `error` / `aborted`)
- `git.branch` / `.commit` / `.repo`
- `gen_ai.operation.name=invoke_agent`, `gen_ai.provider.name`, `gen_ai.conversation.id`
- `gen_ai.request.model`, `gen_ai.usage.*`
- `error.type` on failures (OTel Stable)

**`llm_turn` (per LLM call):**
- `turn.index`, `session.id`, `model`
- `agent.stop_reason`, `agent.tokens.*`, `agent.cost.*` (per-token-type breakdown)
- `agent.thinking` (truncated to 2 KB), `agent.thinking.length`
- `agent.context.utilization` (input_tokens / model.context_window)
- `gen_ai.operation.name=chat`, `gen_ai.provider.name`
- `gen_ai.request.model`, `gen_ai.response.model` (catches silent provider re-routing)
- `gen_ai.response.finish_reasons`
- `gen_ai.request.max_tokens`, `gen_ai.conversation.id`
- `gen_ai.usage.input_tokens` / `.output_tokens` / `.cache_read.input_tokens` / `.cache_creation.input_tokens`
- `gen_ai.input.messages`, `gen_ai.output.messages` (truncated to 2 KB)
- `error.type` on errors

**`<tool_name>` (per tool execution):**
- `session.id`, `model`
- `agent.tool.name`, `agent.tool.input`, `agent.tool.output`, `agent.tool.output.success`
- `agent.tool.duration_ms`, `agent.tool.call_index`, `agent.tool.is_duplicate`
- `gen_ai.operation.name=execute_tool`, `gen_ai.provider.name`
- `gen_ai.tool.name`, `gen_ai.tool.type` (`function`)
- `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`
- Tool-specific:
  - `bash`: `tool.bash.command`, `tool.bash.exit_code`, `tool.bash.stdout_bytes`, `tool.bash.stderr_bytes`
  - `read`: `tool.read.path`, `tool.read.bytes`
  - `edit`: `tool.edit.path`, `tool.edit.old_bytes`, `tool.edit.new_bytes`, `tool.edit.replace_all`
  - `write`: `tool.write.path`, `tool.write.bytes`
  - `fetch`, `web_fetch`: `tool.fetch.url`
  - `web_search`: `tool.search.query`
- `error.type` on errors

## Operational

- **Flush log:** `/tmp/pi-hny-flush.log` — every flush attempt, success, error, or skipped session is logged here. `tail -f` it when debugging.
- **Truncation:** prompts, thinking content, and message bodies are truncated to ~2 KB before transmission to stay under Honeycomb per-attribute limits.

## References

### OpenTelemetry specifications
- [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
- [Trace SDK — Shutdown / ForceFlush / Processors](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/trace/sdk.md)
- [Environment variables as context propagation carriers](https://opentelemetry.io/docs/specs/otel/context/env-carriers/)
- [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- [OTel Overview — SpanContext propagation and Links](https://opentelemetry.io/docs/specs/otel/overview/)

### Prior art surveyed
- [Anthropic Claude Code — Agent SDK observability](https://code.claude.com/docs/en/agent-sdk/observability)
- [Datadog LLM Observability — `inject_distributed_headers`](https://docs.datadoghq.com/llm_observability/instrumentation/sdk/)
- [OpenInference / Phoenix](https://github.com/Arize-ai/openinference/blob/main/spec/semantic_conventions.md)
- [Traceloop OpenLLMetry](https://www.traceloop.com/docs/openllmetry/contributing/semantic-conventions)
- [Langfuse — deterministic trace IDs](https://langfuse.com/docs/observability/features/trace-ids-and-distributed-tracing)
- [OpenAI Agents SDK tracing](https://openai.github.io/openai-agents-python/tracing/)
- [mprokopov/pi-otel-telemetry](https://github.com/mprokopov/pi-otel-telemetry) — community OTel extension for pi; single-process, no subagent linking

### Engineering patterns
- [Node.js `process.on('beforeExit')` vs `'exit'`](https://nodejs.org/api/process.html#event-beforeexit)
- [opentelemetry-js#523 — graceful shutdown discussion](https://github.com/open-telemetry/opentelemetry-js/issues/523)
- [OTel Collector resiliency & `file_storage`](https://opentelemetry.io/docs/collector/resiliency/)

## License

MIT
