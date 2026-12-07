// runner/lib/forecast-run.js
//
// One arm's forecasting run: a Claude conversation over the Messages API with
// the arm's research tools plus the runner's own `commit_forecast` tool. The
// runner, not the model, writes each forecast, sets its arm and run, and
// attaches the data the run had seen when it committed.
//
// Everything outside this file is injected (Anthropic client, Mingstreet MCP
// client, ledger, clock), so the loop runs the same against made-up data in
// tests and against the live services in GitHub Actions.

import { createHash } from "node:crypto";
import { validate as validateMarket, optionEntry } from "../../adapters/mingstreet/market-template.js";
import { LIVE_TOOLS } from "../../adapters/mingstreet/mcp-client.js";
import { createSpendMeter, estimateTokens } from "./spend.js";

export const MINGSTREET_PREFIX = "mingstreet__";
// Beta header the runner's Anthropic client must send when config.refusal_fallback is set.
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Deterministic, key-sorted JSON for fingerprints of configuration.
export function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export function commitForecastTool(subjects) {
  return {
    name: "commit_forecast",
    description:
      "Save your forecast for one instrument. Saved forecasts are final: they can't be changed or withdrawn, and each instrument can be committed once. Returns the saved record's ID, or an error explaining what to fix.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["subject", "call", "p", "predicted_move_pct", "option", "reasoning", "citations"],
      properties: {
        subject: { type: "string", enum: subjects, description: "The instrument." },
        call: { type: "string", enum: ["CALL", "PUT", "NO_ACTION"] },
        p: { type: "number", description: "Probability, 0 to 1, that the horizon-date close is above the reference price." },
        predicted_move_pct: { type: "number", description: "Expected signed percent move from the reference price to the horizon close." },
        option: {
          anyOf: [
            { type: "null" },
            {
              type: "object",
              additionalProperties: false,
              required: ["right", "strike", "expiry"],
              properties: {
                right: { type: "string", enum: ["call", "put"] },
                strike: { type: "number" },
                expiry: { type: "string", description: "YYYY-MM-DD; use the option expiry given for this instrument." },
              },
            },
          ],
        },
        reasoning: { type: "string" },
        citations: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["ref", "field", "value"],
            properties: {
              ref: { type: "string", description: "The ref shown beside the tool result." },
              field: { type: "string" },
              value: { type: "string", description: "The value as read, as text." },
            },
          },
        },
      },
    },
  };
}

// Mingstreet tools offered to Arm A, renamed with the mingstreet__ prefix.
export function mingstreetToolDefs(mcpTools, { exclude = [], exclude_prefixes = [] } = {}) {
  return mcpTools
    .filter((t) => t && typeof t.name === "string")
    .filter((t) => !exclude.includes(t.name) && !exclude_prefixes.some((p) => t.name.startsWith(p)))
    .map((t) => ({
      name: MINGSTREET_PREFIX + t.name,
      description: String(t.description || "").slice(0, 1024) || t.name,
      input_schema: t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} },
    }));
}

export function webToolDefs(armCfg) {
  const blocked = armCfg.blocked_domains || [];
  const out = [];
  if (armCfg.web_search) {
    out.push({ type: armCfg.web_search.type, name: "web_search", max_uses: armCfg.web_search.max_uses, ...(blocked.length ? { blocked_domains: blocked } : {}) });
  }
  if (armCfg.web_fetch) {
    const f = armCfg.web_fetch;
    out.push({
      type: f.type,
      name: "web_fetch",
      max_uses: f.max_uses,
      ...(f.max_content_tokens ? { max_content_tokens: f.max_content_tokens } : {}),
      ...(blocked.length ? { blocked_domains: blocked } : {}),
    });
  }
  return out;
}

// The tool list a run records: what was actually offered, with its source.
export function toolManifest(tools) {
  return tools.map((t) => ({
    name: t.name,
    source: t.type ? "anthropic" : t.name.startsWith(MINGSTREET_PREFIX) ? "mingstreet" : "runner",
    ...(t.type ? { type: t.type } : {}),
  }));
}

