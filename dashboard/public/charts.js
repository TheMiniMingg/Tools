/* Integrity dashboard: charts. Plain SVG drawn from snapshot numbers; each
   chart has a text alternative (a table or an aria-label) on the page. */
(function () {
  'use strict';
  const IX = window.IX;
  const { isNum, sbrier, shortDay, esc } = IX;
  const nice = (v) => [0.01, 0.02, 0.025, 0.03, 0.04, 0.05, 0.06, 0.08, 0.1, 0.15, 0.2].find((n) => n >= v) || Math.ceil(v * 10) / 10;
  const tick = (v) => (v === 0 ? '0' : sbrier(v).replace(/0+$/, '').replace(/\.$/, ''));

  // Interval figure: Arm A minus Arm B, zero marked; left of zero favours Arm A.
  IX.drawCI = (el, d) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth;
    if (!d || !isNum(d.mean) || !d.ci95) { svg.innerHTML = `<text x="${W / 2}" y="60" text-anchor="middle">No interval yet: it needs settled pairs on at least two days.</text>`; return; }
    const lim = nice(Math.max(Math.abs(d.ci95[0]), Math.abs(d.ci95[1]), Math.abs(d.mean)) * 1.08);
    const L = 18, R = W - 18, x = (v) => L + (v + lim) / (2 * lim) * (R - L), y = 64;
    const ticks = [-lim, -lim / 2, 0, lim / 2, lim];
    const lo = x(d.ci95[0]), hi = x(d.ci95[1]);
    svg.innerHTML = `
      <text x="${L}" y="18">${W < 440 ? '← Arm A better' : '← Arm A more accurate'}</text><text x="${R}" y="18" text-anchor="end">${W < 440 ? 'Arm B better →' : 'Arm B more accurate →'}</text>
      <line class="axis" x1="${L}" x2="${R}" y1="${y + 30}" y2="${y + 30}"/>
      ${ticks.map((t) => `<line class="axis" x1="${x(t)}" x2="${x(t)}" y1="${y + 30}" y2="${y + 35}"/><text x="${x(t)}" y="${y + 52}" text-anchor="middle">${tick(t)}</text>`).join('')}
      <line x1="${x(0)}" x2="${x(0)}" y1="28" y2="${y + 30}" class="zero"/>
      <rect x="${lo}" y="${y - 7}" width="${Math.max(2, hi - lo)}" height="14" rx="7" class="band"/>
      <circle cx="${x(d.mean)}" cy="${y}" r="7" class="dot"/>
      <text class="ink" x="${Math.min(R - 40, Math.max(L + 40, x(d.mean)))}" y="${y - 16}" text-anchor="middle">${sbrier(d.mean)}</text>
      <text x="${lo}" y="${y + 22}" text-anchor="${lo < L + 34 ? 'start' : 'middle'}">${sbrier(d.ci95[0])}</text>
      <text x="${hi}" y="${y + 22}" text-anchor="${hi > R - 34 ? 'end' : 'middle'}">${sbrier(d.ci95[1])}</text>
      <text x="${(L + R) / 2}" y="${y + 70}" text-anchor="middle" class="lbl">Arm A minus Arm B, Brier score difference (dot) and 95% interval (band)</text>`;
  };

  // Running Brier score by day; days with no pairs are marked on the axis.
  IX.drawLine = (el, series, opts = {}) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth, H = el.clientHeight;
    if (!series.length) { svg.innerHTML = W < 520 ? `<text x="${W / 2}" y="${H / 2 - 9}" text-anchor="middle">Not enough data yet: the first point</text><text x="${W / 2}" y="${H / 2 + 9}" text-anchor="middle">appears after the first settled pair.</text>` : `<text x="${W / 2}" y="${H / 2}" text-anchor="middle">Not enough data yet: the first point appears after the first settled pair.</text>`; return; }
    const narrow = W < 520;
    const m = { l: 52, r: narrow ? 64 : 120, t: 20, b: 38 };
    const keys = opts.benchmarks ? ['A', 'B', 'history', 'options', 'coin'] : ['A', 'B', 'coin'];
    const vals = series.flatMap((p) => keys.map((k) => p[k])).filter(isNum);
    const span = Math.max(...vals) - Math.min(...vals);
    const step = [0.005, 0.01, 0.02, 0.025, 0.05, 0.1].find((x) => x * 4 >= span + 0.006) || 0.1;
    const lo = Math.floor((Math.min(...vals) - 0.002) / step) * step, hi = Math.ceil((Math.max(...vals) + 0.002) / step) * step;
    const ticksN = Math.round((hi - lo) / step);
    const dates = Array.from(new Set(series.map((p) => p.date).concat(opts.gaps || []))).sort();
    const n = dates.length;
    const xi = (d) => { const i = dates.indexOf(d); return m.l + (n === 1 ? (W - m.l - m.r) / 2 : i / (n - 1) * (W - m.l - m.r)); };
    const y = (v) => m.t + (hi - v) / (hi - lo) * (H - m.t - m.b);
    let g = '';
    for (let i = 0; i <= ticksN; i++) { const v = lo + step * i; g += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end">${v.toFixed(step < 0.01 ? 3 : 2)}</text>`; }
    const every = Math.max(1, Math.ceil(n / (narrow ? 4 : 8)));
    dates.forEach((d, i) => { if (i % every === 0 || i === n - 1) { if (i !== n - 1 && n - 1 - i < every && i % every === 0 && i !== 0) return; g += `<text x="${xi(d)}" y="${H - 12}" text-anchor="middle">${shortDay(d)}</text>`; } });
    for (const d of opts.gaps || []) g += `<line x1="${xi(d)}" x2="${xi(d)}" y1="${m.t}" y2="${H - m.b}" class="gap"/><text x="${xi(d)}" y="${H - m.b + 12}" text-anchor="middle" class="gap-t">no pairs</text>`;
    const style = { A: ['var(--arm-a)', '', 2.5, 'Arm A'], B: ['var(--arm-b)', '7 4', 2.5, 'Arm B'], history: ['var(--muted)', '2 3', 1.5, 'History'], options: ['var(--muted)', '6 3 2 3', 1.5, 'Options'], coin: ['var(--line-strong)', '', 1.25, 'Coin flip'] };
    const ends = [];
    for (const k of keys) {
      const ptsList = series.filter((p) => isNum(p[k])).map((p) => `${xi(p.date)},${y(p[k])}`);
      const [col, dash, w, name] = style[k];
      g += `<polyline fill="none" stroke="${col}" stroke-width="${w}" ${dash ? `stroke-dasharray="${dash}"` : ''} stroke-linejoin="round" points="${ptsList.join(' ')}"/>`;
      if (k === 'A' || k === 'B') g += series.map((p) => (isNum(p[k]) ? (k === 'A' ? `<rect x="${xi(p.date) - 3.5}" y="${y(p[k]) - 3.5}" width="7" height="7" fill="${col}"/>` : `<circle cx="${xi(p.date)}" cy="${y(p[k])}" r="3.5" fill="var(--surface)" stroke="${col}" stroke-width="2"/>`) : '')).join('');
      const last = series[series.length - 1][k];
      if (isNum(last)) ends.push({ k, y: y(last), name, col: k === 'A' || k === 'B' ? col : 'var(--muted)', v: last });
    }
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 15) ends[i].y = ends[i - 1].y + 15;
    for (const e of ends) g += `<text x="${W - m.r + 8}" y="${e.y + 4}" style="fill:${e.col};font-weight:${e.k === 'A' || e.k === 'B' ? 650 : 500}">${narrow ? e.name.replace('Coin flip', 'Coin') : `${e.name} ${e.v.toFixed(4)}`}</text>`;
    g += `<text x="${m.l}" y="${m.t - 8}" style="font-size:11.5px">Brier score, lower is better</text>`;
    svg.innerHTML = g;
  };

  IX.drawCal = (el, cal) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth, H = el.clientHeight;
    const m = { l: 48, r: 16, t: 12, b: 40 };
    const S = Math.min(W - m.l - m.r, H - m.t - m.b);
    m.l = Math.max(m.l, (W - S) / 2);
    const x = (v) => m.l + v * S, y = (v) => m.t + (1 - v) * S;
    let g = '';
    for (const v of [0, 0.25, 0.5, 0.75, 1]) g += `<line class="grid" x1="${x(0)}" x2="${x(1)}" y1="${y(v)}" y2="${y(v)}"/><text x="${x(0) - 6}" y="${y(v) + 4}" text-anchor="end">${v * 100}%</text><text x="${x(v)}" y="${y(0) + 16}" text-anchor="middle">${v * 100}%</text>`;
    g += `<line x1="${x(0)}" y1="${y(0)}" x2="${x(1)}" y2="${y(1)}" stroke="var(--control)" stroke-width="1.5" stroke-dasharray="4 4"/><text x="${x(0.97)}" y="${y(0.97) - 6}" text-anchor="end" class="lbl">well calibrated</text>`;
    g += `<text x="${x(0.5)}" y="${y(0) + 34}" text-anchor="middle">Forecast chance the price ends higher</text>`;
    g += `<text x="${x(0) + 4}" y="${y(1) + 12}">Share that ended higher</text>`;
    let any = false;
    for (const arm of ['A', 'B']) {
      const pts = (cal[arm] || []).filter((b) => b.n);
      if (pts.length) any = true;
      const col = arm === 'A' ? 'var(--arm-a)' : 'var(--arm-b)';
      g += `<polyline fill="none" stroke="${col}" stroke-width="2" ${arm === 'B' ? 'stroke-dasharray="7 4"' : ''} points="${pts.map((b) => `${x(b.mean_p)},${y(b.freq)}`).join(' ')}"/>`;
      g += pts.map((b) => { const r = 3 + Math.sqrt(b.n) * 0.6; return arm === 'A' ? `<rect x="${x(b.mean_p) - r}" y="${y(b.freq) - r}" width="${2 * r}" height="${2 * r}" fill="${col}" fill-opacity=".85"/>` : `<circle cx="${x(b.mean_p)}" cy="${y(b.freq)}" r="${r}" fill="var(--surface)" stroke="${col}" stroke-width="2"/>`; }).join('');
    }
    if (!any) g += `<text x="${x(0.5)}" y="${y(0.5)}" text-anchor="middle">No settled forecasts yet</text>`;
    g += `<rect x="${x(1) - 96}" y="${y(0) - 50}" width="10" height="10" fill="var(--arm-a)"/><text x="${x(1) - 80}" y="${y(0) - 41}">Arm A</text><circle cx="${x(1) - 91}" cy="${y(0) - 22}" r="5" fill="none" stroke="var(--arm-b)" stroke-width="2"/><text x="${x(1) - 80}" y="${y(0) - 18}">Arm B</text>`;
    svg.innerHTML = g;
  };

  // Daily spend, stacked by arm. Arm B is hatched so the arms differ without colour;
  // the day cap in force each day is drawn as a step line.
  IX.drawSpend = (el, days) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth, H = el.clientHeight;
    if (!days.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle">No runs this month yet.</text>`; return; }
    const m = { l: 46, r: 12, t: 30, b: 30 };
    const top = Math.max(...days.map((d) => Math.max(d.cap, d.A + d.B)));
    const stepV = top > 6 ? 2 : 1, hi = Math.ceil(top * 1.12 / stepV) * stepV;
    const n = days.length, slot = (W - m.l - m.r) / n, bw = Math.min(34, slot * 0.6);
    const y = (v) => m.t + (1 - v / hi) * (H - m.t - m.b);
    let g = '<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--arm-b)" fill-opacity=".35"/><line x1="0" y1="0" x2="0" y2="6" stroke="var(--arm-b)" stroke-width="3"/></pattern></defs>';
    for (let v = 0; v <= hi + 1e-9; v += stepV) g += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">$${v}</text>`;
    const showVals = slot > 44;
    days.forEach((d, i) => {
      const cx = m.l + slot * i + slot / 2;
      g += `<rect x="${cx - bw / 2}" y="${y(d.A)}" width="${bw}" height="${y(0) - y(d.A)}" fill="var(--arm-a)"/>`;
      g += `<rect x="${cx - bw / 2}" y="${y(d.A + d.B)}" width="${bw}" height="${y(d.A) - y(d.A + d.B)}" fill="url(#hatch)" stroke="var(--arm-b)" stroke-width="1"/>`;
      if (showVals) g += `<text x="${cx}" y="${y(d.A + d.B) - 5}" text-anchor="middle" class="ink" style="font-size:11px">$${(d.A + d.B).toFixed(2)}</text>`;
      const capY = y(d.cap);
      g += `<line x1="${m.l + slot * i + 2}" x2="${m.l + slot * (i + 1) - 2}" y1="${capY}" y2="${capY}" class="capline"/>`;
      if (W > 480 || i % 2 === 0) g += `<text x="${cx}" y="${H - 10}" text-anchor="middle">${shortDay(d.date)}</text>`;
    });
    g += `<rect x="${m.l}" y="4" width="11" height="11" fill="var(--arm-a)"/><text x="${m.l + 16}" y="14">Arm A</text><rect x="${m.l + 70}" y="4" width="11" height="11" fill="url(#hatch)" stroke="var(--arm-b)"/><text x="${m.l + 86}" y="14">Arm B (hatched)</text><line x1="${m.l + 196}" x2="${m.l + 216}" y1="10" y2="10" class="capline"/><text x="${m.l + 222}" y="14">Day cap</text>`;
    svg.innerHTML = g;
  };
  IX.chartEsc = esc;
})();

