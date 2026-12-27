// Each loader takes optional saved data (see showSavedData); without it, it
// fetches from the API. Saved data is never drawn over a live response.
async function loadStatus(saved) {
  if (saved && _serverUp) return;
  const s = saved ?? (await fetchApi("status", "/api/status"));
  if (!s) return;

  if (!saved) {
    // saved data says nothing about whether it's live right now
    const badge = document.getElementById("liveBadge");
    const now = Date.now() / 1000;
    const sinceMsg = s.last_message_at ? now - s.last_message_at : null;
    const sinceStart = s.started_at ? now - s.started_at : null;
    const isLive = sinceMsg !== null && sinceMsg < 120;
    // Right after Render wakes, the API answers before the monitor has
    // connected to RIS Live, so "no messages yet" is normal for a minute or two.
    let text;
    if (isLive) text = "Live: receiving BGP updates";
    else if (sinceMsg === null && (sinceStart === null || sinceStart < 300))
      text = "Server up, connecting to the BGP feed";
    else if (sinceMsg === null) text = "Server up, no BGP updates received yet";
    else text = `Server up, last BGP update ${timeAgo(s.last_message_at)}`;
    badge.textContent = text;
    badge.className = "live-badge" + (isLive ? " live" : "");
    if (_showingSaved && !s.messages_seen) return; // keep the saved tiles until the feed starts
  }

  // Average over the last 5 complete-ish minutes, across all tracked ASNs.
  let perMin = null;
  if (_live) {
    const n = _live.window_minutes;
    let sum = 0;
    for (const a of _live.activity)
      for (let i = n - 5; i < n; i++) sum += a.announcements[i] + a.withdrawals[i];
    perMin = Math.round(sum / 5);
  }
  const sev = s.events_by_severity || {};
  const tiles = [
    {
      value: compactNumber(s.baseline_prefix_count),
      label: "prefixes in the baseline",
      sub: `${s.tracked_asn_count} Indian networks`,
    },
    {
      value: perMin === null ? "n/a" : compactNumber(perMin),
      label: "prefix updates a minute",
      sub: "average of the last 5 minutes",
    },
    {
      value: compactNumber(s.messages_seen ?? 0),
      label: "BGP messages read",
      sub: saved
        ? `in the capture saved ${timeAgo(_savedAt)}`
        : s.started_at
          ? `since the server woke, ${timeAgo(s.started_at)}`
          : "",
    },
    {
      value: s.total_events,
      label: "announcements flagged",
      cls: sev.critical > 0 ? "critical" : "",
      sub: `<span class="c">${sev.critical ?? 0} critical</span>, <span class="w">${sev.warning ?? 0} warning</span>, ${sev.info ?? 0} info`,
    },
  ];
  const grid = document.getElementById("statGrid");
  const prev = [...grid.querySelectorAll(".value")].map((v) => v.textContent);
  renderIfChanged(
    "status",
    tiles,
    grid,
    tiles
      .map(
        (t) => `
    <div class="stat-tile ${t.cls || ""}">
      <div class="value">${t.value}</div>
      <div class="label">${t.label}</div>
      ${t.sub ? `<div class="sub">${t.sub}</div>` : ""}
    </div>
  `,
      )
      .join(""),
  );
  grid.querySelectorAll(".value").forEach((v, i) => {
    if (prev.length && prev[i] !== v.textContent) v.classList.add("flash");
  });
}

