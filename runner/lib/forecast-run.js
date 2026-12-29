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
import { LIVE_TOOLS, DEFAULT_URL as MINGSTREET_DEFAULT_URL } from "../../adapters/mingstreet/mcp-client.js";
import { checkForbiddenTools, CAP_CEILING } from "./caps.js";
import { createSpendMeter, estimateTokens } from "./spend.js";
import { receiptEntry } from "./receipts.js";

export const MINGSTREET_PREFIX = "mingstreet__";
// Beta header the runner's Anthropic client must send when config.refusal_fallback is set.
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
// Lets the runner take Arm B's web tools away for the commit turn.
export const TOOL_CHANGES_BETA = "mid-conversation-tool-changes-2026-07-01";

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
        reasoning: { type: "string", description: "Why, in at most 4000 characters." },
        citations: {
          type: "array",
          description: "At most 30 values the forecast relied on.",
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
// Only tools on the allow-list are offered, so a tool Mingstreet adds later
// (or an Owner tool) is never offered until someone adds it on purpose.
// The schema shown to the model marks require_args and allow_args as
// required, and narrows allow_args to the allowed values; runTool enforces
// both whatever the model sends.
export function mingstreetToolDefs(mcpTools, { allow = [], require_args = {}, allow_args = {}, arg_values = {} } = {}) {
  return mcpTools
    .filter((t) => t && typeof t.name === "string")
    .filter((t) => allow.includes(t.name))
    .map((t) => ({
      name: MINGSTREET_PREFIX + t.name,
      description: String(t.description || "").slice(0, 1024) || t.name,
      input_schema: narrowSchema(t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} }, require_args[t.name] || [], allow_args[t.name] || {}, arg_values[t.name] || {}),
    }));
}

function narrowSchema(schema, required, allowed, values = {}) {
  const keys = Object.keys(allowed).filter((k) => Array.isArray(allowed[k]));
  // Optional arguments limited to listed values (arg_values): the schema
  // lists them, as an enum or, for a list, an enum of its items.
  const valueKeys = Object.keys(values).filter((k) => Array.isArray(values[k]) && schema.properties?.[k]);
  if (!required.length && !keys.length && !valueKeys.length) return schema;
  const properties = { ...(schema.properties || {}) };
  for (const k of valueKeys) {
    const prop = properties[k];
    properties[k] = prop.type === "array" ? { ...prop, items: { ...(prop.items || {}), type: "string", enum: [...values[k]] } } : { ...prop, enum: [...values[k]] };
  }
  for (const k of keys) {
    const { default: _d, ...rest } = properties[k] || {};
    properties[k] = { ...rest, type: "string", enum: [...allowed[k]] };
  }
  return { ...schema, properties, required: [...new Set([...(schema.required || []), ...required, ...keys])] };
}

