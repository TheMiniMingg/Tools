// adapters/mingstreet/market-template.js
//
// The market forecast template the Mingstreet adapter adds to the core's
// generic yes/no forecast: the question is always "will <subject> close above
// its reference price at the horizon end?", and p is the probability of yes.
//
//   call               CALL | PUT | NO_ACTION
//   p                  P(close at horizon end > reference price), 0..1,
//                      required for every call, NO_ACTION included
//   predicted_move_pct signed percent move from the reference price
//   option             { right: 'call'|'put', strike, expiry } or null; its
//                      entry price (the bid-ask midpoint in the reference
//                      capture) is set by the system, never by the forecaster
//   reasoning          free text
//   citations          [{ ref, field, value }]: values the forecast relied on,
//                      pointing at a saved tool response by its ref
//
// A CALL with p below 0.5 or a PUT with p above 0.5 is rejected.

export const CALLS = ["CALL", "PUT", "NO_ACTION"];

export const marketTemplate = {
  name: "market-direction",
  version: 1,
  question: (subject) => `${subject} closes above its reference price at the horizon end`,
  validate,
};

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function realDate(d) {
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
}

// Size limits, so one forecast can't bloat the ledger.
export const LIMITS = { reasoning: 4000, citations: 30, ref: 500, field: 200, value: 500 };

export function validate(input, { subjects } = {}) {
  const errors = [];
  if (!input || typeof input !== "object") return ["forecast must be an object"];
  if (typeof input.subject !== "string" || !input.subject) errors.push("subject is required");
  else if (subjects && !subjects.includes(input.subject)) errors.push(`subject ${input.subject} is not on the instrument list`);
  if (!CALLS.includes(input.call)) errors.push(`call must be one of ${CALLS.join(", ")}`);
  if (!isNum(input.p) || input.p < 0 || input.p > 1) errors.push("p must be a number from 0 to 1");
  else {
    if (input.call === "CALL" && input.p < 0.5) errors.push("a CALL needs p of at least 0.5");
    if (input.call === "PUT" && input.p > 0.5) errors.push("a PUT needs p of at most 0.5");
  }
  if (!isNum(input.predicted_move_pct) || Math.abs(input.predicted_move_pct) > 100) {
    errors.push("predicted_move_pct must be a signed percent between -100 and 100");
  }
  if (input.option != null) {
    const o = input.option;
    if (typeof o !== "object") errors.push("option must be an object or null");
    else {
      if (!["call", "put"].includes(o.right)) errors.push("option.right must be 'call' or 'put'");
      if (!isNum(o.strike) || o.strike <= 0) errors.push("option.strike must be a positive number");
      if (typeof o.expiry !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.expiry) || !realDate(o.expiry)) errors.push("option.expiry must be a real date, YYYY-MM-DD");
      if (input.call === "NO_ACTION") errors.push("a NO_ACTION forecast can't name an option");
      if (input.call === "CALL" && o.right === "put") errors.push("a CALL forecast can't name a put");
      if (input.call === "PUT" && o.right === "call") errors.push("a PUT forecast can't name a call");
    }
  }
  if (typeof input.reasoning !== "string" || input.reasoning.trim().length < 10) errors.push("reasoning is required");
  else if (input.reasoning.length > LIMITS.reasoning) errors.push(`reasoning is over ${LIMITS.reasoning} characters`);
  if (input.citations != null) {
    if (!Array.isArray(input.citations)) errors.push("citations must be a list");
    else if (input.citations.length > LIMITS.citations) errors.push(`at most ${LIMITS.citations} citations`);
    else
      input.citations.forEach((c, i) => {
        if (!c || typeof c.ref !== "string" || typeof c.field !== "string") errors.push(`citations[${i}] needs ref and field`);
        else if (c.ref.length > LIMITS.ref || c.field.length > LIMITS.field) errors.push(`citations[${i}]: ref is at most ${LIMITS.ref} characters and field at most ${LIMITS.field}`);
        else if (c.value !== undefined && JSON.stringify(c.value).length > LIMITS.value) errors.push(`citations[${i}].value is over ${LIMITS.value} characters`);
      });
  }
  return errors;
}

// Entry price for a named option: the bid-ask midpoint in the reference
// capture's chain for that expiry and strike, with the spread recorded.
export function optionEntry(option, chain) {
  const c = chain?.results && !chain.calls ? chain.results : chain;
  if (!option || !c) return null;
  if (c.expiry !== option.expiry) return { status: "missing", reason: `capture holds the ${c.expiry || "unknown"} expiry, not ${option.expiry}` };
  const side = option.right === "call" ? c.calls : c.puts;
  const row = (side || []).find((r) => r.strike === option.strike);
  if (!row) return { status: "missing", reason: `strike ${option.strike} not in the captured chain` };
  if (!(isNum(row.bid) && isNum(row.ask)) || row.ask <= 0 || row.bid < 0 || row.ask < row.bid) {
    return { status: "missing", reason: "no usable bid and ask in the capture" };
  }
  const multiplier = isNum(row.multiplier) ? row.multiplier : isNum(c.multiplier) ? c.multiplier : 100;
  return {
    status: "ok",
    entry_price: (row.bid + row.ask) / 2,
    bid: row.bid,
    ask: row.ask,
    spread: row.ask - row.bid,
    multiplier,
    multiplier_source: isNum(row.multiplier) || isNum(c.multiplier) ? "chain" : "standard_us_equity_option",
    chain_as_of: typeof c.as_of === "string" ? c.as_of : null,
  };
}