async function loadAsns(saved) {
  if (saved && _serverUp) return;
  const asns = saved ?? (await fetchApi("asns", "/api/asns"));
  if (!asns) return;

  // Worst RPKI coverage first -- a security dashboard should surface risk,
  // not list alphabetically/by-ASN-number. Not-yet-sampled sorts last: it's
  // a transient state (self-heals within seconds of a restart, see
  // docs/limitations.md), not itself a coverage finding.
  const sorted = [...asns].sort((a, b) => {
    const aHas = a.rpki_sample_size > 0,
      bHas = b.rpki_sample_size > 0;
    if (aHas && !bHas) return -1;
    if (!aHas && bHas) return 1;
    if (!aHas && !bHas) return 0;
    return a.rpki_covered_count / a.rpki_sample_size - b.rpki_covered_count / b.rpki_sample_size;
  });

  const head = `<div class="board-row board-head"><span>AS number</span><span>Network</span><span>Last 60 minutes</span><span class="num">Prefixes</span><span class="num">Updates</span><span>Top upstream</span><span title="Latest weekly sample of 30 prefixes">Has a ROA (latest sample)</span></div>`;
  const html =
    head +
    sorted
      .map((a) => {
        const hasRpki = a.rpki_sample_size !== null && a.rpki_sample_size > 0;
        const pct = hasRpki ? Math.round((a.rpki_covered_count / a.rpki_sample_size) * 100) : null;
        const pctCls = pct === null ? "" : pct >= 90 ? "good" : pct >= 70 ? "warning" : "critical";
        // Every cell is always rendered (with a placeholder until data arrives) so
        // a row never grows mid-session and shoves the rest of the page down.
        const series = _live?.activity.find((x) => x.asn === a.asn) || EMPTY_SERIES;
        const hourTotal =
          series.announcements.reduce((x, y) => x + y, 0) +
          series.withdrawals.reduce((x, y) => x + y, 0);
        const top = _live?.upstreams
          .filter((e) => e.asn === a.asn)
          .sort((x, y) => y.seen_count - x.seen_count)[0];
        return `
    <div class="board-row">
      <span><span class="plate" style="${ispVar(a.asn)}">AS${a.asn}</span></span>
      <span class="nm" title="${esc(a.name)}">${esc(BOARD_NAMES[a.asn] || a.name)}</span>
      <span class="spark" style="${ispVar(a.asn)}; --announce:var(--c)">${renderBars(series, 30, true)}</span>
      <span class="num">${compactNumber(a.baseline_prefix_count)}<span class="lbl"> prefixes</span></span>
      <span class="num">${compactNumber(hourTotal)}<span class="lbl"> updates in the last hour</span></span>
      ${
        top
          ? `<span class="up" title="AS${top.upstream_asn}"><span class="lbl">Top upstream: </span>${esc(shortHolder(top.upstream_asn, top.upstream_name))}</span>`
          : `<span class="up none"><span class="lbl">Top upstream: </span>not observed yet</span>`
      }
      ${
        hasRpki
          ? `<span class="roa ${pctCls}" title="${a.rpki_covered_count} of ${a.rpki_sample_size} sampled prefixes have a ROA, checked ${timeAgo(a.rpki_checked_at)}"><span class="lbl">Has a ROA</span><span class="track"><span style="width:${pct}%"></span></span><b>${pct}%</b></span>`
          : `<span class="up none">not sampled yet</span>`
      }
    </div>`;
      })
      .join("");
  renderIfChanged(
    "asns",
    [sorted, _live?.activity, _live?.upstreams],
    document.getElementById("asnGrid"),
    html,
  );
  _asns = asns;
  renderPresets();
}

let _asns = null;
const BOARD_NAMES = {
  24560: "Airtel",
  9498: "Airtel, second network",
  55836: "Reliance Jio",
  9829: "BSNL",
  24309: "ACT Fibernet",
  55410: "Vodafone Idea",
  4755: "Tata Communications",
  9583: "Sify",
  24186: "RailTel",
};

// Stacked announce/withdraw bars, one per minute. `compact` = the small
// per-card sparkline; otherwise the full-size chart with a time axis.
const EMPTY_SERIES = { announcements: Array(60).fill(0), withdrawals: Array(60).fill(0) };

function renderBars(series, height, compact) {
  const n = series.announcements.length;
  const w = 600,
    gap = compact ? 2 : 3,
    bw = (w - gap * (n - 1)) / n;
  const totals = series.announcements.map((v, i) => v + series.withdrawals[i]);
  const max = Math.max(1, ...totals);
  let bars = "";
  for (let i = 0; i < n; i++) {
    const x = (i * (bw + gap)).toFixed(1);
    const ha = (series.announcements[i] / max) * (height - 2);
    const hw = (series.withdrawals[i] / max) * (height - 2);
    if (!ha && !hw) {
      bars += `<rect x="${x}" y="${height - 1}" width="${bw.toFixed(1)}" height="1" style="fill:var(--border)"/>`;
      continue;
    }
    bars += `<rect x="${x}" y="${(height - ha).toFixed(1)}" width="${bw.toFixed(1)}" height="${ha.toFixed(1)}" rx="1" style="fill:var(--announce)"><title>${series.announcements[i]} announced, ${series.withdrawals[i]} withdrawn</title></rect>`;
    if (hw)
      bars += `<rect x="${x}" y="${(height - ha - hw).toFixed(1)}" width="${bw.toFixed(1)}" height="${hw.toFixed(1)}" rx="1" style="fill:var(--withdraw)"/>`;
  }
  const axis = compact
    ? ""
    : `<div class="axis-x"><span>60 min ago</span><span>tallest bar ${compactNumber(max)}</span><span>now</span></div>`;
  return `<svg viewBox="0 0 ${w} ${height}" width="100%" height="${height}" preserveAspectRatio="none" role="img"
              aria-label="Updates per minute, peak ${max}">${bars}</svg>${axis}`;
}