export function buildTaskMessage({ arm, referenceTime, referenceTimeEt, captureId, horizonDate, horizonCloseEt, instruments, alreadyCommitted = [] }) {
  const rows = instruments.map((i) => `| ${i.subject} | ${fmtPrice(i.reference_price)} | ${i.option_expiry || "none listed"} |`);
  const lines = [
    `Arm ${arm} forecasting run.`,
    `Reference time: ${referenceTimeEt} New York time (${referenceTime}).`,
    `Reference capture: ${captureId}.`,
    `Horizon: the regular-session close on ${horizonDate} (${horizonCloseEt} New York time).`,
    "",
    "| Instrument | Reference price | Option expiry to use |",
    "|---|---|---|",
    ...rows,
  ];
  if (alreadyCommitted.length) {
    lines.push("", `Already committed earlier today, skip these: ${alreadyCommitted.join(", ")}.`);
  }
  lines.push("", "Commit one forecast for each instrument still to do.");
  return lines.join("\n");
}

function fmtPrice(v) {
  return Number.isFinite(v) ? v.toFixed(2) : "unavailable";
}

// Run one arm. Returns a result object; never throws for model or tool
// failures (they become the run's status), only for programming errors.
export async function runForecastArm(opts) {
  const {
    arm,
    config,
    pricing,
    anthropic,
    mcp, // Arm A only
    ledger, // { commitForecast(input, {requestId}) -> record, saveBlob?(text) -> sha }
    capture, // { capture_id, reference_time, instruments: { SYM: { price, chain, option_expiry } } }
    instruments, // [{ subject, reference_price, option_expiry }]
    referenceTime, // ISO string
    referenceTimeEt,
    referenceDate,
    horizonDate,
    horizonEnd, // ISO string
    horizonCloseEt,
    capUsd,
    alreadyCommitted = [],
    now = () => Date.now(),
    log = () => {},
    prompts, // { shared, arm }
  } = opts;
  if (arm !== "A" && arm !== "B") throw new Error(`Unknown arm ${arm}`);
  const armCfg = config.arms[arm];
  const model = config.model;
  const startedAt = now();
  const subjects = instruments.map((i) => i.subject);
  const todo = new Set(subjects.filter((s) => !alreadyCommitted.includes(s)));
  const meter = createSpendMeter({ pricing, model, capUsd });
  const result = {
    arm,
    status: "running",
    model,
    models_served: [],
    forecasts: [],
    rejected: [],
    missing: [],
    errors: [],
    mingstreet_calls: [],
    unmatched_citations: [],
    web_pages: [],
    requests: 0,
    spend_usd: 0,
    cap_usd: capUsd,
    tools: [],
    instructions_sha256: null,
    tools_sha256: null,
    started: false,
  };

  // Research tools for the arm.
  let researchTools = [];
  if (arm === "A") {
    if (!mcp) throw new Error("Arm A needs a Mingstreet MCP client");
    const listed = await mcp.listTools();
    if (!listed.ok) {
      result.status = listed.error?.code === "UNAUTHORIZED" ? "failed_mingstreet_auth" : "failed_mingstreet_unavailable";
      result.errors.push(`Mingstreet tools/list failed: ${listed.error?.code} ${listed.error?.message}`);
      return finish();
    }
    researchTools = mingstreetToolDefs(listed.tools, armCfg.mingstreet_tools);
  } else {
    researchTools = webToolDefs(armCfg);
  }
  const tools = [...researchTools, commitForecastTool(subjects)];
  // Cache the whole tool list and system prompt (they never change within a run).
  tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: "ephemeral" } };
  result.tools = toolManifest(tools);

  const systemText = `${prompts.shared.trim()}\n\n${prompts.arm.trim()}`;
  result.instructions_sha256 = sha256(systemText);
  result.tools_sha256 = sha256(stableStringify(tools.map(({ cache_control, ...t }) => t)));
  if (opts.onStart) {
    try {
      await opts.onStart({ tools: result.tools, instructions: systemText, model });
      result.started = true;
    } catch (err) {
      result.status = "failed_ledger";
      result.errors.push(`could not record the run start: ${err?.message || err}`);
      return finish();
    }
  }

  const messages = [
    {
      role: "user",
      content: buildTaskMessage({
        arm,
        referenceTime,
        referenceTimeEt,
        captureId: capture.capture_id,
        horizonDate,
        horizonCloseEt,
        instruments,
        alreadyCommitted,
      }),
    },
  ];
  if (!todo.size) {
    result.status = "nothing_to_do";
    return finish();
  }

  let callSeq = 0;
  let wrapUpSent = false;
  let nudges = 0;
  let containerId = null;
  const maxSearches = arm === "B" ? (armCfg.web_search?.max_uses || 0) : 0;

  for (;;) {
    const elapsedMin = (now() - startedAt) / 60_000;
    if (elapsedMin >= (config.hard_stop_after_minutes || 25)) {
      result.status = "stopped_time";
      break;
    }
    if (result.requests >= (config.max_requests_per_run || 40)) {
      result.status = "stopped_request_limit";
      break;
    }
    // (Never right after a paused turn: that must be resent unchanged.)
    const resumingPause = messages[messages.length - 1]?.role === "assistant";
    if (!wrapUpSent && !resumingPause && (elapsedMin >= config.stop_research_after_minutes || meter.spentUsd >= capUsd * (config.wrap_up_at_spend_fraction || 0.7))) {
      wrapUpSent = true;
      appendSystem(messages, `Time or budget is nearly used up. Stop researching and commit a forecast now for each instrument not yet committed: ${[...todo].join(", ")}.`);
    }

    const body = {
      model,
      max_tokens: config.max_tokens_per_request || 16000,
      system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
      tools,
      messages,
      thinking: { type: "adaptive" },
      output_config: { effort: config.effort || "medium" },
      cache_control: { type: "ephemeral" },
    };
    if (config.refusal_fallback) body.fallbacks = config.refusal_fallback;
    if (containerId) body.container = containerId;
    const reqTokens = estimateTokens(body);
    const allowed = meter.affordableMaxTokens(reqTokens, body.max_tokens, { maxSearches });
    if (allowed < 1024) {
      result.status = "stopped_spend_cap";
      break;
    }
    body.max_tokens = allowed;

    let resp;
    try {
      resp = await anthropic.createMessage(body);
    } catch (err) {
      result.errors.push(String(err?.message || err));
      result.status = "failed_model_api";
      break;
    }
    result.requests += 1;
    meter.book(resp, reqTokens);
    if (resp.model && !result.models_served.includes(resp.model)) result.models_served.push(resp.model);
    if (resp.container?.id) containerId = resp.container.id;
    const content = Array.isArray(resp.content) ? resp.content : [];
    messages.push({ role: "assistant", content });
    recordWebActivity(content, now(), result.web_pages);
    log(`request ${result.requests}: stop=${resp.stop_reason} spend=$${meter.spentUsd.toFixed(3)} todo=${todo.size}`);

    if (resp.stop_reason === "refusal") {
      result.status = "refused";
      result.errors.push(`Model declined (${resp.stop_details?.category || "no category"})`);
      break;
    }
    if (resp.stop_reason === "pause_turn") continue; // server tool loop paused; resend as is

    const toolUses = content.filter((b) => b.type === "tool_use");
    if (toolUses.length) {
      const results = await Promise.all(toolUses.map((tu) => runTool(tu, resp.stop_reason === "max_tokens")));
      messages.push({ role: "user", content: results });
      if (result.status === "failed_mingstreet_auth") break;
      continue;
    }
    if (resp.stop_reason === "max_tokens") {
      messages.push({ role: "user", content: "Your reply was cut off. Continue, and commit the remaining forecasts." });
      continue;
    }
    // end_turn (or stop_sequence) with no tool calls.
    if (todo.size && nudges < 2) {
      nudges += 1;
      messages.push({ role: "user", content: `These instruments have no forecast yet: ${[...todo].join(", ")}. Commit a forecast for each now.` });
      continue;
    }
    result.status = todo.size ? "incomplete" : "completed";
    break;
  }
  if (result.status === "running") result.status = todo.size ? "incomplete" : "completed";
  return finish();

  function finish() {
    result.spend_usd = round6(meter.spentUsd);
    result.duration_s = Math.round((now() - startedAt) / 1000);
    result.request_log = meter.requests;
    result.missing = [...todo];
    return result;
  }

  async function runTool(tu, truncated) {
    const base = { type: "tool_result", tool_use_id: tu.id };
    if (truncated && (tu.input == null || typeof tu.input !== "object")) {
      return { ...base, is_error: true, content: "Your output was cut off before this call was complete. Send it again." };
    }
    if (tu.name === "commit_forecast") return commit(tu, base);
    if (arm === "A" && tu.name.startsWith(MINGSTREET_PREFIX)) return callMingstreet(tu, base);
    return { ...base, is_error: true, content: `Unknown tool ${tu.name}.` };
  }

  async function callMingstreet(tu, base) {
    const name = tu.name.slice(MINGSTREET_PREFIX.length);
    const ref = `M${++callSeq}`;
    const r = await mcp.callTool(name, tu.input || {});
    // The verbatim response body is saved as a content-addressed blob; its
    // fingerprint is what the forecast cites.
    let fp = r.sha256 ? `sha256:${r.sha256}` : null;
    if (r.text != null && ledger.saveBlob) {
      try {
        fp = await ledger.saveBlob(r.text);
      } catch (err) {
        result.errors.push(`could not save response ${ref}: ${err?.message || err}`);
      }
    }
    result.mingstreet_calls.push({
      ref,
      tool: name,
      args: tu.input || {},
      observed_at: r.observedAt || new Date(now()).toISOString(),
      response_fingerprint: fp,
      ok: r.ok,
      error: r.ok ? null : r.error?.code,
      live: LIVE_TOOLS.has(name),
      as_of: r.result?.as_of ?? null,
      generated_at: r.result?.generated_at ?? null,
    });
    if (!r.ok && r.error?.code === "UNAUTHORIZED") {
      result.status = "failed_mingstreet_auth";
      result.errors.push(`Mingstreet refused the owner key during ${name}`);
      return { ...base, is_error: true, content: "Mingstreet access failed." };
    }
    if (!r.ok) {
      return { ...base, is_error: true, content: [{ type: "text", text: `ref: ${ref}` }, { type: "text", text: `${r.error?.code}: ${r.error?.message || "error"}` }] };
    }
    return {
      ...base,
      content: [
        { type: "text", text: `ref: ${ref} (observed ${r.observedAt})` },
        { type: "text", text: JSON.stringify(r.result) },
      ],
    };
  }

  async function commit(tu, base) {
    const input = tu.input || {};
    const errors = validateMarket(input, { subjects });
    if (!errors.length && !todo.has(input.subject)) {
      errors.push(alreadyCommitted.includes(input.subject) || result.forecasts.some((f) => f.subject === input.subject)
        ? `${input.subject} is already committed; saved forecasts can't be changed`
        : `${input.subject} is not on the list`);
    }
    if (errors.length) {
      result.rejected.push({ subject: input.subject ?? null, errors });
      return { ...base, is_error: true, content: `Not saved: ${errors.join("; ")}.` };
    }
    const capInst = capture.instruments?.[input.subject] || {};
    const savedAt = new Date(now()).toISOString();
    let option = null;
    if (input.option) {
      const entry = optionEntry(input.option, capInst.chain);
      option = {
        right: input.option.right,
        strike: input.option.strike,
        expiry: input.option.expiry,
        entry_price: entry?.status === "ok" ? entry.entry_price : null,
        bid: entry?.status === "ok" ? entry.bid : null,
        ask: entry?.status === "ok" ? entry.ask : null,
        multiplier: 100,
        ...(entry?.status === "ok" ? {} : { entry_missing: entry?.reason || "no chain in the reference capture" }),
      };
    }
    const forecast = {
      subject: input.subject,
      p: input.p,
      reference_time: referenceTime,
      horizon_trading_days: config.horizon_trading_days || 1,
      market: {
        call: input.call,
        predicted_move_pct: input.predicted_move_pct,
        reference_capture_id: capture.capture_id,
        option,
      },
      reasoning: input.reasoning,
      data_used: arm === "A" ? toolDataUsed(input.citations || []) : webDataUsed(),
    };
    const requestId = `arm-${arm.toLowerCase()}:${referenceDate}:${input.subject}`;
    try {
      const out = await ledger.commitForecast(forecast, { requestId });
      const rec = out?.record || out || {};
      todo.delete(input.subject);
      const id = rec.body?.forecast_id || rec.forecast_id || rec.id || requestId;
      result.forecasts.push({ subject: input.subject, id, p: input.p, call: input.call, saved_at: rec.written_at || savedAt, created: out?.created !== false });
      return { ...base, content: `Saved ${input.subject} as ${id}. ${todo.size ? `Still to do: ${[...todo].join(", ")}.` : "All instruments are committed; stop now."}` };
    } catch (err) {
      const msg = String(err?.message || err);
      result.rejected.push({ subject: input.subject, errors: [msg] });
      return { ...base, is_error: true, content: `Not saved: ${msg}` };
    }
  }

  // Arm A: every Mingstreet call made before this commit, with the values the
  // forecast cited attached to the call they came from.
  function toolDataUsed(citations) {
    const known = new Set(result.mingstreet_calls.map((c) => c.ref));
    for (const c of citations) if (!known.has(c.ref)) result.unmatched_citations.push({ subject: null, ...c });
    return result.mingstreet_calls.map((c) => ({
      kind: "tool",
      tool: MINGSTREET_PREFIX + c.tool,
      args: c.args,
      ref: c.ref,
      response_fingerprint: c.response_fingerprint,
      observed_at: c.observed_at,
      ok: c.ok,
      live: c.live,
      cited: citations.filter((x) => x.ref === c.ref).map((x) => ({ path: x.field, value: citedValue(x.value) })),
    }));
  }

  // Arm B: the searches it ran and the pages it saw or read, with when.
  function webDataUsed() {
    return result.web_pages.map((p) => ({ kind: "web", ...p }));
  }
}

