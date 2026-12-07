// runner/lib/dry.js: made-up instruments, capture and a scripted model for
// dry runs, which exercise the whole pipeline (capture lookup, run records,
// commits to the data repository, summaries) without network calls or cost.

export const DRY_INSTRUMENTS = ["TEST-UP", "TEST-DOWN"];

export function dryCapture({ date, referenceTime, horizonDate }) {
  return {
    capture_id: `dry-${date}`,
    reference_time: referenceTime,
    instruments: {
      "TEST-UP": { price: 100, chain: { expiry: horizonDate, calls: [{ strike: 100, bid: 0.95, ask: 1.05, iv: 0.25 }], puts: [] } },
      "TEST-DOWN": { price: 50, chain: { expiry: horizonDate, calls: [], puts: [{ strike: 50, bid: 0.45, ask: 0.55, iv: 0.3 }] } },
    },
  };
}

// Commits a forecast for every instrument on its first turn, then stops.
export function dryModel(subjects) {
  let turn = 0;
  return {
    async createMessage() {
      turn += 1;
      const usage = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
      if (turn > 1) return { id: `dry_${turn}`, model: "dry-run", content: [{ type: "text", text: "" }], stop_reason: "end_turn", usage };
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
