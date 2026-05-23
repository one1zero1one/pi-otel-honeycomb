/**
 * pi-otel-honeycomb — OpenTelemetry tracing for pi-coding-agent → Honeycomb
 *
 * Single-file pi extension. Emits OTel GenAI semconv spans for the agent loop,
 * each LLM turn, and each tool invocation. Subagent processes are correlated
 * into the same trace via the W3C trace-context env var PI_TRACEPARENT and
 * each child process exports its own spans directly to Honeycomb — server-side
 * stitching via parent_span_id (no file handoff, no parent-side merging).
 *
 * Trace structure per agent loop:
 *   agent_loop (root)          kind=INTERNAL  gen_ai.operation.name=invoke_agent
 *     llm_turn × N             kind=CLIENT    gen_ai.operation.name=chat
 *       <tool_name>            kind=INTERNAL  gen_ai.operation.name=execute_tool
 *       subagent
 *         agent_loop (child)   exported from the subagent's own process
 *           llm_turn × M
 *             <tool_name>
 *
 * Configuration (env vars):
 *   HONEYCOMB_API_KEY        required — your Honeycomb ingest key
 *   HONEYCOMB_ENDPOINT       optional — defaults to https://api.honeycomb.io/v1/traces
 *                            (set to https://api.eu1.honeycomb.io/v1/traces for EU)
 *   HONEYCOMB_DATASET        optional — defaults to "pi"
 *
 * Attribute strategy: OTel GenAI semconv (gen_ai.*) + parallel agent.* names
 * (for compatibility with worker-style SDKs).
 *
 * See README.md for the full schema, race-condition history, and references.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { appendFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { hostname } from "node:os";

const ENDPOINT = process.env.HONEYCOMB_ENDPOINT ?? "https://api.honeycomb.io/v1/traces";
const DATASET  = process.env.HONEYCOMB_DATASET  ?? "pi";

// OTel span kinds (proto SpanKind enum)
const KIND_INTERNAL = 1;
const KIND_CLIENT   = 3;

// OTel status codes
const STATUS_OK    = 0;
const STATUS_ERROR = 2;

// ── Types (subset of pi-ai we need) ─────────────────────────────────────────

interface Usage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

interface ThinkingContent { type: "thinking"; thinking: string }
interface TextContent     { type: "text";    text: string }

interface AssistantMessage {
    role: "assistant";
    content: Array<{ type: string } & Partial<ThinkingContent & TextContent>>;
    model: string;
    usage: Usage;
    stopReason: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function hex(bytes: number): string {
    return Array.from({ length: bytes }, () =>
        Math.floor(Math.random() * 256).toString(16).padStart(2, "0")
    ).join("");
}

function truncate(s: string, max = 2000): string {
    return s.length > max ? s.slice(0, max) + "…" : s;
}

function jsonTrunc(v: unknown, max = 2000): string {
    try { return truncate(JSON.stringify(v), max); } catch { return String(v).slice(0, max); }
}

function w3cTraceparent(traceId: string, spanId: string): string {
    return `00-${traceId}-${spanId}-01`;
}

function parseTraceparent(tp: string): { traceId: string; spanId: string } | undefined {
    const parts = tp.split("-");
    if (parts.length >= 4 && parts[0] === "00" && parts[1]?.length === 32 && parts[2]?.length === 16) {
        return { traceId: parts[1]!, spanId: parts[2]! };
    }
}

function logLine(obj: Record<string, unknown>): void {
    try {
        appendFileSync(
            "/tmp/pi-hny-flush.log",
            JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...obj }) + "\n",
        );
    } catch { /* ignore */ }
}

