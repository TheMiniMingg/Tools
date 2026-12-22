// runner/lib/dry.js: made-up instruments, capture and a scripted model for
// dry runs. The capture job saves the made-up capture to the data repository
// (runner/dry-capture.js) and the arms read it back like a real one, so dry
// runs exercise the capture lookup, run records, commits, settling and
// summaries without Mingstreet, Anthropic or cost. Not exercised: the
// Mingstreet filters and the Anthropic client.

export const DRY_INSTRUMENTS = ["TEST-UP", "TEST-DOWN"];

// The made-up reference capture's items, in the shape the observer saves
// (docs/INTERFACES.md section 3, saveCapture): one per instrument, with the
// quote's own time and an inline chain expiring on the horizon date.
export function dryCaptureItems({ referenceTime, horizonDate }) {
  const cap = dryCapture({ date: "", referenceTime, horizonDate });
  return Object.entries(cap.instruments).map(([subject, v]) => ({ subject, price: v.price, quote_as_of: referenceTime, source_as_of: referenceTime, chain: v.chain }));
}

export function dryCapture({ date, referenceTime, horizonDate }) {
  return {
    capture_id: `dry-${date}`,
    reference_time: referenceTime,
    instruments: {
      "TEST-UP": { price: 100, chain: { as_of: referenceTime, expiry: horizonDate, calls: [{ strike: 100, bid: 0.95, ask: 1.05, iv: 0.25 }], puts: [] } },
      "TEST-DOWN": { price: 50, chain: { as_of: referenceTime, expiry: horizonDate, calls: [], puts: [{ strike: 50, bid: 0.45, ask: 0.55, iv: 0.3 }] } },
    },
  };
}

// Arm A: reads one (made-up) Mingstreet tool first. Then commits a forecast
// for every instrument in one turn, and stops.
export function dryModel(subjects, { arm = "B" } = {}) {
  let turn = 0;
  const commitTurn = arm === "A" ? 2 : 1;
  return {
    async createMessage() {
      turn += 1;
      const usage = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
      if (turn < commitTurn) {
        return { id: `dry_${turn}`, model: "dry-run", stop_reason: "tool_use", usage, content: [{ type: "tool_use", id: "dry_tu_q", name: "mingstreet__get_live_quotes", input: {} }] };
      }
      if (turn > commitTurn) return { id: `dry_${turn}`, model: "dry-run", content: [{ type: "text", text: "" }], stop_reason: "end_turn", usage };
      return {
        id: "dry_1",
        model: "dry-run",
        stop_reason: "tool_use",
        usage,
        content: subjects.map((subject, i) => ({
          type: "tool_use",
          id: `dry_tu_${i}`,
          name: "commit_forecast",
          input: { subject, call: "NO_ACTION", p: 0.5, predicted_move_pct: 0, option: null, reasoning: "Dry run: a placeholder forecast with no research.", citations: [] },
        })),
      };
    },
  };
}
