// ---- Committed data files (served by GitHub Pages; no server needed) -------
// CI commits the baseline history, the capture history, the RPKI samples and
// the incident replay to docs/. They change a few times a day at most, so
// reading them straight from Pages keeps these panels instant and means they
// never wait for (or wake) the Render instance.
async function fetchDoc(path) {
  try {
    const r = await fetch(`../docs/${path}`, { cache: "no-cache" });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

const plural = (n, one, many = one + "s") => (n === 1 ? one : many);

// 64512-65534 and 4200000000-4294967294 are reserved for use inside a network
// (RFC 6996). Seen as an origin, they mean an ISP passed on a customer's
// internal number instead of stripping it: a leak, not someone's identity.
const isPrivateAs = (n) => (n >= 64512 && n <= 65534) || (n >= 4200000000 && n <= 4294967294);

function shortAsn(asn, org) {
  return SHORT_NAMES[asn] || shortHolder(asn, org);
}

function dateShort(isoOrEpoch) {
  const d = typeof isoOrEpoch === "number" ? new Date(isoOrEpoch * 1000) : new Date(isoOrEpoch);
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

// Mirrors backend/detector/baseline_drift.py, on the same committed file.
function computeDrift(snaps) {
  snaps = [...(snaps || [])].sort((a, b) =>
    (a.generated_at_utc || "").localeCompare(b.generated_at_utc || ""),
  );
  if (snaps.length < 2)
    return {
      status: "insufficient_history",
      snapshots: snaps.length,
      message: `Only ${snaps.length} baseline snapshot(s) so far; drift needs at least 2. CI adds one a day.`,
    };
  const a = snaps[0],
    b = snaps[snaps.length - 1];
  const asns = [
    ...new Set([...Object.keys(a.per_asn || {}), ...Object.keys(b.per_asn || {})]),
  ].sort((x, y) => x - y);
  return {
    status: "ok",
    snapshots: snaps.length,
    compared: { from: a.generated_at_utc, to: b.generated_at_utc },
    total_before: a.total_prefixes,
    total_after: b.total_prefixes,
    total_history: snaps.map((s) => ({ date: s.generated_at_utc, total: s.total_prefixes })),
    per_asn_drift: asns
      .map((x) => ({ asn: +x, before: a.per_asn[x] ?? 0, after: b.per_asn[x] ?? 0 }))
      .filter((r) => r.before !== r.after)
      .map((r) => ({ ...r, delta: r.after - r.before })),
  };
}

let _baselineHistory = null;

async function loadDrift() {
  _baselineHistory = (await fetchDoc("baseline-history.json")) ?? _baselineHistory;
  if (!_baselineHistory) return;
  const d = computeDrift(_baselineHistory);
  const wrap = document.getElementById("driftWrap");

  if (d.status === "insufficient_history") {
    renderIfChanged("drift", d, wrap, `<div class="empty">${d.message}</div>`);
    return;
  }
  if (d.status === "error") {
    renderIfChanged(
      "drift",
      d,
      wrap,
      `<div class="empty">Drift check unavailable: ${d.message}</div>`,
    );
    return;
  }
  const rows = [...d.per_asn_drift].sort((x, y) => y.delta - x.delta);
  const big = Math.max(1, ...rows.map((r) => Math.abs(r.delta)));
  const net = d.total_after - d.total_before;
  document.getElementById("driftLede").textContent =
    `${d.snapshots} daily snapshots, ${dateShort(d.compared.from)} to ${dateShort(d.compared.to)}. The total moved from ${compactNumber(d.total_before)} to ${compactNumber(d.total_after)} prefixes (${net >= 0 ? "+" : ""}${net}).`;
  renderIfChanged(
    "drift",
    d,
    wrap,
    `<div class="drift-grid">
    <div>${renderSparkline(d.total_history)}</div>
    <div>${
      rows
        .map(
          (r) => `
      <div class="drift-row" style="${ispVar(r.asn)}" title="${compactNumber(r.before)} to ${compactNumber(r.after)} prefixes">
        <span class="nm">${esc(SHORT_NAMES[r.asn] || `AS${r.asn}`)}</span>
        <span class="track"><span class="${r.delta < 0 ? "down" : ""}" style="${r.delta < 0 ? "right" : "left"}:50%; width:${((Math.abs(r.delta) / big) * 50).toFixed(1)}%"></span></span>
        <span class="n ${r.delta < 0 ? "down" : ""}">${r.delta > 0 ? "+" : ""}${r.delta}</span>
      </div>`,
        )
        .join("") || '<div class="empty">No network changed in this window.</div>'
    }</div>
  </div>`,
  );
}

// ---- Captured history (CI runs the monitor up to 8x a day; docs/history/) -

const SEV_COLOUR = {
  critical: "var(--critical)",
  warning: "var(--warning-fill)",
  info: "var(--good)",
};

function renderDailyFlags(days) {
  const shown = days.slice(-60);
  const w = 600,
    h = 190,
    gap = 3,
    n = Math.max(shown.length, 14);
  const bw = (w - gap * (n - 1)) / n;
  const max = Math.max(1, ...shown.map((d) => d.flags.critical + d.flags.warning + d.flags.info));
  let bars = "";
  shown.forEach((d, i) => {
    let y = h;
    const x = (i * (bw + gap)).toFixed(1);
    const tip = `${d.date}: ${d.flags.critical} critical, ${d.flags.warning} warning, ${d.flags.info} info; ${Math.round(d.minutes)} min watched in ${d.runs} capture${d.runs === 1 ? "" : "s"}`;
    let any = false;
    for (const sev of ["info", "warning", "critical"]) {
      const v = d.flags[sev] || 0;
      if (!v) continue;
      any = true;
      const bh = (v / max) * (h - 4);
      y -= bh;
      bars += `<rect x="${x}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1" style="fill:${SEV_COLOUR[sev]}"><title>${tip}</title></rect>`;
    }
    if (!any)
      bars += `<rect x="${x}" y="${h - 1}" width="${bw.toFixed(1)}" height="1" style="fill:var(--border)"><title>${tip}</title></rect>`;
  });
  const first = shown[0]?.date,
    last = shown[shown.length - 1]?.date;
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none" role="img"
            aria-label="Distinct flags per captured day, peak ${max}">${bars}</svg>
    <div class="axis-x"><span>${first ? dateShort(first) : ""}</span><span>busiest day ${max}</span><span>${last && last !== first ? dateShort(last) : ""}</span></div>`;
}

function renderHistory(days, flags) {
  if (!days?.length) {
    document.getElementById("histChart").innerHTML =
      `<div class="empty">No captures yet. The capture job runs several times a day and this fills in from the first run.</div>`;
    return;
  }
  const minutes = days.reduce((s, d) => s + d.minutes, 0);
  const runs = days.reduce((s, d) => s + d.runs, 0);
  const messages = days.reduce((s, d) => s + d.messages, 0);
  const entries = flags?.entries || [];
  const leaks = entries.filter((e) => e.type === "possible_route_leak").length;
  const crit = entries.filter((e) => e.severity === "critical").length;
  document.getElementById("histHint").textContent =
    `${runs} ${plural(runs, "capture")} over ${days.length} ${plural(days.length, "day")}`;
  document.getElementById("histStats").innerHTML = [
    [`${(minutes / 60).toFixed(1)} h`, "watched"],
    [compactNumber(messages), "BGP messages"],
    [compactNumber(entries.length - leaks), `distinct flags (${flags?.keep_days ?? 90} days)`],
    [crit, "critical"],
    [leaks, "possible leaks"],
  ]
    .map(([v, l]) => `<div><b>${v}</b>${l}</div>`)
    .join("");
  document.getElementById("histChart").innerHTML = renderDailyFlags(days);

  // Churn: prefix updates per hour watched, per 1,000 baseline prefixes.
  const latest = _baselineHistory?.[_baselineHistory.length - 1]?.per_asn || {};
  const totals = {};
  for (const d of days)
    for (const [asn, [a, w]] of Object.entries(d.updates)) totals[asn] = (totals[asn] || 0) + a + w;
  const hours = minutes / 60;
  const rows = Object.keys(SHORT_NAMES)
    .map((asn) => ({
      asn: +asn,
      rate: latest[asn] && hours ? (totals[asn] || 0) / hours / (latest[asn] / 1000) : 0,
    }))
    .sort((x, y) => y.rate - x.rate);
  const maxR = Math.max(1, rows[0]?.rate || 1);
  document.getElementById("churnBars").innerHTML = rows
    .map(
      (r) => `
    <div class="share-row" style="${ispVar(r.asn)}" title="${compactNumber(totals[r.asn] || 0)} updates over ${hours.toFixed(1)} h, ${compactNumber(latest[r.asn] || 0)} baseline prefixes">
      <span class="nm">${SHORT_NAMES[r.asn]}</span>
      <span class="bar"><span style="width:${((r.rate / maxR) * 100).toFixed(1)}%"></span></span>
      <span class="n">${r.rate >= 10 ? compactNumber(Math.round(r.rate)) : r.rate.toFixed(1)}</span>
    </div>`,
    )
    .join("");
}

// ---- Who announces inside whose space (from docs/history/flags.json) -----

const DELEG_COLLAPSED = 8;
let _showAllDeleg = false;

function renderDelegations(flags, days) {
  const wrap = document.getElementById("delegWrap");
  const entries = flags?.entries || [];
  const origin = entries.filter((e) => e.type !== "possible_route_leak");
  if (!origin.length) {
    wrap.innerHTML = `<div class="empty">Nothing flagged in the captures yet.</div>`;
  } else {
    const groups = {};
    for (const e of origin) {
      const g = (groups[`${e.expected_asn}|${e.observed_asn}`] ??= {
        owner: e.expected_asn,
        asn: e.observed_asn,
        org: e.observed_org,
        prefixes: 0,
        valid: 0,
        none: 0,
        invalid: 0,
        runs: 0,
        last: 0,
        first: Infinity,
      });
      g.prefixes += 1;
      if (e.rpki_status === "valid") g.valid += 1;
      else if (e.rpki_status?.startsWith("invalid")) g.invalid += 1;
      else g.none += 1;
      g.runs = Math.max(g.runs, e.runs_seen);
      g.last = Math.max(g.last, e.last_seen);
      g.first = Math.min(g.first, e.first_seen);
      g.org ||= e.observed_org;
    }
    const rows = Object.values(groups).sort(
      (a, b) => b.invalid - a.invalid || b.none - a.none || b.prefixes - a.prefixes,
    );
    const shown = _showAllDeleg ? rows : rows.slice(0, DELEG_COLLAPSED);
    const named = origin.filter((e) => !isPrivateAs(e.observed_asn));
    const validPct = Math.round(
      (named.filter((e) => e.rpki_status === "valid").length / Math.max(1, named.length)) * 100,
    );
    const owners = new Set(rows.map((r) => r.owner)).size;
    const nets = new Set(rows.filter((r) => !isPrivateAs(r.asn)).map((r) => r.asn)).size;
    const leaked = origin.filter((e) => isPrivateAs(e.observed_asn)).length; // one network can announce inside several ISPs
    wrap.innerHTML = `
      <table>
        <thead><tr><th>Space owned by</th><th>Announced by</th><th class="num">Prefixes</th><th>RPKI verdict</th><th class="num">Captures seen in</th><th>Last seen</th></tr></thead>
        <tbody>${shown
          .map(
            (r) => `
          <tr>
            <td>${esc(SHORT_NAMES[r.owner] || `AS${r.owner}`)}</td>
            <td>${r.org ? esc(shortOrg(r.org)) : isPrivateAs(r.asn) ? "Private AS number, leaked" : "Name not on record"}<div class="asn-org">AS${r.asn}</div></td>
            <td class="num">${r.prefixes}</td>
            <td><span class="rpki-mix">${r.valid ? `<span class="v">${r.valid} valid</span>` : ""}${r.none ? `<span class="u">${r.none} no ROA</span>` : ""}${r.invalid ? `<span class="x">${r.invalid} invalid</span>` : ""}</span></td>
            <td class="num">${r.runs}</td>
            <td>${timeAgo(r.last)}</td>
          </tr>`,
          )
          .join("")}
        </tbody>
      </table>
      <div class="table-caption"><b>${nets}</b> ${plural(nets, "network")} announced <b>${origin.length - leaked}</b> ${plural(origin.length - leaked, "prefix", "prefixes")} inside the space of <b>${owners}</b> tracked ${plural(owners, "ISP")}. <b>${validPct}%</b> of those prefixes are authorised by the ISP's own ROA: mostly business customers announcing a block their ISP assigned to them, which is normal. "No ROA" rows can't be confirmed either way; "invalid" rows are the ones to look at.${leaked ? ` <b>${leaked}</b> more came from private AS numbers, which are meant to stay inside a network: most likely the ISP passed on a customer's internal number, a configuration slip rather than a hijack.` : ""}</div>`;
    const toggle = document.getElementById("delegToggle");
    toggle.style.display = rows.length > DELEG_COLLAPSED ? "" : "none";
    toggle.textContent = _showAllDeleg ? "Show fewer" : `Show all ${rows.length}`;
    toggle.onclick = () => {
      _showAllDeleg = !_showAllDeleg;
      renderDelegations(flags, days);
    };
  }

  const leaks = entries.filter((e) => e.type === "possible_route_leak");
  const runs = (days || []).reduce((s, d) => s + d.runs, 0);
  document.getElementById("leakWrap").innerHTML = leaks.length
    ? `
    <table>
      <thead><tr><th>Possible route leak</th><th>Passed on by</th><th>Tier-1 > network > Tier-1</th><th>Captures seen in</th><th>Last seen</th></tr></thead>
      <tbody>${leaks
        .map(
          (e) => `
        <tr>
          <td>${esc(SHORT_NAMES[e.expected_asn] || `AS${e.expected_asn}`)} , ${esc(e.prefix)}</td>
          <td>AS${e.observed_asn}${e.observed_org ? `<div class="asn-org">${esc(e.observed_org)}</div>` : ""}</td>
          <td class="path">${esc((e.as_path || []).join(" > "))}</td>
          <td>${e.runs_seen}</td>
          <td>${timeAgo(e.last_seen)}</td>
        </tr>`,
        )
        .join("")}
      </tbody>
    </table>
    <div class="table-caption">A network that isn't Tier-1 sitting between two Tier-1 networks is passing one backbone's routes to another, which is what a leak looks like. It's a heuristic without relationship data, so treat these as leads, not verdicts.</div>`
    : `<div class="table-caption">No route-leak pattern (a smaller network between two Tier-1s) in ${runs} capture${runs === 1 ? "" : "s"}.</div>`;
}