// Git / user identity — read once, attach as resource attrs
function shellOnce(cmd: string, cwd?: string): string | undefined {
    try {
        const out = execSync(cmd, {
            ...(cwd ? { cwd } : {}),
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        return out || undefined;
    } catch { return undefined; }
}

const gitInfoCache = new Map<string, { branch?: string; commit?: string; repo?: string }>();
function gitInfo(cwd: string): { branch?: string; commit?: string; repo?: string } {
    const cached = gitInfoCache.get(cwd);
    if (cached) return cached;
    const info = {
        branch: shellOnce("git rev-parse --abbrev-ref HEAD", cwd),
        commit: shellOnce("git rev-parse --short HEAD", cwd),
        repo:   shellOnce("git config --get remote.origin.url", cwd),
    };
    gitInfoCache.set(cwd, info);
    return info;
}

// Inferred from current setup — we go through OpenRouter for everything.
// If we add another provider later, derive from ctx or model-id prefix.
function providerName(_modelId?: string): string {
    return "openrouter";
}

function errorType(stopReason?: string, isError?: boolean): string | undefined {
    if (stopReason === "aborted") return "user_abort";
    if (stopReason === "error")   return "model_error";
    if (isError)                  return "tool_error";
    return undefined;
}

// Tool-specific attributes for the most common pi tools.
// Defensive about shapes — unknown fields just stay undefined and get filtered.
function toolSpecificAttrs(toolName: string, args: any, result: any): Attrs {
    const path = args?.file_path ?? args?.path;
    switch (toolName) {
        case "bash":
            return {
                "tool.bash.command":      typeof args?.command === "string" ? truncate(args.command, 1000) : undefined,
                "tool.bash.exit_code":    typeof result?.exitCode === "number" ? result.exitCode : undefined,
                "tool.bash.stdout_bytes": typeof result?.stdout === "string" ? result.stdout.length : undefined,
                "tool.bash.stderr_bytes": typeof result?.stderr === "string" ? result.stderr.length : undefined,
            };
        case "read":
            return {
                "tool.read.path":  typeof path === "string" ? path : undefined,
                "tool.read.bytes": typeof result === "string" ? result.length : undefined,
            };
        case "edit":
            return {
                "tool.edit.path":        typeof path === "string" ? path : undefined,
                "tool.edit.old_bytes":   typeof args?.old_string === "string" ? args.old_string.length : undefined,
                "tool.edit.new_bytes":   typeof args?.new_string === "string" ? args.new_string.length : undefined,
                "tool.edit.replace_all": typeof args?.replace_all === "boolean" ? args.replace_all : undefined,
            };
        case "write":
            return {
                "tool.write.path":  typeof path === "string" ? path : undefined,
                "tool.write.bytes": typeof args?.content === "string" ? args.content.length : undefined,
            };
        case "fetch":
        case "web_fetch":
            return { "tool.fetch.url": typeof args?.url === "string" ? args.url : undefined };
        case "web_search":
            return { "tool.search.query": typeof args?.query === "string" ? truncate(args.query, 500) : undefined };
        default:
            return {};
    }
}

function toolSignature(toolName: string, args: unknown): string {
    let argStr = "";
    try { argStr = JSON.stringify(args); } catch { argStr = String(args); }
    return `${toolName}::${argStr.slice(0, 500)}`;
}

type Val = string | number | boolean | undefined;
type Attrs = Record<string, Val>;

function toOtlpAttrs(attrs: Attrs) {
    return Object.entries(attrs)
        .filter(([, v]) => v !== undefined)
        .map(([key, value]) => ({
            key,
            value:
                typeof value === "string"  ? { stringValue: value }
              : typeof value === "boolean" ? { boolValue: value }
              : { doubleValue: value as number },
        }));
}

interface Span {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    kind: number;
    name: string;
    startMs: number;
    endMs: number;
    attrs: Attrs;
    isError?: boolean;
}

async function flush(spans: Span[], apiKey: string, resourceAttrs: Attrs): Promise<void> {
    if (!apiKey || spans.length === 0) {
        logLine({ event: "flush_skip", reason: !apiKey ? "no_api_key" : "no_spans", spanCount: spans.length });
        return;
    }

    logLine({ event: "flush_start", spanCount: spans.length, traceId: spans[0]?.traceId });

    const body = {
        resourceSpans: [{
            resource: { attributes: toOtlpAttrs({ "service.name": "pi", ...resourceAttrs }) },
            scopeSpans: [{
                scope: { name: "pi-honeycomb-tracing" },
                spans: spans.map((s) => ({
                    traceId: s.traceId,
                    spanId:  s.spanId,
                    ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                    kind: s.kind,
                    name: s.name,
                    startTimeUnixNano: String(s.startMs * 1_000_000),
                    endTimeUnixNano:   String(s.endMs   * 1_000_000),
                    attributes: toOtlpAttrs(s.attrs),
                    status: { code: s.isError ? STATUS_ERROR : STATUS_OK },
                })),
            }],
        }],
    };
    try {
        const res = await fetch(ENDPOINT, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-honeycomb-team":    apiKey,
                "x-honeycomb-dataset": DATASET,
            },
            body: JSON.stringify(body),
        });
        if (res.ok) {
            logLine({ event: "flush_ok", status: res.status, spanCount: spans.length, traceId: spans[0]?.traceId, spanNames: spans.map(s => s.name) });
        } else {
            const resBody = await res.text();
            logLine({ event: "flush_error", status: res.status, body: resBody, spanCount: spans.length, traceId: spans[0]?.traceId });
        }
    } catch (err) {
        logLine({ event: "flush_exception", error: String(err), spanCount: spans.length, traceId: spans[0]?.traceId });
    }
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
    const apiKey = process.env.HONEYCOMB_API_KEY ?? "";

    // Resource attrs — read once at extension init, attached to every span batch
    // (both parent and child flushes use these — Honeycomb merges them server-side per trace)
    const resourceAttrs: Attrs = {
        "user.email":   shellOnce("git config --global --get user.email"),
        "user.name":    shellOnce("git config --global --get user.name"),
        "host.name":    hostname(),
        "deployment.environment": process.env.NODE_ENV ?? "dev",
    };

    let sessionId = hex(8);

    // If we're running as a subagent, we inherit the parent's trace context
    let inheritedContext: { traceId: string; spanId: string } | undefined;

    // Per-agent-loop
    let traceId:       string | undefined;
    let agentSpanId:   string | undefined;
    let agentStartMs:  number | undefined;
    let agentPrompt:   string | undefined;
    let agentHadError  = false;
    let totalInputTokens  = 0;
    let totalOutputTokens = 0;
    let totalCacheRead    = 0;
    let totalCacheWrite   = 0;
    let totalCostUsd      = 0;
    let agentLlmTurns     = 0;
    let agentToolCalls    = 0;
    let lastStopReason: string | undefined;
    const toolSigCounts = new Map<string, number>();
    const pending: Span[] = [];

    // Per-turn
    let turnSpanId:      string | undefined;
    let turnStartMs:     number | undefined;
    let turnIndex        = 0;
    let turnInputMsgs:   string | undefined; // captured from context event

    // Per-tool (toolCallId → metadata)
    const activeTools = new Map<string, { spanId: string; startMs: number; args: unknown }>();

    // ── Session start: read inherited trace context ──────────────────────────

    pi.on("session_start", async () => {
        sessionId = hex(8);

        // If spawned as a subagent, inherit the parent's trace context.
        // We use PI_TRACEPARENT (not the W3C TRACEPARENT) to avoid inheriting
        // stale ambient values from the shell environment.
        const tp = process.env.PI_TRACEPARENT;
        if (tp) {
            inheritedContext = parseTraceparent(tp);
        }

        logLine({ event: "session_start", isSubagent: !!inheritedContext, PI_TRACEPARENT: tp ?? "none" });
    });

    // ── Agent loop ───────────────────────────────────────────────────────────

    pi.on("before_agent_start", async (event) => {
        // Reuse parent's trace ID if we're a subagent; otherwise start a new trace
        traceId      = inheritedContext?.traceId ?? hex(16);
        agentSpanId  = hex(8);
        agentStartMs = Date.now();
        agentPrompt  = typeof event.prompt === "string" ? event.prompt.slice(0, 500) : "";
        agentHadError     = false;
        totalInputTokens  = 0;
        totalOutputTokens = 0;
        totalCacheRead    = 0;
        totalCacheWrite   = 0;
        totalCostUsd      = 0;
        agentLlmTurns     = 0;
        agentToolCalls    = 0;
        lastStopReason    = undefined;
        toolSigCounts.clear();
        pending.length    = 0;

        logLine({ event: "before_agent_start", traceId, agentSpanId, isSubagent: !!inheritedContext });
    });

    // ── Input messages: capture context before each LLM call ─────────────────

    pi.on("context", async (event) => {
        // Find the most recent user or tool-result message to report as input
        const msgs = event.messages as Array<{ role: string; content: unknown }>;
        const recent = msgs.slice(-3); // last 3 messages is plenty
        try {
            turnInputMsgs = truncate(
                JSON.stringify(recent.map((m) => ({ role: m.role, content: m.content }))),
                2000,
            );
        } catch { turnInputMsgs = undefined; }
    });

    // ── Turns ────────────────────────────────────────────────────────────────

    pi.on("turn_start", async (event) => {
        turnSpanId    = hex(8);
        turnStartMs   = event.timestamp;
        turnIndex     = event.turnIndex;
        turnInputMsgs = undefined;
    });

    pi.on("turn_end", async (event, ctx) => {
        if (!traceId || !turnSpanId || !turnStartMs || !agentSpanId) return;

        const msg          = event.message as unknown as AssistantMessage;
        const isAssistant  = msg?.role === "assistant";
        const usage        = isAssistant ? msg.usage : undefined;
        const stopReason   = isAssistant ? msg.stopReason : undefined;
        const requestModel = ctx.model?.id;
        const responseModel = isAssistant ? msg.model : ctx.model?.id;
        const isError      = stopReason === "error" || stopReason === "aborted";
        const modelMeta    = ctx.model as unknown as { contextWindow?: number; maxTokens?: number } | undefined;

        const thinkingBlock = isAssistant
            ? (msg.content.find((b) => b.type === "thinking") as ThinkingContent | undefined)
            : undefined;

        // Extract text output for gen_ai.output.messages
        const textOutput = isAssistant
            ? msg.content.filter((b) => b.type === "text").map((b) => (b as TextContent).text).join("\n")
            : undefined;
        const outputMsgsJson = textOutput
            ? truncate(JSON.stringify([{ role: "assistant", content: textOutput }]), 2000)
            : undefined;

        if (usage) {
            totalInputTokens  += usage.input;
            totalOutputTokens += usage.output;
            totalCacheRead    += usage.cacheRead;
            totalCacheWrite   += usage.cacheWrite;
            totalCostUsd      += usage.cost?.total ?? 0;
        }
        if (isError) agentHadError = true;
        agentLlmTurns += 1;
        lastStopReason = stopReason;

        // Context utilization for this turn: input tokens / model's max context
        const ctxUtilization = (usage && modelMeta?.contextWindow)
            ? usage.input / modelMeta.contextWindow
            : undefined;

        pending.push({
            traceId, spanId: turnSpanId, parentSpanId: agentSpanId,
            kind: KIND_CLIENT,
            name: "llm_turn",
            startMs: turnStartMs, endMs: Date.now(),
            isError,
            attrs: {
                // identity
                "turn.index":   turnIndex,
                "session.id":   sessionId,
                // ── worker SDK names ──────────────────────
                "model":                            responseModel,
                "agent.stop_reason":                stopReason,
                "agent.tokens.input":               usage?.input,
                "agent.tokens.output":              usage?.output,
                "agent.tokens.cache_read":          usage?.cacheRead,
                "agent.tokens.cache_write":         usage?.cacheWrite,
                "agent.tokens.total":               usage?.totalTokens,
                "agent.cost_usd":                   usage?.cost?.total,
                "agent.cost.input_usd":             usage?.cost?.input,
                "agent.cost.output_usd":            usage?.cost?.output,
                "agent.cost.cache_read_usd":        usage?.cost?.cacheRead,
                "agent.cost.cache_write_usd":       usage?.cost?.cacheWrite,
                "agent.thinking":                   thinkingBlock ? truncate(thinkingBlock.thinking, 2000) : undefined,
                "agent.thinking.length":            thinkingBlock ? thinkingBlock.thinking.length : undefined,
                "agent.context.utilization":        ctxUtilization,
                // ── OTel GenAI semconv ────────────────────
                "gen_ai.operation.name":            "chat",
                "gen_ai.provider.name":             providerName(requestModel),
                "gen_ai.request.model":             requestModel,
                "gen_ai.response.model":            responseModel,
                "gen_ai.response.finish_reasons":   stopReason,  // single-value; OTel allows string for one finish reason
                "gen_ai.request.max_tokens":        modelMeta?.maxTokens,
                "gen_ai.conversation.id":           sessionId,
                "gen_ai.usage.input_tokens":        usage?.input,
                "gen_ai.usage.output_tokens":       usage?.output,
                "gen_ai.usage.cache_read.input_tokens":     usage?.cacheRead,
                "gen_ai.usage.cache_creation.input_tokens": usage?.cacheWrite,
                "gen_ai.input.messages":            turnInputMsgs,
                "gen_ai.output.messages":           outputMsgsJson,
                // ── error (OTel Stable) ───────────────────
                "error.type":                       errorType(stopReason, isError),
            },
        });

        turnSpanId    = undefined;
        turnStartMs   = undefined;
        turnInputMsgs = undefined;
    });

    // ── Tools ─────────────────────────────────────────────────────────────────

    pi.on("tool_execution_start", async (event) => {
        if (!traceId) return;
        const spanId = hex(8);
        activeTools.set(event.toolCallId, { spanId, startMs: Date.now(), args: event.args });

        // Propagate trace context to subagent child processes.
        if (event.toolName === "subagent") {
            const tp = w3cTraceparent(traceId, spanId);
            process.env.PI_TRACEPARENT = tp;
        }
    });

    pi.on("tool_execution_end", async (event, ctx) => {
        if (!traceId) return;
        const tool = activeTools.get(event.toolCallId);
        if (!tool) return;
        activeTools.delete(event.toolCallId);

        if (event.toolName === "subagent") {
            // Clear PI_TRACEPARENT now that all spawns for this tool call are done.
            // The child already exported its own spans directly to Honeycomb;
            // Honeycomb stitches via parent_span_id (= tool.spanId on the child's agent_loop).
            delete process.env.PI_TRACEPARENT;
        }

        const durationMs = Date.now() - tool.startMs;
        agentToolCalls += 1;

        // Track duplicate tool calls within this agent loop
        const sig = toolSignature(event.toolName, tool.args);
        toolSigCounts.set(sig, (toolSigCounts.get(sig) ?? 0) + 1);
        const callIndex = toolSigCounts.get(sig)!;  // 1 = first call, >1 = duplicate

        const specificAttrs = toolSpecificAttrs(event.toolName, tool.args, event.result);

        pending.push({
            traceId,
            spanId:       tool.spanId,
            parentSpanId: turnSpanId ?? agentSpanId,
            kind:         KIND_INTERNAL,
            name:         event.toolName,
            startMs:      tool.startMs, endMs: Date.now(),
            isError:      event.isError,
            attrs: {
                "session.id":               sessionId,
                // ── worker SDK names ──────────────────────
                "model":                    ctx.model?.id,
                "agent.tool.name":          event.toolName,
                "agent.tool.input":         jsonTrunc(tool.args),
                "agent.tool.output":        jsonTrunc(event.result),
                "agent.tool.output.success": !event.isError,
                "agent.tool.duration_ms":   durationMs,
                "agent.tool.call_index":    callIndex,
                "agent.tool.is_duplicate":  callIndex > 1,
                // ── OTel GenAI semconv ────────────────────
                "gen_ai.operation.name":    "execute_tool",
                "gen_ai.provider.name":     providerName(ctx.model?.id),
                "gen_ai.tool.name":         event.toolName,
                "gen_ai.tool.type":         "function",
                "gen_ai.tool.call.id":      event.toolCallId,
                "gen_ai.tool.call.arguments": jsonTrunc(tool.args),
                "gen_ai.tool.call.result":  jsonTrunc(event.result),
                // ── error (OTel Stable) ───────────────────
                "error.type":               errorType(undefined, event.isError),
                // ── tool-specific (varies by toolName) ────
                ...specificAttrs,
            },
        });
    });

    // ── Agent end: flush (root) or write spans to temp file (child) ───────────

    pi.on("agent_end", async (_event, ctx) => {
        if (!traceId || !agentSpanId || !agentStartMs) {
            logLine({ event: "agent_end_skip", reason: "missing_state" });
            return;
        }

        // Safety net: clear PI_TRACEPARENT if a subagent tool somehow didn't clean up
        delete process.env.PI_TRACEPARENT;

        // Count unique tool signatures that fired more than once
        let duplicateCount = 0;
        for (const count of toolSigCounts.values()) {
            if (count > 1) duplicateCount += (count - 1);
        }

        // Loop stop reason: error wins, then last turn's stopReason, else "completed"
        const loopStopReason = agentHadError
            ? (lastStopReason ?? "error")
            : (lastStopReason ?? "completed");

        const git = gitInfo(ctx.cwd);

        pending.push({
            traceId, spanId: agentSpanId,
            // If we're a subagent, link our root to the parent's subagent span
            parentSpanId: inheritedContext?.spanId,
            kind:    KIND_INTERNAL,
            name:    "agent_loop",
            startMs: agentStartMs, endMs: Date.now(),
            isError: agentHadError,
            attrs: {
                "session.id":   sessionId,
                "cwd":          ctx.cwd,
                "prompt":       agentPrompt,
                // ── worker SDK names ──────────────────────
                "model":                    ctx.model?.id,
                "agent.tokens.input":       totalInputTokens,
                "agent.tokens.output":      totalOutputTokens,
                "agent.tokens.cache_read":  totalCacheRead,
                "agent.tokens.cache_write": totalCacheWrite,
                "agent.tokens.total":       totalInputTokens + totalOutputTokens,
                "agent.cost_usd":           totalCostUsd,
                // ── per-loop counters ─────────────────────
                "agent.llm_turn_count":     agentLlmTurns,
                "agent.tool_call_count":    agentToolCalls,
                "agent.duplicate_tool_calls": duplicateCount,
                "agent.stop_reason":        loopStopReason,
                // ── git / cwd context ─────────────────────
                "git.branch":               git.branch,
                "git.commit":               git.commit,
                "git.repo":                 git.repo,
                // ── OTel GenAI semconv ────────────────────
                "gen_ai.operation.name":    "invoke_agent",
                "gen_ai.provider.name":     providerName(ctx.model?.id),
                "gen_ai.conversation.id":   sessionId,
                "gen_ai.request.model":     ctx.model?.id,
                "gen_ai.usage.input_tokens":  totalInputTokens,
                "gen_ai.usage.output_tokens": totalOutputTokens,
                "gen_ai.usage.cache_read.input_tokens":     totalCacheRead,
                "gen_ai.usage.cache_creation.input_tokens": totalCacheWrite,
                // ── error (OTel Stable) ───────────────────
                "error.type":               errorType(lastStopReason, agentHadError),
            },
        });

        // Parent and child both flush their own spans directly to Honeycomb.
        // Child's agent_loop has parentSpanId = subagent tool span (set above),
        // so Honeycomb stitches the unified trace server-side via parent_span_id.
        // No file handoff, no parent-side merging.
        await flush(pending, apiKey, resourceAttrs);
        pending.length = 0;

        traceId      = undefined;
        agentSpanId  = undefined;
        agentStartMs = undefined;
        agentPrompt  = undefined;
    });
}