export function webToolDefs(armCfg, { extraBlockedHost = process.env.ARM_B_BLOCK_HOST } = {}) {
  const blocked = [...(armCfg.blocked_domains || [])];
  // The Mingstreet endpoint's host this environment uses (forecast.yml
  // passes only the host name), added when the list doesn't cover it yet,
  // so a non-default endpoint is blocked without a config change. Not with
  // allowed_domains (the API takes one list or the other).
  const extra = String(extraBlockedHost || "").toLowerCase().replace(/\.+$/, "");
  if (extra && /^[a-z0-9.-]{1,253}$/.test(extra) && !(armCfg.allowed_domains || []).length && !blocked.some((d) => extra === String(d).toLowerCase() || extra.endsWith(`.${String(d).toLowerCase()}`))) blocked.push(extra);
  const out = [];
  if (armCfg.web_search) {
    out.push({
      type: armCfg.web_search.type,
      name: "web_search",
      max_uses: armCfg.web_search.max_uses,
      // "direct" turns dynamic filtering (code execution between searches) off,
      // so a request makes a bounded number of model calls.
      allowed_callers: ["direct"],
      ...(blocked.length ? { blocked_domains: blocked } : {}),
    });
  }
  if (armCfg.web_fetch) {
    const f = armCfg.web_fetch;
    out.push({
      type: f.type,
      name: "web_fetch",
      max_uses: f.max_uses,
      allowed_callers: ["direct"],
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

export function buildSystemText(prompts) {
  return `${prompts.shared.trim()}\n\n${prompts.arm.trim()}`;
}

export function buildTaskMessage({ arm, referenceTime, referenceTimeEt, captureId, horizonDate, horizonCloseEt, instruments, alreadyCommitted = [], deadlineEt }) {
  // Only checked shapes reach the prompt (it goes to both arms): text from a
  // capture or the config can't carry anything else into Arm B.
  const isDate = (x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x);
  const isSym = (x) => typeof x === "string" && /^[A-Z][A-Z0-9.^-]{0,14}$/.test(x);
  const safeId = typeof captureId === "string" && /^[A-Za-z0-9:._-]{1,128}$/.test(captureId) ? captureId : "(unlisted)";
  const rows = instruments.filter((i) => isSym(i.subject)).map((i) => `| ${i.subject} | ${fmtPrice(i.reference_price)} | ${isDate(i.option_expiry) ? i.option_expiry : "none listed"} |`);
  alreadyCommitted = alreadyCommitted.filter(isSym);
  const lines = [
    `Arm ${arm} forecasting run.`,
    `Reference time: ${referenceTimeEt} New York time (${referenceTime}).`,
    `Reference capture: ${safeId}.`,
    `Horizon: the regular-session close on ${horizonDate} (${horizonCloseEt} New York time).`,
    ...(deadlineEt ? [`Deadline: commit every forecast before ${deadlineEt} New York time. Nothing committed after that is saved.`] : []),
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

// Server-tool allowance of one Arm B request, for the spend projection.
export function serverAllowance(armCfg) {
  const s = armCfg.web_search?.max_uses || 0;
  const f = armCfg.web_fetch?.max_uses || 0;
  if (!s && !f) return null;
  const searchTokens = armCfg.assumed_search_result_tokens || 20000;
  // A fetch with no max_content_tokens has no known limit: count it like a search.
  const fetchTokens = armCfg.web_fetch?.max_content_tokens || searchTokens;
  return { uses: s + f, increments: [...Array(s).fill(searchTokens), ...Array(f).fill(fetchTokens)], searches: s };
}

// Run one arm. Returns a result object; never throws: model, tool and
// programming failures become the run's status, with spend kept.
export async function runForecastArm(opts) {
  const {
    arm,
    config,
    pricing,
    anthropic,
    mcp, // Arm A only
    ledger, // { commitForecast(input, {requestId}) -> {record, created}, saveBlob?(text) -> fp }
    capture, // { capture_id, reference_time, instruments: { SYM: { price, chain } } }
    instruments, // [{ subject, reference_price, option_expiry }]
    referenceTime, // ISO string
    referenceTimeEt,
    referenceDate,
    horizonDate,
    horizonEnd, // ISO string
    horizonCloseEt,
    capUsd,
    deadlineMs, // the commit deadline (reference time + commit window)
    deadlineEt,
    wrapUpBeforeDeadlineMinutes = 5,
    alreadyCommitted = [],
    now = () => Date.now(),
    log = () => {},
    prompts, // { shared, arm }
  } = opts;
  if (arm !== "A" && arm !== "B") throw new Error(`Unknown arm ${arm}`);
  if (!Number.isFinite(deadlineMs)) throw new Error("runForecastArm: deadlineMs is required");
  const armCfg = config.arms[arm];
  const model = config.model;
  const startedAt = now();
  const subjects = instruments.map((i) => i.subject);
  const todo = new Set(subjects.filter((s) => !alreadyCommitted.includes(s)));
  const inFlight = new Set();
  // The body first sent for each request ID (a retry resends it unchanged).
  const sentBodies = new Map();
  let callSeq = 0;
  let blobFailures = 0;
  let researchEnded = false; // set by the wrap-up
  const meter = createSpendMeter({ pricing, model, capUsd, fallback: Boolean(config.refusal_fallback), now });
  const maxParallel = config.max_tool_calls_per_turn || 6;
  const maxResultChars = config.max_tool_result_chars || 30_000;
  const commitTurnTokens = config.commit_turn_tokens || 8000;
  const toolRules = armCfg.mingstreet_tools?.require_args || {};
  const hiddenFields = armCfg.mingstreet_tools?.hide_fields || {};
  const forbiddenArgs = armCfg.mingstreet_tools?.forbid_args || {};
  const allowedArgs = armCfg.mingstreet_tools?.allow_args || {};
  const dropCodes = armCfg.mingstreet_tools?.drop_warning_codes || {};
  const allowedValues = armCfg.mingstreet_tools?.allow_values || {};
  const denier = keyDenier(armCfg.mingstreet_tools?.deny_keys);
  const argValues = armCfg.mingstreet_tools?.arg_values || {};
  // Each offered Mingstreet tool's argument names (from its schema); other
  // arguments the model sends are dropped before the call.
  const toolProps = new Map();
  const maxArgsChars = 2000;
  const freshChainS = config.freshness_seconds?.chain ?? 1200;
  const wrapUpAt = deadlineMs - wrapUpBeforeDeadlineMinutes * 60_000;
  const systemText = buildSystemText(prompts);
  const result = {
    arm,
    status: "running",
    model,
    models_served: [],
    forecasts: [],
    rejected: [],
    write_alarms: [],
    receipt_records: [],
    missing: [],
    errors: [],
    mingstreet_calls: [],
    unmatched_citations: [],
    web_pages: [],
    requests: 0,
    spend_usd: 0,
    cap_usd: capUsd,
    projection_misses: [],
    tools: [],
    tool_definitions: null,
    instructions_sha256: sha256(systemText),
    tools_sha256: null,
    deadline: new Date(deadlineMs).toISOString(),
    started: false,
  };

  try {
    await body();
  } catch (err) {
    result.status = "failed_runner";
    result.errors.push(`runner error: ${err?.message || err}`);
  }
  return finish();

  async function body() {
    if (!meter.modelPriced) {
      // An unpriced model could cost more than anything listed: don't run.
      result.status = "failed_config";
      result.errors.push(`model ${model} has no price in runner/config/pricing.json; add its prices before using it`);
      return;
    }
    // A run that starts after the commit deadline does nothing (checked
    // before listing tools, so a late start isn't reported as Mingstreet down).
    if (todo.size && now() >= deadlineMs - 60_000) {
      result.status = "skipped_late";
      result.errors.push(`started at ${new Date(now()).toISOString()}, after the commit deadline ${result.deadline}`);
      return;
    }
    // Research tools for the arm.
    let researchTools = [];
    if (arm === "A") {
      if (!mcp) throw new Error("Arm A needs a Mingstreet MCP client");
      // The Owner-data filter is required: without it Arm A doesn't run (and
      // list_features, if offered, must keep only public pages).
      if ((armCfg.mingstreet_tools?.allow || []).includes("list_features") && !Array.isArray(allowedValues.list_features?.access)) {
        result.status = "failed_config";
        result.errors.push("list_features is offered without allow_values.list_features.access; Arm A doesn't run without it");
        return;
      }
      if (!denier) {
        result.status = "failed_config";
        result.errors.push("arms.A.mingstreet_tools.deny_keys is missing or malformed; Arm A doesn't run without its Owner-data filter");
        return;
      }
      const listed = await mcp.listTools({ deadline: deadlineMs - 60_000 });
      if (!listed.ok) {
        result.status = listed.error?.code === "DEADLINE" ? "skipped_late" : listed.error?.code === "UNAUTHORIZED" ? "failed_mingstreet_auth" : "failed_mingstreet_unavailable";
        result.errors.push(`Mingstreet tools/list failed: ${listed.error?.code} ${listed.error?.message}`);
        return;
      }
      researchTools = mingstreetToolDefs(listed.tools, armCfg.mingstreet_tools);
      for (const t of researchTools) toolProps.set(t.name, t.input_schema?.properties && typeof t.input_schema.properties === "object" ? Object.keys(t.input_schema.properties) : null);
      const listedNames = new Set(listed.tools.map((t) => t.name));
      const absent = (armCfg.mingstreet_tools?.allow || []).filter((n) => !listedNames.has(n));
      if (absent.length) result.errors.push(`allow-listed Mingstreet tools not offered by the server: ${absent.join(", ")}`);
      const needed = (armCfg.mingstreet_tools?.required || []).filter((n) => !listedNames.has(n));
      if (needed.length) {
        result.status = "failed_mingstreet_unavailable";
        result.errors.push(`Mingstreet no longer offers tools Arm A needs: ${needed.join(", ")}`);
        return;
      }
    } else {
      researchTools = webToolDefs(armCfg);
    }
    // Only these names are ever executed, whatever the model asks for.
    const offered = new Set(researchTools.filter((t) => !t.type).map((t) => t.name));
    const tools = [...researchTools, commitForecastTool(subjects)];
    tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: "ephemeral" } };
    result.tools = toolManifest(tools);
    result.tool_definitions = tools.map(({ cache_control, ...t }) => t);
    result.tools_sha256 = sha256(stableStringify(result.tool_definitions));
    // The arms never share a source: refuse to run with a forbidden tool.
    const forbidden = checkForbiddenTools(arm, result.tools, config.forbidden_tools?.[arm]);
    if (forbidden.length) {
      result.status = "failed_config";
      result.errors.push(`Arm ${arm} was offered tools it must never have: ${forbidden.join(", ")}`);
      return;
    }

    // Arm B's web tools must block Mingstreet (its default address, and any
    // other one this environment names), whatever the settings file says.
    if (arm === "B") {
      const hosts = [MINGSTREET_DEFAULT_URL, process.env.MINGSTREET_MCP_URL, process.env.ARM_B_BLOCK_HOST ? `https://${process.env.ARM_B_BLOCK_HOST}/` : null].filter(Boolean).map((u) => {
        try {
          return new URL(u).hostname.toLowerCase();
        } catch {
          return null;
        }
      });
      const web = tools.filter((t) => /^web_(search|fetch)/.test(String(t.type || "")));
      const blocks = (t, h) => (t.blocked_domains || []).some((d) => h === String(d).toLowerCase() || h.endsWith(`.${String(d).toLowerCase()}`));
      const open = web.filter((t) => hosts.some((h) => !h || !blocks(t, h)));
      if (open.length) {
        result.status = "failed_config";
        result.errors.push(`Arm B's ${open.map((t) => t.name).join(", ")} don't block Mingstreet (${hosts.filter(Boolean).join(", ")}); add it to arms.B.blocked_domains`);
        return;
      }
    }

    if (!todo.size) {
      result.status = "nothing_to_do";
      return;
    }
    if (now() >= deadlineMs - 60_000) {
      result.status = "skipped_late";
      result.errors.push(`started at ${new Date(now()).toISOString()}, after the commit deadline ${result.deadline}`);
      return;
    }
    if (opts.onStart) {
      try {
        await opts.onStart({ tools: result.tools, toolDefinitions: result.tool_definitions, toolsSha256: result.tools_sha256, instructions: systemText, model });
        result.started = true;
      } catch (err) {
        result.status = "failed_ledger";
        result.errors.push(`could not record the run start: ${err?.message || err}`);
        return;
      }
    }

    const messages = [
      {
        role: "user",
        content: buildTaskMessage({ arm, referenceTime, referenceTimeEt, captureId: capture.capture_id, horizonDate, horizonCloseEt, instruments, alreadyCommitted, deadlineEt }),
      },
    ];
    let wrapUpSent = false;
    let forceWrapUp = false;
    let overran = false;
    // Where the conversation stood before the first request of the current
    // run of paused turns: the sizing base, what had been sent, and the web
    // pages recorded so far.
    let chainBase = null;
    // Drop every trailing paused turn (a pause can follow a pause), and the
    // web pages they recorded (the commit turn never sees them, so they
    // aren't evidence for the forecasts). The next request is sized from the
    // bill before them.
    const dropPausedTurn = () => {
      if (messages[messages.length - 1]?.role !== "assistant") return;
      let dropped = 0;
      while (messages[messages.length - 1]?.role === "assistant") {
        messages.pop();
        dropped += 1;
      }
      if (chainBase) {
        result.web_pages.length = Math.min(result.web_pages.length, chainBase.pages);
        meter.rebase(chainBase.meter);
        sentCount = Math.min(sentCount, chainBase.sentCount);
      }
      result.dropped_paused_turns = (result.dropped_paused_turns || 0) + dropped;
    };
    let recovered = false;
    let nudges = 0;
    let containerId = null;
    let sentCount = 0; // messages already sent in an earlier request
    // Arm B's server tools, until the wrap-up takes them away.
    let server = arm === "B" ? serverAllowance(armCfg) : null;
    const webToolNames = researchTools.filter((t) => t.type).map((t) => t.name);
    const removalBlocks = () => webToolNames.map((name) => ({ type: "tool_removal", tool: { type: "tool_reference", name } }));
    const markWebToolsRemoved = () => {
      server = null;
      result.web_tools_removed_at = new Date(now()).toISOString();
    };
    // Web tools can be removed only by a system message that ends the
    // conversation after a user turn, and not while a web call the model
    // made is still waiting to run (the API runs it on the next request).
    const canRemoveWebTools = () => {
      if (!server || !webToolNames.length) return false;
      const last = messages[messages.length - 1];
      if (last?.role !== "user" && last?.role !== "system") return false;
      const prev = [...messages].reverse().find((m) => m.role === "assistant");
      return !hasPendingServerCall(prev?.content);
    };
    // Worst case a turn of client tool results adds (Arm A).
    const clientResultTokens = arm === "A" ? Math.ceil((maxParallel * maxResultChars) / 1.5) : 0;
    // Worst case of a commit turn after a request of `tokens` with output
    // allowance `maxTokens` (no server tools then).
    const commitReserve = (tokens, maxTokens) => meter.projectUsd(tokens + meter.growthTokens(server, maxTokens) + clientResultTokens, commitTurnTokens, null);

    for (;;) {
      if (now() >= deadlineMs - 30_000) {
        result.status = "stopped_time";
        break;
      }
      if (result.requests >= (config.max_requests_per_run || 40)) {
        result.status = "stopped_request_limit";
        break;
      }
      // (Never right after a paused turn: that must be resent unchanged.)
      let resumingPause = messages[messages.length - 1]?.role === "assistant";
      // Paused research isn't resumed once it is time to wrap up: it is
      // dropped, so the wrap-up goes out now and the commit turn keeps its time.
      if (resumingPause && !wrapUpSent && now() >= wrapUpAt) {
        dropPausedTurn();
        resumingPause = false;
      }
      const sendWrapUp = () => {
        wrapUpSent = true;
        researchEnded = true;
        const text = `Time or budget is nearly used up (deadline ${deadlineEt || result.deadline}). Stop researching and commit a forecast now for each instrument not yet committed: ${[...todo].join(", ")}.`;
        if (canRemoveWebTools()) {
          // Arm B: the web tools are taken away, so the commit turn makes one
          // model call and can't search again.
          messages.push({ role: "system", content: [{ type: "text", text }, ...removalBlocks()] });
          markWebToolsRemoved();
        } else {
          appendSystem(messages, text);
        }
      };
      // A wrap-up sent while a web call was still waiting to run (or after a
      // paused turn) takes the tools away at the first safe point.
      if (wrapUpSent && server && !resumingPause && canRemoveWebTools()) {
        messages.push({ role: "system", content: removalBlocks() });
        markWebToolsRemoved();
      }
      if (!wrapUpSent && !resumingPause) {
        // Room for one more research turn and the commit turn after it, both
        // at their worst case with ordinary output? This decides when to ask
        // for commits; the hard limit is the per-request check below.
        const est = meter.requestTokens({ system: systemText, tools, messages }, messages.slice(Math.max(0, sentCount - 1)));
        const research = meter.projectUsd(est, commitTurnTokens, server);
        const tight = meter.spentUsd + research + commitReserve(est, commitTurnTokens) > capUsd * 0.95;
        if (forceWrapUp || now() >= wrapUpAt || tight || meter.spentUsd >= capUsd * (config.wrap_up_at_spend_fraction || 0.7) || meter.misses.length) sendWrapUp();
      }

      const req = {
        model,
        // Arm B's research requests make several model calls, each allowed
        // this much output, so they get a smaller allowance.
        max_tokens: (server && armCfg.max_tokens_per_request) || config.max_tokens_per_request || 16000,
        system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
        tools,
        messages,
        thinking: { type: "adaptive" },
        output_config: { effort: config.effort || "medium" },
        cache_control: { type: "ephemeral" },
      };
      if (config.refusal_fallback) req.fallbacks = config.refusal_fallback;
      if (containerId) req.container = containerId;
      // The exact input size when the API can count it; otherwise a bound
      // from the body's byte length (or, with no counter, an estimate).
      let counted = null;
      let strict = false;
      // The counting endpoint refuses requests that carry server tools (Arm
      // B's tools stay listed even after removal), so Arm B is sized from the
      // last billed input instead, which already includes every result.
      if (typeof anthropic.countTokens === "function" && !webToolNames.length) {
        try {
          counted = (await anthropic.countTokens(req, { deadline: deadlineMs - 30_000 }))?.input_tokens ?? null;
        } catch (err) {
          strict = true;
          if (!result.count_failures) result.errors.push(`token count unavailable, using the byte-length bound: ${String(err?.message || err).slice(0, 200)}`);
          result.count_failures = (result.count_failures || 0) + 1;
        }
      }
      const tokens = meter.requestTokens(req, messages.slice(Math.max(0, sentCount - 1)), { counted, strict, incremental: webToolNames.length > 0 });
      // Until the wrap-up, keep back what the commit turn could cost.
      const reserve = wrapUpSent ? 0 : commitReserve(tokens, req.max_tokens);
      // After an Arm B overrun, the commit turn (no web tools) may go up to
      // overrun_commit_allowance_usd past the cap, within the code ceiling,
      // so the money already spent isn't wasted on a day with no forecasts.
      const extra = overran && wrapUpSent && !server ? Math.max(0, Math.min(config.overrun_commit_allowance_usd ?? 1, CAP_CEILING.run_usd - capUsd)) : 0;
      const allowed = meter.affordableMaxTokens(tokens, req.max_tokens, server, reserve, extra);
      if (allowed < 1024) {
        // One last chance to commit: tell the model, then try again with the
        // note. A paused server turn that can't be afforded is dropped (its
        // research is lost, the conversation stays valid) to make room.
        if (!wrapUpSent && todo.size) {
          if (resumingPause) dropPausedTurn();
          sendWrapUp();
          continue;
        }
        result.status = "stopped_spend_cap";
        break;
      }
      req.max_tokens = allowed;
      const projected = meter.projectUsd(tokens, allowed, server);

      let resp;
      try {
        // A research request must finish by the wrap-up time, so a slow one
        // still leaves time for the commit turn.
        // The commit turn must leave time to write the forecasts it makes
        // (each is a commit and push to the data repository).
        const writeBudgetMs = 15_000 + 3_000 * todo.size;
        if (!resumingPause) chainBase = { meter: meter.snapshot(), sentCount, pages: result.web_pages.length };
        if (!result.first_request_at) result.first_request_at = new Date(now()).toISOString();
        resp = await anthropic.createMessage(req, { deadline: wrapUpSent ? deadlineMs - writeBudgetMs : Math.min(Math.max(wrapUpAt, now() + 60_000), deadlineMs - writeBudgetMs) });
      } catch (err) {
        if (err?.maybeBilled) meter.bookWorstCase(projected, err.type, tokens);
        result.errors.push(String(err?.message || err));
        // One failed research request doesn't lose the day: with time left,
        // the run goes straight to the commit turn (once).
        const transient = ["timeout", "deadline", "network_error", "bad_response"].includes(err?.type) || err?.status === 429 || err?.status >= 500;
        if (transient && !wrapUpSent && !recovered && todo.size && now() < deadlineMs - 90_000) {
          recovered = true;
          if (messages[messages.length - 1]?.role === "assistant") dropPausedTurn();
          sendWrapUp();
          continue;
        }
        result.status = err?.type === "deadline" || err?.type === "timeout" ? "stopped_time" : "failed_model_api";
        break;
      }
      result.requests += 1;
      sentCount = messages.length;
      const missesBefore = meter.misses.length;
      meter.book(resp, projected, tokens, { server: Boolean(server) });
      const callsMade = Array.isArray(resp.usage?.iterations) ? resp.usage.iterations.length : null;
      const serverCalls = Array.isArray(resp.content) ? resp.content.filter((b) => b?.type === "server_tool_use").length : 0;
      const costMiss = meter.misses.length > missesBefore;
      if (server && ((callsMade !== null && callsMade > meter.calls(server)) || serverCalls > server.uses || costMiss)) {
        // More model calls or web uses than the projection allowed for, or a
        // cost above it (a retried or failed search, or code execution): no
        // more research this run.
        result.errors.push(`a web request went past its projection (${callsMade ?? "?"} model calls, ${serverCalls} web uses, $${meter.requests.at(-1)?.usd?.toFixed(2)} vs $${projected.toFixed(2)} projected); research stopped`);
        result.call_overruns = (result.call_overruns || 0) + 1;
        forceWrapUp = true;
        overran = true;
      } else if (!server && webToolNames.length && serverCalls) {
        result.errors.push(`the model used a web tool after the tools were removed (${serverCalls} uses)`);
      }
      if (resp.model && !result.models_served.includes(resp.model)) result.models_served.push(resp.model);
      for (const it of resp.usage?.iterations || []) if (it?.model && !result.models_served.includes(it.model)) result.models_served.push(it.model);
      if (resp.container?.id) containerId = resp.container.id;
      const content = Array.isArray(resp.content) ? resp.content : [];
      // The API refuses an empty assistant message, so an empty reply isn't kept.
      if (content.length) messages.push({ role: "assistant", content });
      else if (resp.stop_reason === "pause_turn") {
        result.errors.push("a paused turn came back empty");
        result.status = "failed_model_api";
        break;
      }
      recordWebActivity(content, now(), result.web_pages);
      log(`request ${result.requests}: stop=${resp.stop_reason} spend=$${meter.spentUsd.toFixed(3)} todo=${todo.size}`);

      if (resp.stop_reason === "refusal") {
        result.status = "refused";
        result.errors.push(`Model declined (${resp.stop_details?.category || "no category"})`);
        break;
      }
      if (resp.stop_reason === "pause_turn") {
        // After an overrun the paused research isn't resumed: it is dropped
        // and the run goes to the commit turn.
        if (forceWrapUp && !wrapUpSent) dropPausedTurn();
        continue; // otherwise the server tool loop paused; resend as is
      }

      const toolUses = content.filter((b) => b.type === "tool_use");
      if (toolUses.length) {
        const truncated = resp.stop_reason === "max_tokens";
        // Commits don't count toward the per-turn limit on research calls.
        let research = 0;
        const results = await Promise.all(toolUses.map((tu) => (tu.name === "commit_forecast" || ++research <= maxParallel ? runTool(tu, truncated, offered) : tooMany(tu))));
        messages.push({ role: "user", content: results });
        if (result.status === "failed_mingstreet_auth") break;
        if (!todo.size && !inFlight.size) {
          result.status = "completed";
          break;
        }
        continue;
      }
      if (resp.stop_reason === "max_tokens") {
        pushNote(messages, "Your reply was cut off. Continue, and commit the remaining forecasts.");
        continue;
      }
      // end_turn (or stop_sequence) with no tool calls.
      if (todo.size && nudges < 2) {
        nudges += 1;
        pushNote(messages, `These instruments have no forecast yet: ${[...todo].join(", ")}. Commit a forecast for each now.`);
        continue;
      }
      result.status = todo.size ? "incomplete" : "completed";
      break;
    }
    if (result.status === "running") result.status = todo.size ? "incomplete" : "completed";
    const ok = ["completed", "incomplete", "nothing_to_do"];
    // A forecast that reached the ledger after the deadline (a commit that
    // started in time but landed late) makes the run a failure.
    const lateSaves = result.forecasts.filter((f) => f.created && f.saved_at && Date.parse(f.saved_at) > deadlineMs);
    if (lateSaves.length) {
      result.errors.push(`saved after the ${deadlineEt || result.deadline} deadline: ${lateSaves.map((f) => f.subject).join(", ")}`);
      if (ok.includes(result.status)) result.status = "late_saves";
    }
    // Flags kept whatever the status (a run that stopped early or ended on
    // an auth error keeps its own status, but its forecasts must not count
    // as an Arm A with Mingstreet data, or with saved evidence).
    if (blobFailures) result.evidence_failed = true;
    if (blobFailures && ok.includes(result.status)) result.status = "failed_evidence";
    if (result.write_alarms.length) {
      result.errors.push(`someone else wrote under this run's request IDs: ${result.write_alarms.map((a) => `${a.subject} (${a.alarm})`).join("; ")}`);
      result.status = "failed_write_alarm";
    }
    // Arm A without Mingstreet data is not an Arm A run, however it ended
    // (stopped on time or spend, late saves, an auth error): the flag is
    // recorded for every status, and the status changes where it was a
    // normal ending.
    if (arm === "A" && result.forecasts.length) {
      const calls = result.mingstreet_calls.length;
      const good = result.mingstreet_calls.filter((c) => c.ok).length;
      if (good === 0 || (calls >= 2 && good / calls < 0.5)) {
        result.mingstreet_degraded = true;
        result.errors.push(`only ${good} of ${calls} Mingstreet calls succeeded`);
        if (["completed", "incomplete"].includes(result.status)) result.status = "degraded_mingstreet";
      }
    }
  }

  function finish() {
    result.spend_usd = round6(meter.spentUsd);
    result.duration_s = Math.round((now() - startedAt) / 1000);
    result.request_log = meter.requests;
    result.projection_misses = meter.misses;
    result.missing = [...todo];
    return result;
  }

  function tooMany(tu) {
    return { type: "tool_result", tool_use_id: tu.id, is_error: true, content: `Not run: at most ${maxParallel} tool calls are run per turn. Send this one again if you still need it.` };
  }

  async function runTool(tu, truncated, offered) {
    const base = { type: "tool_result", tool_use_id: tu.id };
    if (truncated && (tu.input == null || typeof tu.input !== "object")) {
      return { ...base, is_error: true, content: "Your output was cut off before this call was complete. Send it again." };
    }
    if (tu.name === "commit_forecast") return commit(tu, base);
    if (arm === "A" && offered.has(tu.name)) {
      if (now() >= deadlineMs - 60_000) return { ...base, is_error: true, content: "Not run: the deadline is near. Commit your forecasts now." };
      // After the wrap-up the commit reserve is no longer held back, so no
      // more research is run.
      // After the wrap-up, or from the wrap-up time on (a research reply that
      // arrived just after it), no more research runs, so a slow call can't
      // eat the commit turn's time.
      if (researchEnded || now() >= wrapUpAt) return { ...base, is_error: true, content: "Not run: research has ended. Commit your forecasts now." };
      const input = tu.input;
      if (input == null || typeof input !== "object" || Array.isArray(input)) return { ...base, is_error: true, content: "Not run: the tool input must be an object." };
      if (JSON.stringify(input).length > maxArgsChars) return { ...base, is_error: true, content: `Not run: the tool input is over ${maxArgsChars} characters.` };
      const need = toolRules[tu.name.slice(MINGSTREET_PREFIX.length)] || [];
      // A required ticker list must name at least one of today's instruments
      // and nothing else (an empty or blank list can mean "everything",
      // which for some tools includes the Owner's book).
      const short = tu.name.slice(MINGSTREET_PREFIX.length);
      const lacking = need.filter((k) => !Array.isArray(input[k]) || !tickerList(input[k], subjects));
      const banned = Object.entries(forbiddenArgs[short] || {}).filter(([k, vals]) => Array.isArray(vals) && vals.includes(String(input[k] ?? "").trim().toLowerCase()));
      if (banned.length) return { ...base, is_error: true, content: `Not run: ${banned.map(([k]) => `${k}=${input[k]}`).join(", ")} isn't available to this run.` };
      // Arguments that must be given, with one of the listed values (a
      // tool's default can include the Owner's own trades).
      const notAllowed = Object.entries(allowedArgs[short] || {}).filter(([k, vals]) => Array.isArray(vals) && !(typeof input[k] === "string" && vals.includes(input[k])));
      if (notAllowed.length) return { ...base, is_error: true, content: `Not run: ${notAllowed.map(([k, vals]) => `give ${k} as one of ${vals.join(", ")}`).join("; ")}.` };
      if (lacking.length) return { ...base, is_error: true, content: `Not run: this tool needs ${lacking.join(", ")} as a list of today's instruments.` };
      // Arguments limited to listed values, when given (each element of a list).
      const badValues = Object.entries(argValues[short] || {}).filter(([k, vals]) => Array.isArray(vals) && k in input && !(Array.isArray(input[k]) ? input[k] : [input[k]]).every((v) => typeof v === "string" && vals.includes(v)));
      if (badValues.length) return { ...base, is_error: true, content: `Not run: ${badValues.map(([k, vals]) => `${k} takes only ${vals.join(", ")}`).join("; ")}.` };
      // Send (and record) only the tool's own arguments, and required lists
      // as checked: trimmed and upper-cased.
      const props = toolProps.get(tu.name);
      // A schema without properties allows no arguments (fail closed).
      const sent = Object.fromEntries(Object.entries(input).filter(([k]) => (props || []).includes(k)));
      for (const k of need) sent[k] = cleanTickers(input[k]);
      return callMingstreet(tu, base, sent);
    }
    result.errors.push(`model called a tool it was not offered: ${String(tu.name).slice(0, 80)}`);
    return { ...base, is_error: true, content: `Unknown tool ${String(tu.name).slice(0, 80)}.` };
  }

  async function callMingstreet(tu, base, args = tu.input || {}) {
    const name = tu.name.slice(MINGSTREET_PREFIX.length);
    const codes = [...(dropCodes["*"] || []), ...(dropCodes[name] || [])];
    const ref = `M${++callSeq}`;
    // A call (with its retries) must end within a minute of the wrap-up time,
    // and always leave the commit turn two minutes plus its write budget.
    const r = await mcp.callTool(name, args, { deadline: Math.min(wrapUpAt + 60_000, deadlineMs - 120_000 - (15_000 + 3_000 * todo.size)) });
    // What is saved is what the model was shown (the filtered response, or
    // the filtered error text), never the raw body: the raw body can carry
    // the Owner's own data, which must not reach the records. The raw body's
    // fingerprint is kept (raw_sha256), so a copy kept elsewhere can be
    // matched to the call.
    const isoOrNull = (t) => (typeof t === "string" && t.length <= 40 && Number.isFinite(Date.parse(t)) ? new Date(Date.parse(t)).toISOString() : null);
    const call = {
      ref,
      tool: name,
      args,
      observed_at: isoOrNull(r.observedAt) || new Date(now()).toISOString(),
      response_fingerprint: null,
      raw_sha256: typeof r.sha256 === "string" && /^[0-9a-f]{64}$/.test(r.sha256) ? r.sha256 : null,
      ok: r.ok,
      error: r.ok ? null : r.error?.code,
      live: LIVE_TOOLS.has(name),
      as_of: isoOrNull(r.result?.as_of),
      generated_at: isoOrNull(r.result?.generated_at),
    };
    result.mingstreet_calls.push(call);
    const save = async (shown) => {
      if (!ledger.saveBlob) return;
      try {
        call.response_fingerprint = await ledger.saveBlob(shown);
      } catch (err) {
        result.errors.push(`could not save response ${ref}: ${err?.message || err}`);
        blobFailures += 1;
      }
    };
    if (!r.ok && r.error?.code === "UNAUTHORIZED") {
      result.status = "failed_mingstreet_auth";
      result.errors.push(`Mingstreet refused the owner key during ${name}`);
      return { ...base, is_error: true, content: "Mingstreet access failed." };
    }
    if (!r.ok) {
      const shown = `${safeErrorText(r.error?.code, denier?.strictDenied, codes)}: ${safeErrorText(r.error?.message, denier?.strictDenied, codes)}`;
      await save(shown);
      return { ...base, is_error: true, content: [{ type: "text", text: `ref: ${ref}` }, { type: "text", text: shown }] };
    }
    // Fields the model never sees (and the record never keeps).
    const withheld = [];
    const hidden = [...(hiddenFields["*"] || []), ...(hiddenFields[name] || [])];
    let text = JSON.stringify(withoutDeniedText(withoutDeniedKeys(withAllowedValues(withoutWarnings(withoutFields(r.result, hidden), codes), allowedValues[name] || {}, withheld), denier?.denies, denier?.exemptFor(name), withheld), denier, withheld, "", name));
    await save(text);
    // Which keys the second layer held back, so a wrongly hidden research
    // field shows up in the run record (map keys that could name a stock are
    // replaced with *, so a path never says which stock a field was under).
    // Text withheld is only counted: its path (with the call's arguments)
    // could show which stock had Owner text.
    const keyPaths = withheld.filter((w) => !w.endsWith(" (text)"));
    if (keyPaths.length) call.withheld_keys = keyPaths.slice(0, 50).map((k) => maskPath(k, denier));
    if (keyPaths.length < withheld.length) call.withheld_text = withheld.length - keyPaths.length;
    if (text.length > maxResultChars) {
      text = `${text.slice(0, maxResultChars)}\n[truncated: ${maxResultChars} of ${text.length} characters shown; ask for fewer rows or a narrower query]`;
    }
    return { ...base, content: [{ type: "text", text: `ref: ${ref} (observed ${r.observedAt})` }, { type: "text", text }] };
  }

  async function commit(tu, base) {
    const input = tu.input || {};
    const errors = validateMarket(input, { subjects });
    if (!errors.length && (!todo.has(input.subject) || inFlight.has(input.subject))) {
      errors.push(
        alreadyCommitted.includes(input.subject) || result.forecasts.some((f) => f.subject === input.subject) || inFlight.has(input.subject)
          ? `${input.subject} is already committed; saved forecasts can't be changed`
          : `${input.subject} is not on the list`,
      );
    }
    if (!errors.length && now() >= deadlineMs) errors.push(`the commit window closed at ${deadlineEt || result.deadline}; nothing more is saved`);
    if (errors.length) {
      result.rejected.push({ subject: input.subject ?? null, errors });
      return { ...base, is_error: true, content: `Not saved: ${errors.join("; ")}.` };
    }
    inFlight.add(input.subject);
    const requestId = `arm-${arm.toLowerCase()}:${referenceDate}:${input.subject}`;
    // A retry (after a write that failed, such as REMOTE_UNAVAILABLE) sends
    // the body built on the first attempt, never a new one, so the store can
    // tell an honest retry from someone else's write (docs/INTERFACES.md).
    const firstAttempt = !sentBodies.has(requestId);
    try {
      if (!firstAttempt) {
        const out = await ledger.commitForecast(sentBodies.get(requestId), { requestId });
        return recordSaved(out, input, requestId, firstAttempt, base, true);
      }
      const capInst = capture.instruments?.[input.subject] || {};
      let option = null;
      if (input.option) {
        const entry = optionEntry(input.option, capInst.chain);
        const ok = entry?.status === "ok";
        const ageS = ok && entry.chain_as_of ? (Date.parse(referenceTime) - Date.parse(entry.chain_as_of)) / 1000 : null;
        option = {
          right: input.option.right,
          strike: input.option.strike,
          expiry: input.option.expiry,
          entry_price: ok ? entry.entry_price : null,
          bid: ok ? entry.bid : null,
          ask: ok ? entry.ask : null,
          multiplier: ok ? entry.multiplier : 100,
          ...(ok ? { multiplier_source: entry.multiplier_source, chain_as_of: entry.chain_as_of } : { entry_missing: entry?.reason || "no chain in the reference capture" }),
          ...(ok && (ageS == null || ageS > freshChainS) ? { entry_stale: true } : {}),
        };
      }
      const citations = input.citations || [];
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
        data_used: arm === "A" ? toolDataUsed(input.subject, citations) : webDataUsed(input.subject, citations),
      };
      sentBodies.set(requestId, forecast);
      const out = await ledger.commitForecast(forecast, { requestId });
      return recordSaved(out, input, requestId, firstAttempt, base, false);
    } catch (err) {
      const msg = String(err?.message || err);
      // A forecast the ledger refused outright (it failed validation, so it
      // was never written) may be corrected; only a write that may have
      // landed must be resent unchanged.
      if (firstAttempt && (err?.name === "ValidationError" || err?.code === "VALIDATION")) sentBodies.delete(requestId);
      result.rejected.push({ subject: input.subject, errors: [msg] });
      return { ...base, is_error: true, content: `Not saved: ${msg}${sentBodies.has(requestId) ? " (a retry resends this same forecast; it can't be changed)" : ""}` };
    } finally {
      inFlight.delete(input.subject);
    }
  }

  // The ledger's answer to a commit. foreign or mismatch on any attempt, or
  // created: false on a request ID this run had never sent, means someone
  // else wrote that ID first: an alarm that fails the run (landed_late, a
  // push that timed out but landed, is not).
  function recordSaved(out, input, requestId, firstAttempt, base, retry) {
    {
      const alarm =
        out?.foreign === true
          ? "another writer had already saved this request ID"
          : out?.mismatch === true
            ? "the saved forecast for this request ID differs from the one this run built"
            : out?.created === false && firstAttempt
              ? "this request ID was already saved before this run sent it"
              : null;
      if (alarm) {
        result.write_alarms.push({ subject: input.subject, request_id: requestId, alarm });
        todo.delete(input.subject);
        return { ...base, is_error: true, content: `Not saved by this run: ${alarm}. Go on with the other instruments.` };
      }
      const rec = out?.record || out || {};
      // For this run's receipt on the custody branch (only records this run wrote).
      const entry = receiptEntry(out, "forecast", { ownRetry: !firstAttempt || retry });
      if (entry) result.receipt_records.push(entry);
      const body = rec.body?.forecast || rec.body || {};
      const id = rec.body?.forecast_id || rec.forecast_id || rec.id || requestId;
      todo.delete(input.subject);
      const created = out?.created !== false;
      result.forecasts.push({
        subject: input.subject,
        id,
        p: typeof body.p === "number" ? body.p : input.p,
        call: body.market?.call ?? input.call,
        saved_at: rec.written_at || null,
        created,
      });
      const rest = todo.size ? `Still to do: ${[...todo].join(", ")}.` : "All instruments are committed; stop now.";
      const what = retry ? "saved (your first attempt's forecast, resent unchanged)" : "saved";
      return { ...base, content: created ? `${input.subject} ${what} as ${id}. ${rest}` : `${input.subject} was already saved earlier as ${id}; that forecast stands. ${rest}` };
    }
  }

  // Arm A: every Mingstreet call made before this commit, with the values the
  // forecast cited attached to the call they came from. Citations to a ref
  // the runner doesn't know are kept on the run record, never dropped.
  function toolDataUsed(subject, citations) {
    const known = new Set(result.mingstreet_calls.map((c) => c.ref));
    for (const c of citations) if (!known.has(c.ref)) result.unmatched_citations.push({ subject, ...c, ref_known: false });
    const entries = result.mingstreet_calls.map((c) => {
      const mine = citations.filter((x) => x.ref === c.ref);
      // A call whose response wasn't saved has nothing to check a citation
      // against: the ledger takes it only as a failed call with no citations.
      const unsaved = c.response_fingerprint == null;
      if (unsaved) for (const x of mine) result.unmatched_citations.push({ subject, ...x, ref_known: true, response_saved: false });
      return {
        kind: "tool",
        tool: MINGSTREET_PREFIX + c.tool,
        args: argsBytes(c.args) <= ARGS_BYTES ? c.args : { omitted: "arguments too large to record" },
        ref: c.ref,
        response_fingerprint: c.response_fingerprint ?? null,
        observed_at: c.observed_at,
        ok: c.ok,
        live: c.live,
        ...(unsaved || !c.ok ? { error: String(c.error || (unsaved ? "response not saved" : "call failed")).slice(0, 500) } : {}),
        cited: unsaved ? [] : citedList(subject, mine),
      };
    });
    return fitDataUsed(entries, result);
  }

  // Arm B: the searches it ran and the pages it saw or read, with when; a
  // citation whose ref is a page's URL is attached to that page.
  function webDataUsed(subject, citations) {
    const urls = new Set(result.web_pages.map((p) => p.url).filter(Boolean));
    for (const c of citations) if (!urls.has(c.ref)) result.unmatched_citations.push({ subject, ...c, ref_known: false });
    const entries = [];
    for (const p of result.web_pages) {
      // The ledger needs a query for a search and a URL for a page; one it
      // can't take stays on the run's own record only.
      if (p.via === "search" && !(typeof p.query === "string" && p.query.trim())) continue;
      if (p.via !== "search" && !(typeof p.url === "string" && p.url && p.url.length <= 2000)) {
        result.data_used_skipped = (result.data_used_skipped || 0) + 1;
        continue;
      }
      const e = { kind: "web" };
      for (const [k, v] of Object.entries(p)) e[k] = typeof v === "string" && k !== "url" ? v.slice(0, 2000) : v;
      const cited = p.url ? citedList(subject, citations.filter((x) => x.ref === p.url)) : [];
      if (cited.length) e.cited = cited;
      entries.push(e);
    }
    return fitDataUsed(entries, result);
  }

  // At most 50 citations per entry (the ledger's limit); the rest go on the
  // run record as unmatched, so none is lost without a trace.
  function citedList(subject, list) {
    for (const x of list.slice(CITED_MAX)) result.unmatched_citations.push({ subject, ...x, ref_known: true, over_limit: true });
    return list.slice(0, CITED_MAX).map(citedEntry);
  }
}

// The ledger takes at most 200 data_used entries per forecast. When a run
// saw more, the ones the forecast cited are kept first, then calls, page
// reads and searches, then search result listings; the order is kept, and
// how many were left out goes on the run record.
export const DATA_USED_MAX = 200;
const CITED_MAX = 50;
const ARGS_BYTES = 8 * 1024 - 256;
const argsBytes = (a) => Buffer.byteLength(JSON.stringify(a ?? null));
export function fitDataUsed(entries, result = {}) {
  if (entries.length <= DATA_USED_MAX) return entries;
  const rank = (e) => (e.cited?.length ? 0 : e.via === "search_result" ? 2 : 1);
  const keep = new Set(entries.map((e, i) => [rank(e), i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, DATA_USED_MAX).map(([, i]) => i));
  result.data_used_trimmed = Math.max(result.data_used_trimmed || 0, entries.length - DATA_USED_MAX);
  return entries.filter((_, i) => keep.has(i));
}

// A cited value, with the model's own string kept as cited_text when it
// wrote one (so "1.50" keeps its precision; docs/INTERFACES.md, 3).
// Sized to the ledger's limits: path up to 500 characters, value up to 1 KB,
// cited_text up to 200 characters.
function citedEntry(x) {
  const path = String(x.field ?? "").trim().slice(0, 500) || "(no field named)";
  let value = citedValue(x.value);
  if (typeof value === "string" && Buffer.byteLength(JSON.stringify(value)) > 1000) value = value.slice(0, 300);
  return { path, value, ...(typeof x.value === "string" ? { cited_text: x.value.slice(0, 200) } : {}) };
}

function citedValue(v) {
  // Only well-formed thousands separators are dropped ("1,234.5"); "3,4" is
  // kept as the model wrote it.
  const s = String(v).trim();
  const t = /^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s) ? s.replace(/,/g, "") : s;
  return /^[-+]?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(t) ? Number(t) : v;
}

// A ticker list trimmed and upper-cased, in the shape it came in.
export function cleanTickers(value) {
  if (Array.isArray(value)) return value.map((x) => (typeof x === "string" ? x.trim().toUpperCase() : x));
  if (typeof value === "string") return value.split(",").map((x) => x.trim().toUpperCase()).join(",");
  return value;
}

// A list of tickers (array, or a comma-separated string) with at least one
// entry, every entry one of `subjects`.
export function tickerList(value, subjects) {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
  if (!items) return false;
  const clean = items.map((x) => (typeof x === "string" ? x.trim().toUpperCase() : null));
  return clean.length > 0 && clean.every((x) => x && subjects.includes(x));
}

// A copy of `value` without the named keys, at any depth.
export function withoutFields(value, keys) {
  if (!keys.length || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => withoutFields(v, keys));
  // Any spelling of a hidden key ("heldBy", "Held_By", "HELD-BY").
  const flat = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, "");
  const hidden = new Set(keys.map(flat));
  const out = {};
  for (const [k, v] of Object.entries(value)) if (!hidden.has(flat(k))) out[k] = withoutFields(v, keys);
  return out;
}

// The words of a key: split at non-alphanumerics, camelCase humps and
// letter/digit edges, lower-cased ("topPicks_v2" -> top, picks, v, 2).
// Text is NFKC-normalized and stripped of invisible characters first, so
// fullwidth letters or a zero-width space can't hide a word.
// A withheld-key path with every segment that could be a ticker or a map
// key naming one (all capitals and digits, 1-6 characters, or a number)
// replaced by *.
const MASK_TOP_OK = new Set(["results", "data", "meta", "warnings", "limitations", "error", "notes", "source", "as_of", "generated_at", "tool", "access"]);
// Words a withheld key may show as they are: ordinary field words, and the
// words the denier denies (what got it withheld). Any other word could be a
// stock's name or ticker ("nvda_pick", "Nvidia_position", "apple_held").
const FIELD_WORDS = new Set("a an and at by for from in is of on or per since the to with id ids at_ text value values count total sum avg average price prices last first open close high low date dates time times day days as of summary note notes status state label labels flag flags tag tags reason reasons kind type types detail details description message title list rows row item items data result results info meta view views current latest new old pct percent usd amount size side long short call calls put puts score rank level levels change changes return returns".split(" "));
export function maskPath(p, denier = null) {
  // Only the top key and the withheld key itself are kept: any segment in
  // between could be a map key naming a stock, in any spelling ("nvda",
  // "^VIX", "BTC-USD", "NVIDIA Corp").
  const segs = String(p).split(".");
  const top = MASK_TOP_OK.has(segs[0]) ? segs[0] : "*";
  if (segs.length === 1) return top;
  // In the withheld key itself, only field words and denied words are
  // kept; every other word becomes *.
  const words = keyTokens(segs[segs.length - 1]).map((t) => (FIELD_WORDS.has(t) || denier?.denies?.(t) ? t : "*"));
  const last = words.join("_").replace(/\*(_\*)+/g, "*") || "*";
  return [top, ...segs.slice(1, -1).map(() => "*"), last].join(".");
}

export function plainText(v) {
  // Invisible and filler characters (soft hyphen, joiners, bidi marks,
  // variation selectors, Hangul fillers...) are removed, so "top\u200Dpicks"
  // reads as "toppicks", which the phrase list also names.
  // Accents are dropped ("ówner" reads as "owner") and Cyrillic or Greek
  // letters that look Latin are read as the Latin ones ("оwner" with a
  // Cyrillic o). This text is only checked, never shown.
  // Every format character (\p{Cf}: joiners, bidi marks, tag characters,
  // U+061C...) and private-use character is removed; control characters
  // become spaces (a line break still separates words).
  return String(v)
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Co}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0F\uFFA0]|[\u{E0100}-\u{E01EF}]/gu, "")
    .replace(/\p{Cc}/gu, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(CONFUSABLE_RE, (ch) => CONFUSABLES[ch]);
}