// ---------------------------------------------------------------- explore charts
(function () {
  'use strict';
  const IX = window.IX;
  const { isNum, sbrier, shortDay, dayLabel, esc } = IX;
  const nice = (v) => [0.01, 0.02, 0.025, 0.03, 0.04, 0.05, 0.06, 0.08, 0.1, 0.15, 0.2, 0.3, 0.4].find((n) => n >= v) || Math.ceil(v * 10) / 10;
  const tick = (v) => (v === 0 ? '0' : sbrier(v).replace(/0+$/, '').replace(/\.$/, ''));
  const tip = (s) => ` data-tip="${esc(s)}"`;
  const ivl = (r) => (r.ci95 ? `95% interval ${sbrier(r.ci95[0])} to ${sbrier(r.ci95[1])}` : 'no interval: needs pairs on at least two days');
  // Diverging fill: Arm A's colour below zero, Arm B's above, a neutral grey at zero.
  IX.divFill = (v, cap) => { if (!isNum(v)) return 'none'; const t = Math.round(Math.min(1, Math.abs(v) / cap) * 100); return `color-mix(in oklab, var(${v < 0 ? '--arm-a' : '--arm-b'}) ${t}%, var(--div-mid))`; };

  // Forest plot: one row per condition, A minus B with its day-clustered interval, on one shared scale,
  // with the overall result as a reference line. Rows with too few days show no interval.
  IX.drawForest = (el, groups, overall, minDays) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth;
    const narrow = W < 640;
    const ok = (r) => r.ci95 && r.days >= minDays;
    const rows = groups.flatMap((g) => g.rows);
    const ext = Math.max(0.01, Math.abs(overall.mean || 0), ...(overall.ci95 || []).map(Math.abs), ...rows.filter((r) => isNum(r.mean)).map((r) => Math.abs(r.mean)), ...rows.filter(ok).flatMap((r) => r.ci95.map(Math.abs)));
    const lim = nice(ext * 1.05);
    const L = narrow ? 18 : 300, R = W - 18;
    const x = (v) => L + (Math.max(-lim, Math.min(lim, v)) + lim) / (2 * lim) * (R - L);
    const rowH = narrow ? 44 : 28, headH = 30;
    let yy = 30, g = '';
    const top = yy;
    const cys = []; // each row's plot line: on a narrow screen the guide lines are drawn only there, clear of the labels
    const daysW = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;
    for (const grp of groups) {
      g += `<text x="14" y="${yy + 18}" class="ink">${esc(grp.label)}</text>`;
      yy += headH;
      for (const r of grp.rows) {
        const cy = narrow ? yy + 28 : yy + rowH / 2;
        cys.push(cy);
        g += `<text class="rowl" x="${narrow ? 14 : 22}" y="${narrow ? yy + 12 : cy + 4}">${esc(r.label)} <tspan class="muted-t">(${r.pairs}, ${daysW(r.days)})</tspan></text>`;
        if (isNum(r.mean) && ok(r)) {
          const lo = x(r.ci95[0]), hi = x(r.ci95[1]);
          g += `<line x1="${lo}" x2="${hi}" y1="${cy}" y2="${cy}" class="ci-line"/>`;
          g += r.ci95[0] < -lim ? `<path d="M${lo + 6},${cy - 5} L${lo},${cy} L${lo + 6},${cy + 5}" class="ci-line" fill="none"/>` : `<line x1="${lo}" x2="${lo}" y1="${cy - 5}" y2="${cy + 5}" class="ci-line"/>`;
          g += r.ci95[1] > lim ? `<path d="M${hi - 6},${cy - 5} L${hi},${cy} L${hi - 6},${cy + 5}" class="ci-line" fill="none"/>` : `<line x1="${hi}" x2="${hi}" y1="${cy - 5}" y2="${cy + 5}" class="ci-line"/>`;
          g += `<circle cx="${x(r.mean)}" cy="${cy}" r="5" class="dot ring"/>`;
        } else g += `<text x="${L + 8}" y="${cy + 4}" class="muted-t">${r.pairs ? `too few days for an interval (${daysW(r.days)})` : 'no pairs'}</text>`;
        g += `<rect x="0" y="${yy}" width="${W}" height="${rowH}" fill="transparent"${tip(`${r.label}: ${r.pairs} pairs on ${daysW(r.days)}. A minus B ${sbrier(r.mean)}; ${ok(r) ? ivl(r) : `no interval shown: fewer than ${minDays} days`}${ok(r) && (r.ci95[0] < -lim || r.ci95[1] > lim) ? ' (runs off the scale)' : ''}.`)}/>`;
        yy += rowH;
      }
    }
    const axisY = yy + 6;
    const ticks = [-lim, -lim / 2, 0, lim / 2, lim];
    const ov = isNum(overall.mean) ? x(overall.mean) : null;
    const vline = (xv, cls) => (narrow
      ? cys.map((cy) => `<line x1="${xv}" x2="${xv}" y1="${cy - 9}" y2="${cy + 9}" class="${cls}"/>`).join('') + `<line x1="${xv}" x2="${xv}" y1="${axisY - 9}" y2="${axisY}" class="${cls}"/>`
      : `<line x1="${xv}" x2="${xv}" y1="${top}" y2="${axisY}" class="${cls}"/>`);
    g = `<text x="${L}" y="16">← Arm A better</text><text x="${R}" y="16" text-anchor="end">Arm B better →</text>`
      + ticks.map((t) => vline(x(t), 'grid')).join('')
      + vline(x(0), 'zero')
      + (ov != null ? vline(ov, 'overall') : '') + g
      + `<line class="axis" x1="${L}" x2="${R}" y1="${axisY}" y2="${axisY}"/>`
      + ticks.map((t, i) => `<text x="${x(t)}" y="${axisY + 18}" text-anchor="${i === 0 ? 'start' : i === ticks.length - 1 ? 'end' : 'middle'}">${tick(t)}</text>`).join('')
      + (ov != null ? `<text x="${ov}" y="${axisY + 34}" text-anchor="middle" class="ink">overall ${sbrier(overall.mean)}</text>` : '')
      + `<text x="${(L + R) / 2}" y="${axisY + 54}" text-anchor="middle" class="lbl">Arm A minus Arm B, Brier score (dot) and 95% interval (line)</text>`;
    const H = axisY + 64;
    if (Math.abs(el.clientHeight - H) > 1) el.style.height = H + 'px';
    svg.innerHTML = g;
  };

  // Heat map: instruments down, days across; each cell is one pair's A minus B. Days with no pairs are striped.
  IX.drawHeat = (el, grid, cap) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth;
    const days = grid.days, subs = grid.subjects, gaps = grid.gaps || [];
    if (!days.length) { svg.innerHTML = `<text x="${W / 2}" y="40" text-anchor="middle">No pairs yet</text>`; return; }
    const L = 52, R = 8, T = 8, ch = 16, gap = 1;
    const cw = (W - L - R) / days.length;
    const by = {}; for (const c of grid.cells) by[c.subject + '|' + c.date] = c;
    let g = '<defs><pattern id="gapstripe" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="var(--line-strong)" stroke-width="2"/></pattern></defs>';
    const gridH = subs.length * (ch + gap) - gap;
    days.forEach((d, j) => { if (gaps.includes(d)) g += `<rect x="${L + j * cw}" y="${T}" width="${Math.max(2, cw)}" height="${gridH}" fill="url(#gapstripe)"${tip(`${dayLabel(d)}: no pairs at all that day (a run failed or nothing settled)`)}/>`; });
    subs.forEach((sym, i) => {
      const y = T + i * (ch + gap);
      g += `<a href="#/instrument/${encodeURIComponent(sym)}" tabindex="-1"><text x="${L - 8}" y="${y + ch - 4}" text-anchor="end" class="lnk">${esc(sym)}</text></a>`;
      days.forEach((d, j) => {
        if (gaps.includes(d)) return;
        const c = by[sym + '|' + d], xx = L + j * cw;
        if (c) g += `<rect x="${xx + (cw > 4 ? 0.5 : 0)}" y="${y}" width="${Math.max(1, cw - (cw > 4 ? 1 : 0))}" height="${ch}" rx="${cw > 8 ? 2 : 0}" style="fill:${IX.divFill(c.diff, cap)}"${tip(`${sym}, ${dayLabel(d)}: Arm A ${c.a.toFixed(4)}, Arm B ${c.b.toFixed(4)}, A minus B ${sbrier(c.diff)}`)}/>`;
        else g += `<rect x="${xx + 0.5}" y="${y + 0.5}" width="${Math.max(1, cw - 1)}" height="${ch - 1}" class="cell-none"${tip(`${sym}, ${dayLabel(d)}: no pair (late, contaminated, disputed, not settled or missing)`)}/>`;
      });
    });
    const by0 = T + subs.length * (ch + gap) + 4;
    const every = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor((W - L) / 70))));
    days.forEach((d, j) => { if (j % every === 0) g += `<text x="${L + j * cw + cw / 2}" y="${by0 + 12}" text-anchor="${j === 0 ? 'start' : 'middle'}">${shortDay(d)}</text>`; });
    const lw = Math.min(360, W - L - 90), lx = L, ly = by0 + 30, steps = 21;
    for (let k = 0; k < steps; k++) { const v = -cap + (2 * cap * k) / (steps - 1); g += `<rect x="${lx + k * lw / steps}" y="${ly}" width="${lw / steps + 0.5}" height="10" style="fill:${IX.divFill(v, cap)}"/>`; }
    g += lw >= 300 ? `<text x="${lx}" y="${ly + 26}">← A better (${tick(-cap)})</text><text x="${lx + lw / 2}" y="${ly + 26}" text-anchor="middle">0</text><text x="${lx + lw}" y="${ly + 26}" text-anchor="end">(${tick(cap)}) B better →</text>` : `<text x="${lx}" y="${ly + 26}">← A better</text><text x="${lx + lw}" y="${ly + 26}" text-anchor="end">B better →</text>`;
    g += `<rect x="${lx + lw + 16}" y="${ly}" width="10" height="10" class="cell-none"/><text x="${lx + lw + 32}" y="${ly + 9}">${W < 440 ? 'none' : 'no pair'}</text>`;
    const H = ly + 34;
    if (Math.abs(el.clientHeight - H) > 1) el.style.height = H + 'px';
    svg.innerHTML = g;
  };

  // Rolling difference: one series, its interval as a band, zero marked.
  IX.drawRoll = (el, roll) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth, H = el.clientHeight;
    const minDays = Math.min(5, Math.max(0, ...roll.map((r) => r.window_days)));
    const pts = roll.filter((r) => isNum(r.mean) && r.window_days >= minDays && r.ci95);
    if (pts.length < 2) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle">Needs pairs on at least ${minDays + 1} days.</text>`; return; }
    const m = { l: 56, r: 14, t: 26, b: 30 };
    const vals = pts.flatMap((r) => (r.ci95 ? r.ci95 : [r.mean])).concat([0]);
    const lim = nice(Math.max(...vals.map(Math.abs)) * 1.05);
    const n = pts.length, xi = (i) => m.l + (n === 1 ? 0 : i / (n - 1)) * (W - m.l - m.r), y = (v) => m.t + (lim - v) / (2 * lim) * (H - m.t - m.b);
    let g = '';
    const rt = String(lim / 2).length > 5 ? [-lim, 0, lim] : [-lim, -lim / 2, 0, lim / 2, lim];
    for (const t of rt) g += `<line class="${t === 0 ? 'zero' : 'grid'}" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/><text x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end">${tick(t)}</text>`;
    const withCI = pts.map((r, i) => [i, r]).filter(([, r]) => r.ci95);
    if (withCI.length > 1) g += `<path class="band-area" d="M${withCI.map(([i, r]) => `${xi(i)},${y(r.ci95[1])}`).join(' L')} L${withCI.slice().reverse().map(([i, r]) => `${xi(i)},${y(r.ci95[0])}`).join(' L')} Z"/>`;
    g += `<polyline fill="none" stroke="var(--ink-strong)" stroke-width="2" stroke-linejoin="round" points="${pts.map((r, i) => `${xi(i)},${y(r.mean)}`).join(' ')}"/>`;
    const every = Math.max(1, Math.ceil(n / (W < 520 ? 4 : 8)));
    pts.forEach((r, i) => { if (i % every === 0 && xi(n - 1) - xi(i) > 64) g += `<text x="${xi(i)}" y="${H - 10}" text-anchor="${i === 0 ? 'start' : 'middle'}">${shortDay(r.date)}</text>`; });
    g += `<text x="${xi(n - 1)}" y="${H - 10}" text-anchor="end">${shortDay(pts[n - 1].date)}</text>`;
    g += `<text x="${m.l}" y="${m.t - 10}" style="font-size:11.5px">${W < 560 ? 'Below 0: Arm A better' : `Below 0: Arm A better over the last 10 days${minDays > 1 ? ` (starts once ${minDays} days have pairs)` : ''}`}</text>`;
    const slot = (W - m.l - m.r) / Math.max(1, n - 1);
    pts.forEach((r, i) => { g += `<rect x="${xi(i) - slot / 2}" y="${m.t}" width="${slot}" height="${H - m.t - m.b}" fill="transparent" class="hov" data-x="${xi(i)}"${tip(`${dayLabel(r.from)} to ${dayLabel(r.date)} (${r.window_days} days, ${r.pairs} pairs): A minus B ${sbrier(r.mean)}, ${ivl(r)}`)}/>`; });
    g += `<line class="xhair" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" style="display:none"/>`;
    svg.innerHTML = g;
  };

  // Small multiples, one per arm, on shared scales.
  const panels = (W, gapX) => { const two = W >= 560; const pw = two ? (W - gapX) / 2 : W; return { two, pw, ox: (k) => (two ? k * (pw + gapX) : 0), oy: (k, ph) => (two ? 0 : k * ph) }; };
  IX.drawHist = (el, conf) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth;
    const pn = panels(W, 28), ph = 196;
    const top = Math.max(1, ...['A', 'B'].flatMap((a) => conf[a].map((b) => b.n)));
    const step = [5, 10, 20, 25, 50, 100].find((s) => s * 4 >= top) || 100, hi = Math.ceil(top / step) * step;
    let g = '<defs><pattern id="hatch2" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--arm-b)" fill-opacity=".35"/><line x1="0" y1="0" x2="0" y2="6" stroke="var(--arm-b)" stroke-width="3"/></pattern></defs>';
    const name = IX.pages.bandName;
    ['A', 'B'].forEach((arm, k) => {
      const ox = pn.ox(k), oy = pn.oy(k, ph + 10), m = { l: 40, r: 14, t: 26, b: 40 };
      const bins = conf[arm], bw = (pn.pw - m.l - m.r) / bins.length;
      const y = (v) => oy + m.t + (1 - v / hi) * (ph - m.t - m.b);
      g += `<text x="${ox + m.l}" y="${oy + 14}" class="ink">Arm ${arm}</text>`;
      for (let v = 0; v <= hi; v += step) g += `<line class="grid" x1="${ox + m.l}" x2="${ox + pn.pw - m.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${ox + m.l - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
      bins.forEach((b, i) => {
        const bx = ox + m.l + i * bw;
        if (b.n) g += `<path d="M${bx + 1},${y(0)} V${y(b.n) + 3} Q${bx + 1},${y(b.n)} ${bx + 4},${y(b.n)} H${bx + bw - 4} Q${bx + bw - 1},${y(b.n)} ${bx + bw - 1},${y(b.n) + 3} V${y(0)} Z" fill="${arm === 'A' ? 'var(--arm-a)' : 'url(#hatch2)'}"${arm === 'B' ? ' stroke="var(--arm-b)" stroke-width="1"' : ''}/>`;
        g += `<rect x="${bx}" y="${oy + m.t}" width="${bw}" height="${ph - m.t - m.b}" fill="transparent"${tip(`Arm ${arm}: ${b.n} forecasts, ${name(b).replace(/^U/, 'u')}`)}/>`;
        if (i >= 1 && i % 2 === 1) g += `<text x="${bx}" y="${oy + ph - m.b + 16}" text-anchor="middle">${Math.round(b.lo * 100)}%</text>`;
      });
      const i50 = bins.findIndex((b) => Math.abs(b.lo - 0.5) < 1e-9);
      g += `<line x1="${ox + m.l + i50 * bw}" x2="${ox + m.l + i50 * bw}" y1="${oy + m.t}" y2="${y(0)}" class="zero" stroke-dasharray="3 3"/>`;
      g += `<text x="${ox + m.l + i50 * bw}" y="${oy + ph - 6}" text-anchor="middle">${pn.two || k === 1 ? 'Chance the price ends higher (ends are open)' : ''}</text>`;
    });
    const H = pn.two ? ph : 2 * ph + 10;
    if (Math.abs(el.clientHeight - H) > 1) el.style.height = H + 'px';
    svg.innerHTML = g;
  };

  IX.drawScatter = (el, moves) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth;
    const pn = panels(W, 32), ph = 280;
    const pts = ['A', 'B'].flatMap((a) => moves[a].points);
    const stepFor = (v) => [0.25, 0.5, 1, 2, 4, 5, 10].find((s) => s * 3 >= v) || 10;
    const xs = stepFor(Math.max(0.1, ...pts.map((p) => Math.abs(p.forecast)))), ys = stepFor(Math.max(0.1, ...pts.map((p) => Math.abs(p.actual))));
    const xl = Math.ceil(Math.max(0.1, ...pts.map((p) => Math.abs(p.forecast))) / xs) * xs, yl = Math.ceil(Math.max(0.1, ...pts.map((p) => Math.abs(p.actual))) / ys) * ys;
    const fmt = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}%`;
    let g = '';
    ['A', 'B'].forEach((arm, k) => {
      const ox = pn.ox(k), oy = pn.oy(k, ph + 16), m = { l: 46, r: 10, t: 26, b: 40 };
      const x = (v) => ox + m.l + (v + xl) / (2 * xl) * (pn.pw - m.l - m.r), y = (v) => oy + m.t + (yl - v) / (2 * yl) * (ph - m.t - m.b);
      const mv = moves[arm];
      g += `<text x="${ox + m.l}" y="${oy + 14}" class="ink">Arm ${arm}</text><text x="${ox + pn.pw - m.r}" y="${oy + 14}" text-anchor="end">correlation ${isNum(mv.corr) ? mv.corr.toFixed(2) : '–'}</text>`;
      for (let v = -yl; v <= yl + 1e-9; v += ys) g += `<line class="${Math.abs(v) < 1e-9 ? 'axis' : 'grid'}" x1="${x(-xl)}" x2="${x(xl)}" y1="${y(v)}" y2="${y(v)}"/><text x="${x(-xl) - 6}" y="${y(v) + 4}" text-anchor="end">${fmt(v)}</text>`;
      for (let v = -xl; v <= xl + 1e-9; v += xs) g += `<line class="${Math.abs(v) < 1e-9 ? 'axis' : 'grid'}" y1="${y(-yl)}" y2="${y(yl)}" x1="${x(v)}" x2="${x(v)}"/>${(Math.abs(v / xs) % 2 === 0 || pn.pw > 420) && Math.abs(v) < xl - 1e-9 ? `<text x="${x(v)}" y="${y(-yl) + 15}" text-anchor="middle">${fmt(v)}</text>` : ''}`;
      const lo = Math.max(-xl, -yl), hi = Math.min(xl, yl);
      g += `<line x1="${x(lo)}" y1="${y(lo)}" x2="${x(hi)}" y2="${y(hi)}" stroke="var(--control)" stroke-dasharray="4 4"/>`;
      g += mv.points.map((p) => `<circle cx="${x(p.forecast)}" cy="${y(p.actual)}" r="3" class="pt ${arm === 'A' ? 'a' : 'b'}"${tip(`${p.subject}, ${dayLabel(p.date)}, Arm ${arm}: forecast move ${fmt(p.forecast)}, actual ${fmt(p.actual)}`)}/>`).join('');
      g += `<text x="${(x(-xl) + x(xl)) / 2}" y="${oy + ph - 6}" text-anchor="middle">Forecast move</text>`;
      g += `<text x="${x(-xl) + 4}" y="${y(yl) + 12}">Actual move</text>`;
    });
    const H = pn.two ? ph : 2 * ph + 16;
    if (Math.abs(el.clientHeight - H) > 1) el.style.height = H + 'px';
    svg.innerHTML = g;
  };

  // One instrument's pairs by day: bars below zero (Arm A better) in Arm A's colour.
  IX.drawDiffBars = (el, cells) => {
    const svg = el.querySelector('svg'); const W = el.clientWidth, H = el.clientHeight;
    if (!cells.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle">No pairs yet</text>`; return; }
    const m = { l: 56, r: 10, t: 22, b: 28 };
    const lim = nice(Math.max(...cells.map((c) => Math.abs(c.diff))) * 1.05);
    const n = cells.length, slot = (W - m.l - m.r) / n, bw = Math.max(2, Math.min(18, slot - 2));
    const y = (v) => m.t + (lim - v) / (2 * lim) * (H - m.t - m.b);
    let g = '';
    for (const t of [-lim, 0, lim]) g += `<line class="${t === 0 ? 'zero' : 'grid'}" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/><text x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end">${tick(t)}</text>`;
    cells.forEach((c, i) => {
      const cx = m.l + slot * i + slot / 2, y0 = y(0), y1 = y(c.diff);
      const top = Math.min(y0, y1), h = Math.max(1, Math.abs(y1 - y0));
      g += `<rect x="${cx - bw / 2}" y="${top}" width="${bw}" height="${h}" rx="${bw > 6 ? 2 : 0}" fill="${c.diff < 0 ? 'var(--arm-a)' : 'var(--arm-b)'}"/>`;
      g += `<rect x="${cx - slot / 2}" y="${m.t}" width="${slot}" height="${H - m.t - m.b}" fill="transparent"${tip(`${dayLabel(c.date)}: Arm A ${c.a.toFixed(4)}, Arm B ${c.b.toFixed(4)}, A minus B ${sbrier(c.diff)}`)}/>`;
    });
    const every = Math.max(1, Math.ceil(n / (W < 520 ? 4 : 8)));
    cells.forEach((c, i) => { if (i % every === 0) g += `<text x="${m.l + slot * i + slot / 2}" y="${H - 8}" text-anchor="middle">${shortDay(c.date)}</text>`; });
    g += `<text x="${m.l}" y="${m.t - 8}" style="font-size:11.5px">${W < 520 ? 'A minus B; below 0: A better' : 'A minus B by day; below 0, Arm A was more accurate'}</text>`;
    svg.innerHTML = g;
  };
})();