function citedValue(v) {
  const t = String(v).trim().replace(/,/g, "");
  return /^[-+]?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(t) ? Number(t) : v;
}

function appendSystem(messages, text) {
  // A mid-conversation system message must follow a user turn and be last.
  const last = messages[messages.length - 1];
  if (last?.role === "user" || last?.role === "system") messages.push({ role: "system", content: text });
  else messages.push({ role: "user", content: text });
}

// Pages Arm B searched for or read, with when the runner saw them.
export function recordWebActivity(content, nowMs, pages) {
  // read_at is when the runner received the response that carried it.
  const readAt = new Date(nowMs).toISOString();
  for (const b of content) {
    if (b.type === "server_tool_use" && b.name === "web_search") pages.push({ via: "search", query: b.input?.query ?? null, read_at: readAt });
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content) {
        if (r?.type === "web_search_result") pages.push({ via: "search_result", url: r.url, title: r.title ?? null, page_age: r.page_age ?? null, read_at: readAt });
      }
    }
    if (b.type === "web_fetch_tool_result" && b.content && !Array.isArray(b.content) && b.content.type === "web_fetch_result") {
      pages.push({ via: "fetch", url: b.content.url, retrieved_at: b.content.retrieved_at ?? null, read_at: readAt });
    }
  }
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}