const CONFUSABLES = Object.fromEntries(
  [
    // Cyrillic
    "аa", "вb", "еe", "ҽe", "кk", "мm", "нh", "оo", "рp", "сc", "тt", "уy", "хx", "іi", "їi", "јj", "ѕs", "ԁd", "ԛq", "ԝw", "ӏl", "һh", "ьb", "ɡg",
    "АA", "ВB", "ЕE", "КK", "МM", "НH", "ОO", "РP", "СC", "ТT", "УY", "ХX", "ІI", "ЈJ", "ЅS", "ԚQ", "ԜW", "ӀI",
    // Greek
    "αa", "βb", "εe", "ιi", "κk", "νv", "οo", "ρp", "τt", "υu", "χx", "ωw",
    "ΑA", "ΒB", "ΕE", "ΖZ", "ΗH", "ΙI", "ΚK", "ΜM", "ΝN", "ΟO", "ΡP", "ΤT", "ΥY", "ΧX",
    // Latin small capitals and letters NFKD leaves alone
    "ᴀa", "ʙb", "ᴄc", "ᴅd", "ᴇe", "ꜰf", "ɢg", "ʜh", "ɪi", "ᴊj", "ᴋk", "ʟl", "ᴍm", "ɴn", "ᴏo", "ᴘp", "ǫq", "ʀr", "ꜱs", "ᴛt", "ᴜu", "ᴠv", "ᴡw", "ʏy", "ᴢz",
    // Armenian and Lisu letters that look Latin
    "օo", "սu", "ոn", "հh", "ցg", "ꓳO", "ꓴU", "ꓠN", "ꓲI", "ꓑP", "ꓔT", "ꓰE", "ꓣR", "ꓪW", "ꓮA", "ꓐB", "ꓚC", "ꓓD", "ꓝF", "ꓖG", "ꓧH", "ꓗK", "ꓡL", "ꓟM", "ꓢS", "ꓦV", "ꓫX", "ꓬY", "ꓜZ",
    // Cherokee capitals and Latin letters that look like others
    "ᏢP", "ᎪA", "ᏴB", "ᏟC", "ᎠD", "ᎬE", "ᎻH", "ᏆI", "ᎫJ", "ᏦK", "ᏞL", "ᎷM", "ᎾO", "ᏒR", "ᏚS", "ᎢT", "ᏙV", "ᎳW", "ᏃZ",
    "ɦh", "ƿp", "ɩi", "ʝj", "ɭl", "ɱm", "ɲn", "ɳn", "ʂs", "ʐz", "ȿs", "ɀz",
    "øo", "ØO", "đd", "ĐD", "łl", "ŁL", "ıi", "ŧt", "ħh", "ƀb", "ɨi", "ʉu", "ɵo", "ꝋo", "ƒf", "ɑa", "ɡg",
  ].map((pair) => [pair[0], pair.slice(1)]),
);
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "g");

export function keyTokens(key) {
  return plainText(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-zA-Z])([0-9])|([0-9])([a-zA-Z])/g, "$1$3 $2$4")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// A key-deny rule from config (arms.A.mingstreet_tools.deny_keys):
// - tokens / substrings: a key is denied when one of its words is in tokens,
//   or its lower-cased letters and digits contain one of substrings, unless
//   its name is in allow_names or its path (keys from the top, array
//   positions left out, e.g. "results.methods.book") is in the tool's exempt
//   list;
// - text_phrases: free text containing one of these phrases (whole words) is
//   denied, except at text_exempt paths ("*" for every tool; a path ending in
//   ".*" covers everything under it).
// Returns null when the rule is missing or empty (Arm A then refuses to run).
export function keyDenier(rule) {
  if (!rule || typeof rule !== "object" || !(rule.tokens || []).length || !(rule.text_phrases || []).length) return null;
  const tokens = new Set((rule.tokens || []).map((t) => String(t).toLowerCase()));
  const subs = (rule.substrings || []).map((t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean);
  const exempt = rule.exempt || {};
  const allowNames = new Set(rule.allow_names || []);
  const squash = (key) => plainText(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  // A capital I standing for l inside a lower-case word ("heId"), read as
  // a second spelling (it is also how "userId" is written).
  const asL = (key) => plainText(key).replace(/(?<=[a-z])I(?=[a-z]|$)/g, "l");
  // Digits standing for letters ("p0sitions", "pos1tion"), read in words
  // that mix letters and digits.
  const unleet = (w) => (/[a-z]/.test(w) && /[0-9]/.test(w) ? w.replace(/[0134578]/g, (d) => ({ 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b" })[d]) : w);
  // contained: words denied wherever they sit in the key, run together with
  // anything ("NVDAposition", "livepicks"), unless the key's letters
  // contain one of contained_ok ("composition", "withheld").
  const contained = (rule.contained || []).map((t) => String(t).toLowerCase()).filter(Boolean);
  const containedOk = (rule.contained_ok || []).map((t) => String(t).toLowerCase()).filter(Boolean);
  const squashedDenied = (sq) => tokens.has(sq) || subs.some((x) => sq.includes(x)) || (contained.some((x) => sq.includes(x)) && !containedOk.some((x) => sq.includes(x)));
  // Also the whole key read without separators ("ow.ner", "ow\u2800ner"),
  // against the token list.
  const denies = (key) => {
    if (allowNames.has(String(key))) return false;
    const toks = keyTokens(key);
    if (toks.some((t) => tokens.has(t) || tokens.has(unleet(t)))) return true;
    const sq = squash(key);
    if (squashedDenied(sq) || squashedDenied(unleet(sq))) return true;
    const sqL = squash(asL(key));
    return sqL !== sq && (tokens.has(sqL) || squashedDenied(sqL));
  };
  // Free text: whole phrases only (words are too common in news and notes).
  const phrases = (rule.text_phrases || []).map((t) => ` ${keyTokens(t).join(" ")} `).filter((t) => t.trim());
  // Each phrase also run together ("toppick", "openbook", plural too), as a
  // whole word.
  const squashed = new Set(phrases.map((ph) => ph.trim().split(" ")).filter((w) => w.length > 1).flatMap((w) => [w.join(""), `${w.join("")}s`]));
  // Read twice: with invisible characters removed (which joins the letters
  // of a word split by one) and with them read as spaces (which keeps two
  // words joined by one apart).
  const INVISIBLE = /[\p{Cf}\p{Co}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0F\uFFA0]|[\u{E0100}-\u{E01EF}]/gu;
  // Each also lower-cased first, so mixed case ("tOp pIcks", which the
  // camelCase split would cut mid-word) reads as plain words.
  // Letters spaced out ("t o p p i c k s") are read as one word, and digits
  // standing for letters ("t0p") as those letters.
  const joinSpaced = (toks) => {
    const out = [];
    for (let i = 0; i < toks.length; ) {
      let j = i;
      while (j < toks.length && toks[j].length === 1) j++;
      if (j - i >= 3) {
        out.push(toks.slice(i, j).join(""));
        i = j;
      } else out.push(toks[i++]);
    }
    return out;
  };
  const readings = (text) => {
    const t = String(text);
    const base = [keyTokens(t), keyTokens(t.replace(INVISIBLE, " ")), keyTokens(t.toLowerCase()), keyTokens(t.replace(INVISIBLE, " ").toLowerCase())];
    return [...base, ...base.map(joinSpaced), base[2].map(unleet), keyTokens(asL(t).toLowerCase())];
  };
  // text_substrings: run-together words found in two or three neighbouring
  // words joined ("cost basis", "topp icks").
  const textSubs = (rule.text_substrings || []).map((t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean);
  const joinedHit = (toks) => {
    for (let i = 0; i < toks.length; i++) {
      for (let n = 2; n <= 3 && i + n <= toks.length; n++) {
        const j = toks.slice(i, i + n).join("");
        if (squashed.has(j) || textSubs.some((x) => j.startsWith(x))) return true;
      }
    }
    return false;
  };
  // Words that start with one of text_prefixes run together with anything
  // else ("ownerpicks", "ownerbook"), except text_prefix_ok ("owners").
  const prefixes = (rule.text_prefixes || []).map((x) => String(x).toLowerCase()).filter(Boolean);
  const prefixOk = new Set((rule.text_prefix_ok || []).map((x) => String(x).toLowerCase()));
  const prefixed = (t) => prefixes.some((x) => t.startsWith(x) && t.length > x.length && !prefixOk.has(t));
  // text_patterns: regular expressions over the lower-cased words joined by
  // single spaces ("your \\w+ calls", "engine \\w+ holds").
  const patterns = (rule.text_patterns || []).map((x) => new RegExp(String(x)));
  const textDenied = (text) =>
    readings(text).some((toks) => {
      const norm = ` ${toks.join(" ")} `;
      return phrases.some((ph) => norm.includes(ph)) || toks.some((t) => squashed.has(t) || prefixed(t) || textSubs.some((x) => t.startsWith(x))) || joinedHit(toks) || patterns.some((re) => re.test(norm));
    });
  // A short value under a status-like key ("status": "held", "flag":
  // "IN_PORTFOLIO"): any Owner-looking word in it.
  const statusWords = new Set((rule.status_words || []).map((w) => String(w).toLowerCase()));
  const shortOkValues = new Set((rule.short_ok_values || []).map((x) => squash(x)));
  const shortOk = (text) => shortOkValues.has(squash(text));
  // Research phrases ("order flow", "holding above", "book to bill") whose
  // words are fine inside them: removed before a status value's words are
  // checked.
  const okPhrases = [...(rule.note_ok_phrases || []), ...(rule.short_ok_values || []), ...(rule.status_ok_phrases || [])].map((ph) => keyTokens(String(ph).toLowerCase())).filter((ph) => ph.length > 1);
  const withoutOkPhrases = (toks) => {
    const drop = new Set();
    for (const ph of okPhrases) for (let i = 0; i + ph.length <= toks.length; i++) if (ph.every((p, j) => toks[i + j] === p)) ph.forEach((_, j) => drop.add(i + j));
    return toks.filter((_, i) => !drop.has(i));
  };
  const statusDenied = (text) => {
    if (shortOk(text)) return false;
    const rs = readings(String(text).toLowerCase());
    if (rs.some((toks) => withoutOkPhrases(toks).some((t) => statusWords.has(t) || denies(t)))) return true;
    // One word run together ("isheld", "inportfolio", "in_portfolio"),
    // unless that is an ok phrase; longer values are read by their words.
    if (/\s/.test(String(text).trim())) return false;
    const sq = squash(text);
    if (okPhrases.some((ph) => ph.join("") === sq)) return false;
    return statusWords.has(sq) || squashedDenied(sq) || squashedDenied(unleet(sq));
  };
  // A one-word value that is itself an Owner word ("held", "Position",
  // "mine"), checked even under name keys.
  const oneWordDenied = (text) => {
    const sq = squash(text);
    return /^\S+$/.test(String(text).trim()) && (statusWords.has(sq) || tokens.has(sq) || tokens.has(unleet(sq)));
  };
  // Warnings and limitations (where Owner-control state shows up): the phrase
  // check, the key check on a leading code ("TOP_PICKS_GATED: ..." or a bare
  // code), and any Owner-looking word except note_ok_words ("last trade").
  const noteOk = new Set((rule.note_ok_words || []).map((t) => String(t).toLowerCase()));
  // Words about the Owner's own trading ("stop", "exit", "paused", "ours")
  // that are fine in research text but not in a notice.
  const noteWords = new Set((rule.note_deny_words || []).map((t) => String(t).toLowerCase()));
  const words = (text) => plainText(text).split(/[^A-Za-z0-9_-]+/).filter(Boolean);
  const noteOkPhrases = (rule.note_ok_phrases || []).map((ph) => String(ph).toLowerCase().split(/[^a-z0-9_-]+/).filter(Boolean)).filter((ph) => ph.length > 1);
  const noteDenied = (text) => {
    const code = /^\s*([A-Za-z0-9_-]+)\s*(:|$)/.exec(plainText(text));
    const ws = words(text).map((w) => w.toLowerCase());
    // Words inside a note_ok_phrases phrase ("your broker") are fine there.
    const okAt = new Set();
    for (const ph of noteOkPhrases) {
      for (let i = 0; i + ph.length <= ws.length; i++) if (ph.every((p, j) => ws[i + j] === p)) ph.forEach((_, j) => okAt.add(i + j));
    }
    if (textDenied(text) || Boolean(code && denies(code[1])) || ws.some((w, i) => !okAt.has(i) && !noteOk.has(w) && denies(w))) return true;
    // The note-only words, read as key words ("TRADING_PAUSED" -> trading,
    // paused), outside the ok phrases.
    const okText = noteOkPhrases.length ? ws.filter((_, i) => !okAt.has(i)).join(" ") : String(text);
    return readings(okText).some((toks) => toks.some((t) => noteWords.has(t)));
  };
  // Error messages (short, about this call): also any single Owner-looking
  // word.
  const strictDenied = (text) => noteDenied(text) || words(text).some((w) => denies(w));
  const textExempt = rule.text_exempt || {};
  const textExemptFor = (tool) => {
    const list = [...(textExempt["*"] || []), ...(textExempt[tool] || [])];
    return (path) => list.some((e) => (e.endsWith(".*") ? path.startsWith(e.slice(0, -1)) : path === e));
  };
  return { denies, textDenied, noteDenied, strictDenied, statusDenied, oneWordDenied, shortOk, textExemptFor, exemptFor: (tool) => new Set(exempt[tool] || []) };
}

// A status-like key, by its words ("status", "statusText", "status_label",
// "type", "source", "mode", "universe"...).
const STATUS_KEY = / (status|statuses|state|states|flag|flags|tag|tags|badge|badges|label|labels|marker|markers|reason|reasons|why|role|roles|kind|kinds|bucket|buckets|category|categories|type|types|source|sources|mode|modes|origin|origins|universe|universes|action|actions|chip|chips|scope|scopes|list|lists|group|groups) /;
// A short string (one or two words) anywhere: a value in a per-stock map
// ({"NVDA": "held"}) or a chip list (["held", "bullish"]).
const SHORT_VALUE_MAX = 24;
// Keys holding names, where a word like "Holdings" or "Paper" is part of a
// company's or a sector's name.
const NAME_KEY = / (name|names|company|companies|issuer|sector|sectors|industry|industries|title|publisher|exchange|brand|fund|index|benchmark|peer|peers|competitor|competitors|constituent|constituents|member|members) /;
// A company's name by its form ("Booking Holdings", "International Paper",
// "Acme Holdings Inc."): capitalized words ending in a company word.
const looksLikeName = (v) => /^(?:[A-Z][A-Za-z0-9&'.-]*\s+){1,5}(?:Holdings?|Inc\.?|Corp\.?|Corporation|Co\.?|Company|Group|Ltd\.?|plc|PLC|Paper|Trust|Partners|LP|Bancorp|Financial|Brands|Industries|Technologies)$/.test(String(v).trim());
// Keys written inside text: "key": / 'key': (JSON or a dict, anywhere in
// the text) and key=value; plus a quantity word right before a number.
const EMBEDDED_QUOTED = /["'\u201C\u2018]([^"'\u201D\u2019\n]{1,60})["'\u201D\u2019]\s*:/g;
const EMBEDDED_ASSIGN = /(?:^|[\s,;{(&?|])([A-Za-z_][A-Za-z0-9_.-]{0,40})\s*=\s*[^\s=]/g;
const QTY_WORDS = /\b(qty|pnl|unrealized|realized|avg[ _-]?cost|cost[ _-]?basis|contracts|lots|fills|filled)\b\s*[:=]?\s*[-+$]?\d/i;
function embeddedKeyDenied(text, denier) {
  const t = plainText(text);
  for (const re of [EMBEDDED_QUOTED, EMBEDDED_ASSIGN]) {
    re.lastIndex = 0;
    for (const m of t.matchAll(re)) if (denier.denies(m[1])) return true;
  }
  return QTY_WORDS.test(t);
}

// Every string inside `value`.
function stringsIn(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (value && typeof value === "object") for (const v of Object.values(value)) stringsIn(v, out);
  return out;
}

// A copy of `value` whose text passes the Owner checks. Under a warning- or
// limitation-like key, an entry (string or object) with any string failing
// noteDenied (an Owner phrase, or a code with an Owner word) is dropped whole. Any
// other string that fails textDenied is dropped silently (links and
// text_exempt paths aside). Paths are added to `withheld`.
export function withoutDeniedText(value, denier, withheld = [], path = "", tool = "", isExempt = denier?.textExemptFor?.(tool)) {
  if (!denier) return value;
  const mark = (p) => {
    if (!withheld.includes(`${p} (text)`)) withheld.push(`${p} (text)`);
  };
  // A string the model may see as it is (true), or one to drop (false).
  // Dropped silently, not replaced with a marker: a marker would show which
  // stock had Owner text.
  // Decoded up to three times ("%2570" -> "%70" -> "p").
  const decoded = (x) => {
    let w = x;
    for (let i = 0; i < 3; i++) {
      try {
        const d = decodeURIComponent(w);
        if (d === w) break;
        w = d;
      } catch {
        break;
      }
    }
    return w.replace(/[/?&=#+._%:-]+/g, " ");
  };
  const keepString = (v0, p, key = "") => {
    if (isExempt?.(p)) return true;
    const v = v0.trim();
    // JSON inside a string: filtered like any other value; anything withheld
    // in it drops the whole string.
    if (/^[[{]/.test(v)) {
      let parsed;
      try {
        parsed = JSON.parse(v);
      } catch {}
      if (parsed && typeof parsed === "object") {
        const inner = [];
        withoutDeniedText(withoutDeniedKeys(parsed, denier.denies, new Set(), inner), denier, inner, "", tool);
        if (inner.length) return false;
      }
    }
    // A link is an address, not a statement ("...&owner=include" in an SEC
    // link), except a link to Mingstreet itself, whose host, path and query
    // name its own pages (a Top Picks tab). A site-relative link
    // ("/positions/NVDA?paper=1"), and one with no scheme
    // ("mingstreet.app/...", "//mingstreet.app/..."), counts as Mingstreet's.
    if (/^\/[^\s/]/.test(v) && !/\s/.test(v)) return !denier.strictDenied(decoded(v));
    const bare = /^(?:\/\/)?([a-z0-9-]+\.)*mingstreet\.app\.?(?:[/?#:]\S*)?$/i.test(v);
    const link = bare || /^https?:\/\/\S+$/i.test(v) ? (() => {
      try {
        return new URL(bare ? `https://${v.replace(/^\/\//, "")}` : v);
      } catch {
        return null;
      }
    })() : null;
    if (bare && !link) return false;
    if (link) {
      const host = link.hostname.replace(/\.+$/, "").toLowerCase();
      const words = decoded(`${link.pathname} ${link.search} ${link.hash}`);
      // Another site's link: only the phrase check ("toppicks"), since
      // single words are ordinary there ("...&owner=include" at the SEC).
      if (!/(^|\.)mingstreet\.app$/.test(host)) return !denier.textDenied(words.replace(/\bowners?\b/gi, " "));
      return !denier.strictDenied(`${host.replace(/\./g, " ")} ${words}`);
    }
    // A short value anywhere (a per-stock map's value, a chip): one
    // Owner-looking word is enough, as under a status key. Not names
    // ("Booking Holdings", "International Paper"), and not ordinary
    // research terms (short_ok_values: "Book Value", "Order Flow").
    // (Not links: an address is not a statement.) Keys written inside text, anywhere in it (JSON after a prefix or in a
    // code fence, "qty=5; pnl=120"): a denied key drops the whole string,
    // as does a denied quantity word followed by a number ("NVDA qty 5").
    if (embeddedKeyDenied(v, denier)) return false;
    const nameKey = NAME_KEY.test(` ${keyTokens(key).join(" ")} `);
    // Under a name key only a value that is itself one Owner word ("held").
    if (nameKey && denier.oneWordDenied?.(v)) return false;
    if (denier.statusDenied && v.length <= SHORT_VALUE_MAX && (v.split(/\s+/).length <= 2 || /^(\S\s+)+\S$/.test(v)) && !nameKey && !looksLikeName(v) && !denier.shortOk?.(v) && denier.statusDenied(v)) return false;
    return !denier.textDenied(v);
  };
  if (typeof value === "string") {
    if (keepString(value, path, path.split(".").pop())) return value;
    mark(path);
    return "";
  }
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const out = [];
    for (const v of value) {
      if (typeof v === "string") {
        if (keepString(v, path, path.split(".").pop())) out.push(v);
        else mark(path);
      } else out.push(withoutDeniedText(v, denier, withheld, path, tool, isExempt));
    }
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const p = path ? `${path}.${k}` : k;
    const check = /warn|limitation|caveat|disclaim|error|notice|banner|message|advisory|alert/i.test(k) && !isExempt?.(p) ? denier.noteDenied : null;
    // A status-like value: one Owner-looking word is enough.
    if (!check && denier.statusDenied && STATUS_KEY.test(` ${keyTokens(k).join(" ")} `) && !isExempt?.(p)) {
      const bad = (e) => typeof e === "string" && e.length <= 200 && !looksLikeName(e) && denier.statusDenied(e);
      if (Array.isArray(v) && v.some(bad)) {
        mark(p);
        out[k] = withoutDeniedText(v.filter((e) => !bad(e)), denier, withheld, p, tool, isExempt);
        continue;
      }
      if (bad(v)) {
        mark(p);
        continue;
      }
    }
    if (check) {
      const bad = (entry) => stringsIn(entry).some((t) => check(t));
      if (Array.isArray(v)) {
        const kept = v.filter((e) => !bad(e));
        if (kept.length < v.length) mark(p);
        out[k] = kept;
      } else if (bad(v)) mark(p);
      else out[k] = v;
      continue;
    }
    if (typeof v === "string") {
      if (keepString(v, p, k)) out[k] = v;
      else mark(p);
      continue;
    }
    out[k] = withoutDeniedText(v, denier, withheld, p, tool, isExempt);
  }
  return out;
}

// A copy of `value` without the keys (at any depth) that `deny` denies,
// except paths in `exempt`. Withheld paths are added to `withheld`.
export function withoutDeniedKeys(value, deny, exempt = new Set(), withheld = [], path = "") {
  if (!deny || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => withoutDeniedKeys(v, deny, exempt, withheld, path));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const p = path ? `${path}.${k}` : k;
    if (deny(k) && !exempt.has(p)) {
      if (!withheld.includes(p)) withheld.push(p);
      continue;
    }
    out[k] = withoutDeniedKeys(v, deny, exempt, withheld, p);
  }
  return out;
}

// A tool error's message, unless it may carry Owner data or a dropped code.
export function safeErrorText(message, denied, codes = []) {
  const text = String(message || "error").slice(0, 500);
  if (codes.some((c) => text.includes(c))) return "(message withheld)";
  if (denied && denied(text)) return "(message withheld)";
  return text;
}

// A copy of `value` without the objects (at any depth, inside arrays) whose
// value for one of `rules`' keys is not in that key's list.
export function withAllowedValues(value, rules, withheld = [], path = "") {
  const keys = Object.keys(rules || {}).filter((k) => k !== "_require_with" && Array.isArray(rules[k]));
  if (!keys.length || value == null || typeof value !== "object") return value;
  // `_require_with` names keys that mark an object as a listed item (a page
  // has an `id`): such an object without the ruled key counts as not allowed,
  // so an item that simply leaves `access` out isn't let through.
  const marks = Array.isArray(rules._require_with) ? rules._require_with : rules._require_with ? [rules._require_with] : [];
  const bad = (v) =>
    v && typeof v === "object" && !Array.isArray(v) &&
    keys.some((k) => (k in v ? !rules[k].includes(v[k]) : marks.some((m) => m in v)));
  const note = (p) => {
    const m = `${p} (value)`;
    if (!withheld.includes(m)) withheld.push(m);
  };
  if (Array.isArray(value)) {
    const kept = value.filter((v) => !bad(v));
    if (kept.length < value.length) note(path);
    return kept.map((v) => withAllowedValues(v, rules, withheld, path));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const p = path ? `${path}.${k}` : k;
    if (bad(v)) note(p);
    else out[k] = withAllowedValues(v, rules, withheld, p);
  }
  return out;
}

// A copy of `value` without warnings that carry one of `codes`: under any key
// that looks like a warning or a limitation ("warnings", "warning",
// "data_warnings", "Warnings", "limitations"...), an array loses each entry whose text (or JSON) contains a
// code, and any other value containing a code is dropped whole.
export function withoutWarnings(value, codes) {
  if (!codes.length || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => withoutWarnings(v, codes));
  const hit = (w) => {
    const t = typeof w === "string" ? w : JSON.stringify(w ?? null);
    // Any spelling of a code ("new_trades_stopped", "New Trades Stopped").
    const flat = t.toLowerCase().replace(/[^a-z0-9]+/g, "");
    return codes.some((c) => flat.includes(String(c).toLowerCase().replace(/[^a-z0-9]+/g, "")));
  };
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/warn|limitation|caveat|disclaim/i.test(k)) {
      if (Array.isArray(v)) out[k] = v.filter((w) => !hit(w)).map((w) => withoutWarnings(w, codes));
      else if (!hit(v)) out[k] = withoutWarnings(v, codes);
    } else out[k] = withoutWarnings(v, codes);
  }
  return out;
}

// A server tool call (web search or fetch) with no result block yet: the API
// will run it at the start of the next request.
export function hasPendingServerCall(content) {
  if (!Array.isArray(content)) return false;
  const done = new Set(content.filter((b) => typeof b?.type === "string" && b.type.endsWith("_tool_result") && b.tool_use_id).map((b) => b.tool_use_id));
  return content.some((b) => b?.type === "server_tool_use" && !done.has(b.id));
}

// A runner note: a user message, or, when the conversation already ends with
// a system message (a user turn can't follow it), more text in that message.
function pushNote(messages, text) {
  if (messages[messages.length - 1]?.role === "system") addToSystem(messages[messages.length - 1], text);
  else messages.push({ role: "user", content: text });
}

// A mid-conversation system message must follow a user turn and be last, so
// two never sit side by side: a second one is merged into the first. After an
// assistant turn (never a paused one: callers drop those first) the note goes
// as a user message.
function appendSystem(messages, text) {
  const last = messages[messages.length - 1];
  if (last?.role === "system") addToSystem(last, text);
  else if (last?.role === "user") messages.push({ role: "system", content: text });
  else messages.push({ role: "user", content: text });
}

function addToSystem(msg, text) {
  if (typeof msg.content === "string") msg.content = [{ type: "text", text: msg.content }];
  // Text goes before any tool_removal blocks, so the message reads in order.
  const i = msg.content.findIndex((b) => b?.type === "tool_removal");
  msg.content.splice(i < 0 ? msg.content.length : i, 0, { type: "text", text });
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

// The withheld key paths of a run's Mingstreet calls, for its end record.
export function withheldDetails(calls) {
  // Key paths only, capped (about 16 KB) so a run record stays small; the
  // total and a flag say when the list was cut.
  const withheld = [];
  let size = 0;
  let total = 0;
  let truncated = false;
  for (const c of calls) {
    const keys = c.withheld_keys || [];
    if (!keys.length) continue;
    total += keys.length;
    const e = { ref: String(c.ref).slice(0, 20), tool: String(c.tool).slice(0, 60), keys: keys.slice(0, 30).map((k) => String(k).slice(0, 200)) };
    if (e.keys.length < keys.length) truncated = true;
    const n = JSON.stringify(e).length;
    if (size + n > 16_000) {
      truncated = true;
      continue;
    }
    withheld.push(e);
    size += n;
  }
  return { withheld, withheld_total: total, withheld_truncated: truncated };
}
