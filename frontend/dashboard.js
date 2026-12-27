// Local dev (localhost/127.0.0.1) talks to the local API. Anywhere else
// (e.g. served from GitHub Pages) talks to the deployed Render API --
// replace the placeholder below with your actual Render URL after deploying
// the backend. See docs/deployment.md.
const DEPLOYED_API_URL = "https://india-bgp-hijack-monitor.onrender.com";
const IS_LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
const API = IS_LOCAL ? "http://127.0.0.1:8000" : DEPLOYED_API_URL;

const EMPTY_EVENTS_MSG = IS_LOCAL
  ? `No events yet, which is expected between live monitor runs. Run
     <code>python backend/detector/monitor.py</code> to watch live, or
     <code>python backend/detector/test_detection_logic.py</code> to see the
     detection logic verified against fabricated fixtures.`
  : `No events yet, and that's expected. The monitor runs continuously in the
     background on this deployment (no action needed), and real hijacks are
     rare; zero events over time is the normal, healthy state, not a sign
     anything is broken. Check the "Live" badge above and "Messages
     Processed" in Overview to confirm it's actually watching.`;

function compactNumber(n) {
  return n.toLocaleString();
}

// Holder names come from RIPEstat (third-party data) -- never inject raw.
function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

// One colour per network, kept through every chart: bright tones at a similar
// lightness, so they read as one set on the ocean ground. The two Airtel
// networks share a family; none is the red or yellow used for problems.
const ISP_COLOURS = {
  24560: "#f2719f",
  9498: "#f9b4cb",
  55836: "#74b4ff",
  9829: "#ff9f4a",
  24309: "#8fe3ee",
  55410: "#b795f5",
  4755: "#4fd1a5",
  9583: "#bfd861",
  24186: "#d3a27c",
};
const ispVar = (asn) => `--isp:${ISP_COLOURS[asn] || "#7d8097"}`;

const SHORT_NAMES = {
  24560: "Airtel",
  9498: "Airtel (AS9498)",
  55836: "Jio",
  9829: "BSNL",
  24309: "ACT Fibernet",
  55410: "Vodafone Idea",
  4755: "Tata Comm.",
  9583: "Sify",
  24186: "RailTel",
};

// 'COGENT-174 - Cogent Communications, LLC' -> 'Cogent Communications, LLC'
// 'TWELVE99 Arelion Sweden AB'              -> 'Arelion Sweden AB'
function shortHolder(asn, holder) {
  if (SHORT_NAMES[asn]) return SHORT_NAMES[asn];
  if (!holder) return `AS${asn}`;
  let s = holder.includes(" - ") ? holder.split(" - ").slice(1).join(" - ") : holder;
  const words = s.split(" ");
  if (!holder.includes(" - ") && words.length > 1 && /^[A-Z0-9-]+$/.test(words[0]))
    s = words.slice(1).join(" ");
  // 'NetIX NetIX Communications JSC' -> 'NetIX Communications JSC'
  const w2 = s.split(" ");
  if (w2.length > 1 && w2[0].toLowerCase() === w2[1].toLowerCase()) s = w2.slice(1).join(" ");
  s = s.replace(/[A-Z]{5,}/g, (w) => w[0] + w.slice(1).toLowerCase()); // 'TATA COMMUNICATIONS' shouts
  return s.length > 28 ? s.slice(0, 27) + "…" : s;
}

function clockTime(epochSeconds) {
  return new Date(epochSeconds * 1000).toLocaleTimeString([], { hour12: false });
}

// Shared between panels: loadLive fills it, the ASN cards and Overview read it.
let _live = null;

function timeAgo(epochSeconds) {
  if (!epochSeconds) return null;
  const s = Math.max(0, Math.floor(Date.now() / 1000 - epochSeconds));
  if (s < 90) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Render-skip-if-unchanged: avoids replacing innerHTML (and the visible
// flicker that causes) on the ~15s poll when the underlying data hasn't
// actually changed, which is most polls most of the time.
const _lastRendered = {};
function renderIfChanged(key, data, el, html) {
  const fingerprint = JSON.stringify(data);
  if (_lastRendered[key] === fingerprint) return;
  _lastRendered[key] = fingerprint;
  el.innerHTML = html;
}

// Every fetch goes through here so a failure is visible instead of
// silently leaving stale data on screen -- relevant given the documented
// intermittent 404s on the free-tier deployment (see docs/limitations.md).
let _consecutiveFailures = 0;
async function safeFetchJson(url) {
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    _consecutiveFailures = 0;
    setApiErrorBanner(false);
    return data;
  } catch (err) {
    _consecutiveFailures += 1;
    // one blip isn't worth alarming over -- the 15s poll usually recovers
    // on its own (see the documented free-tier CPU-contention 404s); only
    // surface it if it's failed a few times in a row.
    // While the server is still waking, the badge already says so.
    if (_consecutiveFailures >= 2 && _serverUp) setApiErrorBanner(true);
    console.warn("fetch failed:", url, err);
    return null;
  }
}

// ---- First paint without waiting for the server ---------------------------
// Render's free tier sleeps after 15 min idle and takes ~50s to wake. Until
// it answers, show the newest saved data we have: this browser's last visit
// (localStorage) or the daily snapshot of the API that CI commits to
// docs/dashboard-snapshot.json, which GitHub Pages serves instantly.
const CACHE_KEY = "bgp-dashboard-cache-v1";
let _serverUp = false;
let _savedAt = null; // when the data on screen was saved, while showing saved data
const _pageStart = Date.now();

function readCache() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY));
  } catch {
    return null;
  }
}
function writeCache(key, data) {
  try {
    const c = readCache() || {};
    c[key] = data;
    c.saved_at = Date.now() / 1000;
    localStorage.setItem(CACHE_KEY, JSON.stringify(c));
  } catch {
    /* private window or storage full: just skip the cache */
  }
}

// Fetch an API endpoint; on success remember it for the next visit.
async function fetchApi(key, path) {
  const data = await safeFetchJson(`${API}${path}`);
  if (data === null) return null;
  if (!_serverUp) serverIsUp();
  if (key) writeCache(key, data);
  return data;
}

function serverIsUp() {
  _serverUp = true;
  clearInterval(_wakeTimer);
  document.getElementById("staleNote").hidden = true;
}

// "Connecting..." for the first few seconds, then an honest wake-up counter.
const _wakeTimer = setInterval(() => {
  if (_serverUp) return clearInterval(_wakeTimer);
  const s = Math.round((Date.now() - _pageStart) / 1000);
  if (s < 3) return;
  const badge = document.getElementById("liveBadge");
  badge.className = "live-badge";
  // Waking normally takes ~50s; well past that, say so instead of implying it's coming.
  badge.textContent =
    s < 90 ? `Waking the server: ${s}s` : `Server not responding yet (${s}s), still retrying`;
  const note = document.getElementById("staleNote");
  note.hidden = false;
  note.textContent =
    (_savedAt ? `Showing data saved ${timeAgo(_savedAt)}. ` : "") +
    "The free-tier server sleeps when idle and takes up to a minute to start.";
}, 1000);

async function showSavedData() {
  const local = readCache();
  // The snapshot comes from the last 20-minute CI capture, so it is never
  // the empty view of a server that has only just woken up.
  const snap = await fetchDoc("dashboard-snapshot.json");
  const best = [local, snap]
    .filter((x) => x?.saved_at && x.status?.messages_seen > 0)
    .sort((a, b) => b.saved_at - a.saved_at)[0];
  if (!best || _serverUp) return;
  _savedAt = best.saved_at;
  _showingSaved = true;
  if (best.live) await loadLive(best.live);
  if (best.status) loadStatus(best.status);
  if (best.asns) loadAsns(best.asns);
  if (best.events) loadEvents(best.events);
}

// True while panels show saved data. A server that has just woken has an
// empty database for a minute or so; the saved panels stay until it has
// something real to replace them with.
let _showingSaved = false;

function setApiErrorBanner(show) {
  const el = document.getElementById("apiErrorBanner");
  el.style.display = show ? "block" : "none";
}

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

async function loadEvents(saved) {
  if (saved && _serverUp) return;
  const sev = document.getElementById("sevFilter").value;
  // Only the unfiltered list is saved for the next visit.
  const events =
    saved ??
    (sev
      ? await fetchApi(null, `/api/events?severity=${sev}`)
      : await fetchApi("events", "/api/events"));
  if (!events) return;
  const note = document.getElementById("eventsNote");
  if (saved) {
    _eventsAreSaved = events.length > 0;
    note.textContent = `From the capture saved ${timeAgo(_savedAt)}. The full record is further down, under What the record shows.`;
  } else if (_eventsAreSaved && !events.length && !sev) {
    note.textContent = `From the capture saved ${timeAgo(_savedAt)}. Nothing flagged since the server woke.`;
    return; // a freshly woken server has no events yet; keep the saved ones
  } else {
    _eventsAreSaved = false;
    note.textContent =
      "Flagged since the server last woke. The full record is further down, under What the record shows.";
  }

  const body = document.getElementById("eventsBody");
  const emptyMsg = document.getElementById("emptyMsg");
  emptyMsg.style.display = events.length ? "none" : "block";
  if (!events.length) {
    emptyMsg.innerHTML = EMPTY_EVENTS_MSG;
    renderIfChanged("events", events, body, "");
    return;
  }
  const shown = _showAllEvents ? events : events.slice(0, EVENTS_COLLAPSED);
  const toggle = document.getElementById("eventsToggle");
  toggle.style.display = events.length > EVENTS_COLLAPSED ? "" : "none";
  toggle.textContent = _showAllEvents ? "Show fewer" : `Show all ${events.length}`;
  renderIfChanged(
    "events",
    [shown, _showAllEvents],
    body,
    shown
      .map(
        (e) => `
    <tr>
      <td>${dateShort(e.timestamp)}, ${clockTime(e.timestamp)}</td>
      <td><span class="badge ${esc(e.severity)}">${esc(e.severity)}</span></td>
      <td>${EVENT_NAMES[e.event_type] ?? esc(e.event_type)}</td>
      <td class="px">${esc(e.prefix)}</td>
      <td>${esc(SHORT_NAMES[e.expected_asn] || `AS${e.expected_asn}`)}</td>
      <td>AS${e.observed_origin_asn ?? "?"}${e.observed_origin_org ? `<div class="asn-org">${esc(shortOrg(e.observed_origin_org))}</div>` : ""}</td>
      <td class="${e.rpki_status?.startsWith("invalid") ? "rpki-invalid" : ""}">${esc((e.rpki_status ?? "not checked").replace("_", " "))}</td>
      <td class="why" title="${esc(whyLong(e))}"><span class="why-tag ${e.severity}">${whyShort(e)}</span></td>
    </tr>
  `,
      )
      .join(""),
  );
  _latestEvent = events[0];
}

let _latestEvent = null;
const EVENT_NAMES = {
  origin_mismatch: "Same prefix, other origin",
  unexpected_more_specific: "Smaller block inside",
  possible_route_leak: "Possible route leak",
};
// 'TELPOWER-AS-IN - Powergrid Teleservices Limited' -> 'Powergrid Teleservices Limited'
const shortOrg = (h) => (h.includes(" - ") ? h.split(" - ").slice(1).join(" - ") : h);
let _eventsAreSaved = false;
const EVENTS_COLLAPSED = 6;
const isLeak = (e) => e.event_type === "possible_route_leak";
const whyShort = (e) => (isLeak(e) ? "Tier-1 > network > Tier-1" : (WHY_SHORT[e.severity] ?? ""));
const whyLong = (e) =>
  isLeak(e)
    ? "A network that isn't Tier-1 sits between two Tier-1s in the path: it may be passing one backbone's routes to another (a route leak). Observed ASN is that network. Heuristic."
    : (WHY[e.severity] ?? "");
let _showAllEvents = false;

const WHY_SHORT = {
  info: "Authorised by a ROA",
  warning: "No ROA to check against",
  critical: "ROA rejects this origin",
};

// Mirrors severity_for() in backend/detector/monitor.py.
const WHY = {
  info: "A ROA authorizes this origin. Usually a customer announcing a sub-block of its ISP's space.",
  warning: "No ROA covers it, so RPKI can't confirm it's authorized. Worth a look.",
  critical: "A ROA exists and does NOT authorize this origin. Possible hijack.",
};

function renderSparkline(history) {
  if (!history || history.length < 2) return "";
  const w = 600,
    h = 200;
  const totals = history.map((pt) => pt.total);
  const min = Math.min(...totals),
    max = Math.max(...totals),
    range = max - min || 1;
  const points = totals
    .map(
      (t, i) =>
        `${((i / (totals.length - 1)) * w).toFixed(1)},${(6 + (h - 12) * (1 - (t - min) / range)).toFixed(1)}`,
    )
    .join(" ");
  return `<div class="panel-title">Total prefixes announced <span class="hint">${compactNumber(min)} to ${compactNumber(max)}, axis not from zero</span></div>
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none" role="img"
         aria-label="Total tracked prefixes, ${compactNumber(totals[0])} to ${compactNumber(totals[totals.length - 1])}">
      <polyline points="${points}" fill="none" vector-effect="non-scaling-stroke" style="stroke:var(--ink); stroke-width:2.5px; stroke-linejoin:round"/>
    </svg>
    <div class="axis-x"><span>${dateShort(history[0].date)}</span><span>${dateShort(history[history.length - 1].date)}</span></div>`;
}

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

// ---- RPKI coverage pooled over weekly samples ----------------------------

// Wilson score interval: honest at small n and near 0% / 100%.
function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n,
    d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const hw = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - hw), Math.min(1, c + hw)];
}

function renderRpkiHistory(hist) {
  const el = document.getElementById("rpkiStrips");
  if (!hist?.length) {
    el.innerHTML = `<div class="empty">No RPKI samples yet.</div>`;
    return;
  }
  const per = {};
  for (const wk of hist)
    for (const [asn, [n, k]] of Object.entries(wk.sampled)) {
      per[asn] ??= { n: 0, k: 0, weeks: [] };
      per[asn].n += n;
      per[asn].k += k;
      per[asn].weeks.push(n ? k / n : 0);
    }
  const rows = Object.entries(per)
    .map(([asn, r]) => ({ asn: +asn, ...r, p: r.k / r.n, ci: wilson(r.k, r.n) }))
    .sort((a, b) => a.p - b.p);
  document.getElementById("rpkiHint").textContent =
    `${hist.length} weekly samples, ${dateShort(hist[0].generated_at_utc)} to ${dateShort(hist[hist.length - 1].generated_at_utc)}`;
  const W = 600,
    H = 26;
  const x = (v) => (v * W).toFixed(1);
  el.innerHTML =
    rows
      .map((r) => {
        // Weekly samples as a rug of thin ticks: unlike dots, they survive the
        // strip being stretched to a fixed height at any width.
        const dots = r.weeks
          .map(
            (v) =>
              `<rect x="${(v * W - 1).toFixed(1)}" y="6" width="2" height="${H - 12}" style="fill:var(--ink-muted)"/>`,
          )
          .join("");
        return `<div class="rpki-row" style="${ispVar(r.asn)}" title="${r.k} of ${r.n} sampled prefixes have a ROA">
      <span class="nm">${SHORT_NAMES[r.asn] || `AS${r.asn}`}</span>
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" role="img" style="display:block"
           aria-label="${SHORT_NAMES[r.asn]}: ${(r.p * 100).toFixed(1)}% with a ROA, 95% CI ${(r.ci[0] * 100).toFixed(1)} to ${(r.ci[1] * 100).toFixed(1)}%">
        <rect x="0" y="${H / 2 - 0.5}" width="${W}" height="1" style="fill:var(--border)"/>
        <rect x="${x(r.ci[0])}" y="2" width="${Math.max(2, (r.ci[1] - r.ci[0]) * W).toFixed(1)}" height="${H - 4}" style="fill:var(--border-hi)"/>
        ${dots}
        <rect x="${(r.p * W - 2).toFixed(1)}" y="0" width="4" height="${H}" style="fill:var(--c)"/>
      </svg>
      <span class="est ${r.p < 0.7 ? "low" : ""}">${(r.p * 100).toFixed(1)}%<small>${(r.ci[0] * 100).toFixed(0)} to ${(r.ci[1] * 100).toFixed(0)}%, n=${r.n}</small></span>
    </div>`;
      })
      .join("") +
    `<div class="rpki-axis"><span></span><div><span>0%</span><span>50%</span><span>100%</span></div><span></span></div>` +
    `<p class="panel-note">Each week checks a fresh random sample of 30 prefixes per network, so single weeks swing by several points from chance alone. Pooling every week gives a much tighter estimate.</p>`;
}

// ---- Replayed incidents (docs/validation/replay.json) ---------------------

// An AS path as stops on a road; the network at fault is the red one.
const roadHtml = (path, bad) =>
  `<div class="path-road">${path.map((h) => `<span class="hop ${h === bad ? "bad" : ""}">${esc(h)}</span>`).join("")}</div>`;

function renderIncidents(rep) {
  const el = document.getElementById("incidentGrid");
  if (!rep?.incidents?.length) {
    el.innerHTML = `<div class="empty">No replay results committed yet.</div>`;
    return;
  }
  el.innerHTML = rep.incidents
    .map((i) => {
      const flag = i.flags?.[0],
        leak = i.leaks?.[0];
      const owner = Object.entries(i.baseline)
        .map(([p, a]) => `${p} (AS${a})`)
        .join(", ");
      let evidence = "";
      if (i.caught && leak && i.expect.leaker)
        evidence = roadHtml(leak.example_sandwich, i.expect.leaker);
      else if (i.caught && flag) evidence = roadHtml(flag.example_path, i.expect.origin);
      const nums = i.caught
        ? `
      <div class="nums">
        <span>First flagged <b>${new Date(i.first_detection_utc).toISOString().slice(11, 19)} UTC</b></span>
        ${i.expect.leaker ? `<span>Leaker <b>AS${i.expect.leaker}</b> across <b>${leak.prefixes}</b> prefixes</span>` : `<span><b>${i.announcements_flagged}</b> of ${i.announcements_in_scope} announcements flagged</span>`}
        <span>Seen by <b>${(i.expect.leaker ? leak : flag).peers}</b> collector peers</span>
      </div>`
        : `<div class="nums"><span><b>${i.announcements_in_scope}</b> announcements in scope, <b>0</b> flagged</span></div>`;
      return `<div class="incident ${i.caught ? "" : "missed"}">
      <span class="verdict-pill ${i.caught ? "" : "missed"}">${i.caught ? "Caught" : "Missed"}</span>
      <h3>${esc(i.name)}</h3>
      <div class="meta">${dateShort(i.date)} ${i.date.slice(0, 4)}, recorded by ${esc(i.collector)}. Victim: ${esc(owner)}</div>
      <p>${esc(i.summary)}</p>
      ${nums}${evidence}
      ${i.note ? `<p class="note">${esc(i.note)}</p>` : ""}
      <a href="${esc(i.source)}" target="_blank" rel="noopener">Incident write-up</a>
    </div>`;
    })
    .join("");
}

// ---- Key findings band: four headline numbers from the committed data -----

function finding(id, num, label, note, low) {
  const el = document.getElementById(id);
  el.className = "finding" + (low ? " low" : "");
  el.innerHTML = `<div class="f-num">${num}</div><div class="f-lbl">${label}</div><div class="f-note">${note}</div>`;
}

function renderFindings(days, flags, rpki, replay) {
  if (rpki?.length) {
    const per = {};
    for (const wk of rpki)
      for (const [asn, [n, k]] of Object.entries(wk.sampled)) {
        per[asn] ??= { n: 0, k: 0 };
        per[asn].n += n;
        per[asn].k += k;
      }
    const rows = Object.entries(per)
      .map(([asn, r]) => ({ asn: +asn, p: r.k / r.n, n: r.n, ci: wilson(r.k, r.n) }))
      .sort((a, b) => a.p - b.p);
    const [low, ...rest] = rows;
    const pct = (v) => (v * 100).toFixed(1);
    finding(
      "fRpki",
      `${pct(low.p)}<small>%</small>`,
      `of ${esc(SHORT_NAMES[low.asn] || `AS${low.asn}`)} AS${low.asn}'s prefixes have a ROA`,
      `Every other network: ${pct(rest[0].p)} to ${pct(rest[rest.length - 1].p)}%. Pooled over ${rpki.length} weeks, 95% CI ${(low.ci[0] * 100).toFixed(0)} to ${(low.ci[1] * 100).toFixed(0)}%.`,
      true,
    );
  }
  if (replay?.incidents?.length) {
    const inc = replay.incidents,
      caught = inc.filter((i) => i.caught);
    const missed = inc
      .filter((i) => !i.caught)
      .map(
        (i) => `${i.date.slice(0, 4)} ${i.name.split(",")[0].replace(/^\S+ (hijacks|leaks) /, "")}`,
      );
    finding(
      "fReplay",
      `${caught.length}<small>of ${inc.length}</small>`,
      "documented incidents caught when replayed from RIS archives",
      missed.length
        ? `Missed: ${esc(missed.join(", "))}. Shown with the reason under Validation.`
        : "Every replayed incident was flagged.",
    );
  }
  if (_baselineHistory?.length > 1) {
    const a = _baselineHistory[0],
      b = _baselineHistory[_baselineHistory.length - 1];
    const d = b.total_prefixes - a.total_prefixes;
    const air = (b.per_asn["24560"] ?? 0) - (a.per_asn["24560"] ?? 0);
    finding(
      "fBaseline",
      compactNumber(b.total_prefixes),
      `prefixes announced by the ${Object.keys(b.per_asn).length} tracked networks`,
      `${d >= 0 ? "+" : ""}${d} since ${dateShort(a.generated_at_utc)} over ${_baselineHistory.length} daily snapshots; Airtel's main ASN ${air >= 0 ? "+" : ""}${air} as space moves between its own ASNs.`,
    );
  }
  const entries = (flags?.entries || []).filter((e) => e.type !== "possible_route_leak");
  if (days?.length && entries.length) {
    const origins = new Set(
      entries.filter((e) => !isPrivateAs(e.observed_asn)).map((e) => e.observed_asn),
    ).size;
    const leaked = entries.filter(
      (e) => e.severity === "critical" && isPrivateAs(e.observed_asn),
    ).length;
    const valid = Math.round(
      (entries.filter((e) => e.rpki_status === "valid").length / entries.length) * 100,
    );
    const crit = entries.filter((e) => e.severity === "critical").length;
    const hours = days.reduce((s, d) => s + d.minutes, 0) / 60;
    finding(
      "fCaptured",
      origins,
      `networks seen announcing inside tracked ISPs' space`,
      `Over ${hours.toFixed(1)} hours of captured traffic. ${crit} of ${entries.length} flagged prefixes were rejected by RPKI${leaked ? `, ${leaked} of them from private AS numbers that should never leave an ISP` : ""}.`,
      crit > leaked,
    );
  } else {
    finding(
      "fCaptured",
      '<small style="margin:0">pending</small>',
      "networks seen announcing inside tracked ISPs' space",
      "The capture job runs several times a day; this fills in from its first run.",
    );
  }
}

// Sticky nav: highlight the group currently on screen.
(() => {
  const links = [...document.querySelectorAll("#sectionNav a")];
  const targets = links.map((a) => document.querySelector(a.getAttribute("href")));
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries)
        if (e.isIntersecting) {
          links.forEach((a) =>
            a.classList.toggle("on", a.getAttribute("href") === `#${e.target.id}`),
          );
        }
    },
    { rootMargin: "-30% 0px -60% 0px" },
  );
  targets.forEach((t) => t && io.observe(t));
})();

async function loadAnalysis() {
  await loadDrift(); // also loads the baseline history the churn panel needs
  const [days, flags, rpki, replay] = await Promise.all([
    fetchDoc("history/monitor-daily.json"),
    fetchDoc("history/flags.json"),
    fetchDoc("history/rpki-coverage.json"),
    fetchDoc("validation/replay.json"),
  ]);
  for (const e of flags?.entries || [])
    if (e.observed_org) _asNames[e.observed_asn] ??= e.observed_org;
  renderFindings(days, flags, rpki, replay);
  renderHistory(days, flags);
  renderDelegations(flags, days);
  renderRpkiHistory(rpki);
  renderIncidents(replay);
}

// ---- Live traffic -------------------------------------------------------

const POLL_MS = 15000;
const FEED_ROWS = 14;
let _feedSeenId = null;
let _feedQueue = [];
let _feedTimer = null;

function feedRowHtml(u) {
  const more = u.prefix_count > 1 ? ` and ${u.prefix_count - 1} more` : "";
  const c = collectorOf(u);
  const where = c ? `, heard in ${c.city}` : "";
  let path = "";
  if (u.kind === "announce" && u.as_path?.length) {
    path = `<div class="path-road">${u.as_path
      .map((hop, i) => {
        const cls = i === u.as_path.length - 1 ? "origin" : SHORT_NAMES[hop] ? "tracked" : "";
        return `<span class="hop ${cls}" title="${esc(SHORT_NAMES[hop] || "")}">${esc(Array.isArray(hop) ? `{${hop.join(",")}}` : hop)}</span>`;
      })
      .join("")}</div>`;
  }
  return `
    <div class="feed-row ${u.kind}" style="${ispVar(u.asn)}">
      <span class="t">${clockTime(u.timestamp)}</span>
      <div>
        <div class="line1"><b>${esc(u.prefix)}</b>${more}, ${esc(SHORT_NAMES[u.asn] || `AS${u.asn}`)}${u.kind === "withdraw" ? ", withdrawn" : ""}${where}</div>
        ${path}
      </div>
    </div>`;
}

const _calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---- The world from India (geometry in route-map.js) ----------------------
// Centred on India in an equidistant projection: distance and direction from
// India are true for every city on it.
const collectorOf = (u) => ROUTE_MAP.collectors[(u.collector || "").replace(".ripe.net", "")];
const CITIES = {}; // several collectors share a city: draw each city once
for (const c of Object.values(ROUTE_MAP.collectors)) CITIES[c.city] ??= { ...c, n: 0 };

(function drawMap() {
  const dots = Object.values(CITIES)
    .map(
      (c) =>
        `<circle class="city" data-city="${c.city}" cx="${c.x}" cy="${c.y}" r="3.5"><title>${c.city}, ${compactNumber(c.km)} km from India</title></circle>`,
    )
    .join("");
  document.getElementById("routeMap").innerHTML =
    `<svg viewBox="0 10 930 910" role="img" aria-label="Map of the world centred on India. The latest routes are drawn as a tree that forks at each network and ends in the cities whose collectors heard them">
    <clipPath id="disc"><circle cx="500" cy="500" r="486"/></clipPath>
    <circle class="sea" cx="500" cy="500" r="486"/>
    <g clip-path="url(#disc)"><path class="land" d="${ROUTE_MAP.land}"/></g>
    ${ROUTE_MAP.rings.map((r) => `<circle class="ring" cx="500" cy="500" r="${r.r}"/><text class="ring-label" x="${(500 + r.r * 0.94).toFixed(0)}" y="${(500 + r.r * 0.342).toFixed(0)}">${compactNumber(r.km)} km</text>`).join("")}
    <g id="tree"></g><g id="mapPulses"></g><g>${dots}</g><g id="mapLabels"></g>
    <circle class="india" cx="500" cy="500" r="10"/><text class="india-label" x="520" y="492">India</text>
  </svg>`;
})();

// ---- The routing tree ---------------------------------------------------------
// BGP spreads a route as a tree: it starts at the network that owns the space
// and forks at every network that passes it on. Drawn here as three levels:
// the network announcing the space, usually an Indian ISP (limb), the first network to carry its route (bough) and the
// city where a collector heard it (twig). Networks in between are counted in
// the read-out, not drawn. Only the cities are places: limbs and boughs are
// fanned out so they can be told apart, pointing roughly where they lead.
const TREE_KEEP = 400;
let _treeUpdates = [];
let _tree = null;
let _asNames = {};

const treeChain = (u) => {
  const up = [...u.as_path].reverse().map(String);
  return up.slice(0, 2);
};

// Push angles apart until neighbours are at least `gap` radians from each other.
function spread(nodes, gap) {
  if (nodes.length < 2) return;
  nodes.sort((a, b) => a.ang - b.ang);
  // Start the sweep after the widest empty stretch, so nothing wraps round.
  let cut = 0,
    widest = -1;
  nodes.forEach((n, k) => {
    const next = nodes[(k + 1) % nodes.length].ang + (k + 1 === nodes.length ? Math.PI * 2 : 0);
    if (next - n.ang > widest) {
      widest = next - n.ang;
      cut = (k + 1) % nodes.length;
    }
  });
  const row = [
    ...nodes.slice(cut),
    ...nodes.slice(0, cut).map((n) => {
      n.ang += Math.PI * 2;
      return n;
    }),
  ];
  gap = Math.min(gap, (Math.PI * 1.7) / row.length);
  for (let pass = 0; pass < 60; pass++) {
    for (let k = 1; k < row.length; k++) {
      const short = gap - (row[k].ang - row[k - 1].ang);
      if (short > 0) {
        row[k].ang += short / 2;
        row[k - 1].ang -= short / 2;
      }
    }
  }
}

function buildTree(updates) {
  const root = { id: "", kids: new Map(), n: 0, x: 500, y: 500, depth: 0 };
  for (const u of updates) {
    const c = collectorOf(u);
    if (!c || !u.as_path?.length) continue;
    root.n += 1;
    let node = root;
    for (const key of treeChain(u)) {
      const id = `${node.id}/${key}`;
      if (!node.kids.has(id))
        node.kids.set(id, {
          id,
          asn: key,
          parent: node,
          kids: new Map(),
          n: 0,
          depth: node.depth + 1,
          owner: node.owner ?? (SHORT_NAMES[key] ? +key : u.asn),
        });
      node = node.kids.get(id);
      node.n += 1;
    }
    const id = `${node.id}/city:${c.city}`;
    if (!node.kids.has(id))
      node.kids.set(id, {
        id,
        city: c,
        parent: node,
        kids: new Map(),
        n: 0,
        depth: 3,
        x: c.x,
        y: c.y,
        paths: new Map(),
        owner: node.owner,
      });
    const leaf = node.kids.get(id);
    leaf.n += 1;
    const path = [...u.as_path].reverse().map(String).join(" ");
    leaf.paths.set(path, (leaf.paths.get(path) || 0) + 1);
  }
  const ends = (node) => (node.city ? [node] : [...node.kids.values()].flatMap(ends));
  const limbs = [...root.kids.values()],
    boughs = limbs.flatMap((l) => [...l.kids.values()].filter((k) => !k.city));
  for (const n of [...limbs, ...boughs]) {
    n.ends = ends(n);
    const cx = n.ends.reduce((t, e) => t + (e.x - 500) * e.n, 0) / n.n,
      cy = n.ends.reduce((t, e) => t + (e.y - 500) * e.n, 0) / n.n;
    n.ang = Math.atan2(cy, cx);
    n.reach = n.ends.reduce((t, e) => t + Math.hypot(e.x - 500, e.y - 500) * e.n, 0) / n.n;
  }
  spread(limbs, 0.34);
  // A bough starts out leaning with its limb, then all boughs share the fan.
  for (const l of limbs)
    for (const b of l.kids.values())
      if (!b.city) {
        const turn = Math.atan2(Math.sin(b.ang - l.ang), Math.cos(b.ang - l.ang));
        b.ang = l.ang + turn * 0.5;
      }
  spread(boughs, 0.115);
  const put = (n, r) => {
    n.x = 500 + Math.cos(n.ang) * r;
    n.y = 500 + Math.sin(n.ang) * r;
  };
  for (const l of limbs) put(l, 46);
  boughs.forEach((b, k) => put(b, Math.max(84, Math.min(b.reach * 0.56, 150)) + (k % 2) * 13));
  return root;
}

// A branch leaves its parent in the direction the parent was already heading.
function branchPath(node) {
  const a = node.parent,
    b = node,
    g = a.parent;
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  let dx = g ? a.x - g.x : b.x - a.x,
    dy = g ? a.y - g.y : b.y - a.y;
  const dl = Math.hypot(dx, dy) || 1;
  dx /= dl;
  dy /= dl;
  const ox = b.x - 500,
    oy = b.y - 500,
    ol = Math.hypot(ox, oy) || 1;
  const k = len * 0.42;
  return {
    from: `${a.x.toFixed(1)},${a.y.toFixed(1)}`,
    curve: `C${(a.x + dx * k).toFixed(1)},${(a.y + dy * k).toFixed(1)} ${(b.x - (ox / ol) * k).toFixed(1)},${(b.y - (oy / ol) * k).toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`,
  };
}

const lineage = (node) => {
  const out = [];
  for (let n = node; n?.parent; n = n.parent) out.unshift(n);
  return out;
};
const netName = (asn) =>
  SHORT_NAMES[asn] ||
  (isPrivateAs(+asn) && `private AS${asn}`) ||
  (_asNames[asn] ? shortHolder(asn, _asNames[asn]) : `AS${asn}`);

let _treeNodes = {};
let _treeGrown = false;
function renderTree() {
  for (const e of _live?.upstreams || [])
    if (e.upstream_name) _asNames[e.upstream_asn] = e.upstream_name;
  _tree = buildTree(_treeUpdates);
  _treeNodes = {};
  const edges = [];
  const walk = (node) => {
    for (const k of node.kids.values()) {
      edges.push(k);
      _treeNodes[k.id] = k;
      walk(k);
    }
  };
  walk(_tree);
  const layer = document.getElementById("tree");
  const drawn = edges
    .map((n) => {
      const b = branchPath(n),
        d = `M${b.from}${b.curve}`;
      const share = Math.sqrt(n.n / Math.max(1, _tree.n));
      const w = n.city ? 1.5 + 4 * share : n.depth === 1 ? 3 + 15 * share : 2 + 9 * share;
      return { n, d, w };
    })
    .sort((x, y) => y.n.depth - x.n.depth); // twigs first, trunk on top
  const grow = !_treeGrown && !_calm && edges.length > 0;
  layer.innerHTML =
    (grow
      ? ""
      : drawn
          .map(
            ({ d, w }) =>
              `<path class="casing" d="${d}" style="stroke-width:${(w + 2).toFixed(1)}px"/>`,
          )
          .join("")) +
    drawn
      .map(
        ({ n, d, w }) =>
          `<path class="branch${n.city ? " twig" : ""}${grow ? " grow" : ""}" data-id="${esc(n.id)}" d="${d}" pathLength="1" style="stroke-width:${w.toFixed(1)}px; --d:${n.depth}; ${ispVar(n.owner)}"/>`,
      )
      .join("") +
    drawn
      .filter(({ n }) => !n.city)
      .map(
        ({ n, w }) =>
          `<circle class="fork" style="${ispVar(n.owner)}" cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${(w / 2 + 1.6).toFixed(1)}"/>`,
      )
      .join("") +
    drawn.map(({ n, d }) => `<path class="branch-hit" data-id="${esc(n.id)}" d="${d}"/>`).join("");
  if (edges.length) _treeGrown = true;
  if (_treePick && _treeNodes[_treePick]) pickBranch(_treePick);
  else readRoute(null);
}

let _treePick = null;
function readRoute(node) {
  const el = document.getElementById("treeRead");
  if (!node) {
    const routes = Object.values(_treeNodes).reduce((t, n) => t + (n.paths?.size || 0), 0);
    el.innerHTML = routes
      ? `<b>${routes}</b> different routes out of India. Point at or tap one to read it.`
      : "Waiting for the first route.";
    return;
  }
  let steps;
  if (node.city) {
    const [path] = [...node.paths].sort((a, b) => b[1] - a[1])[0];
    steps = path.split(" ").map((a) => esc(netName(a)));
    steps.push(`heard in ${esc(node.city.city)}`);
  } else {
    const cities = [...new Set(node.ends.map((e) => e.city.city))];
    steps = lineage(node).map((n) => esc(netName(n.asn)));
    steps.push(cities.length === 1 ? `on to ${esc(cities[0])}` : `on to ${cities.length} cities`);
  }
  el.innerHTML = `<b>${steps.join("</b> <i></i> <b>")}</b>`;
}
function pickBranch(id) {
  _treePick = id;
  const layer = document.getElementById("tree"),
    node = id && _treeNodes[id];
  layer.classList.toggle("picked", Boolean(node));
  layer.querySelectorAll(".branch.on").forEach((e) => e.classList.remove("on"));
  if (node) {
    const up = new Set(lineage(node).map((n) => n.id));
    layer.querySelectorAll(".branch").forEach((e) => {
      if (up.has(e.dataset.id) || e.dataset.id.startsWith(`${id}/`)) e.classList.add("on");
    });
  }
  readRoute(node || null);
}
document
  .getElementById("routeMap")
  .addEventListener("pointerover", (ev) =>
    pickBranch(ev.target.closest(".branch-hit")?.dataset.id || null),
  );
document.getElementById("routeMap").addEventListener("pointerleave", () => pickBranch(null));

document.getElementById("mapKey").innerHTML = [
  24560, 9498, 55836, 9829, 4755, 55410, 9583, 24309, 24186,
]
  .map((a) => `<li style="${ispVar(a)}" data-asn="${a}"><i></i>${SHORT_NAMES[a]}</li>`)
  .join("");
// Pointing at a name in the key lights up that network's part of the tree.
document.getElementById("mapKey").addEventListener("pointerover", (ev) => {
  const asn = +ev.target.closest("li")?.dataset.asn;
  if (!asn) return;
  pickBranch(null);
  const layer = document.getElementById("tree"),
    mine = Object.values(_treeNodes).filter((n) => n.owner === asn);
  layer.classList.add("picked");
  const ids = new Set(mine.map((n) => n.id));
  layer.querySelectorAll(".branch").forEach((e) => e.classList.toggle("on", ids.has(e.dataset.id)));
  const routes = mine.reduce((t, n) => t + (n.paths?.size || 0), 0),
    cities = new Set(mine.filter((n) => n.city).map((n) => n.city.city)).size;
  document.getElementById("treeRead").innerHTML =
    `<b>${esc(SHORT_NAMES[asn])}</b>: ${routes ? `${routes} ${plural(routes, "route")} to ${cities} ${plural(cities, "city", "cities")}` : "no routes heard on this page yet"}`;
});
document.getElementById("mapKey").addEventListener("pointerleave", () => pickBranch(null));

// City names and the ranked list.
function renderHeard() {
  renderTree();
  const ranked = Object.values(CITIES)
    .filter((c) => c.n)
    .sort((a, b) => b.n - a.n);
  const max = Math.max(1, ranked[0]?.n ?? 1);
  const svg = document.getElementById("routeMap");
  for (const c of ranked) svg.querySelector(`.city[data-city="${c.city}"]`).classList.add("on");
  // Busiest first; skip a label that would sit on one already placed.
  const size = parseFloat(getComputedStyle(svg.querySelector(".india-label")).fontSize) * 0.75;
  const boxes = [{ x: 490, y: 462, w: 110, h: 50 }];
  const key = document.getElementById("mapKey").getBoundingClientRect(),
    m = svg.querySelector("svg").getScreenCTM();
  if (m)
    boxes.push({
      x: (key.left - m.e) / m.a,
      y: (key.top - m.f) / m.d,
      w: key.width / m.a,
      h: key.height / m.d,
    });
  const free = (b) =>
    !boxes.some((o) => b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h);
  let labels = "";
  for (const c of ranked) {
    const w = c.city.length * size * 0.64;
    const at = (left) => ({
      left,
      x: left ? c.x - w - 10 : c.x + 10,
      y: c.y - size * 0.7,
      w,
      h: size,
    });
    const prefer = c.x < 400 && c.x - w > 20;
    const b = [at(prefer), at(!prefer)].find(free);
    if (!b) continue;
    const left = b.left;
    boxes.push(b);
    labels += `<text class="city-label" x="${left ? c.x - 10 : c.x + 10}" y="${(c.y + size * 0.34).toFixed(1)}" text-anchor="${left ? "end" : "start"}">${c.city}</text>`;
  }
  document.getElementById("mapLabels").innerHTML = labels;
  const total = ranked.reduce((t, c) => t + c.n, 0);
  document.getElementById("heardTitle").textContent =
    `Where the ${compactNumber(total)} updates on this page were heard`;
  document.getElementById("heardList").innerHTML = ranked
    .slice(0, 5)
    .map(
      (c) =>
        `<li><b>${c.city}</b><i style="width:${((c.n / max) * 100).toFixed(0)}%"></i><span>${compactNumber(c.km)} km</span></li>`,
    )
    .join("");
}

// One dot climbs the branch each update took, as it lands in the feed. A
// withdrawal carries no path, so it follows the last route seen to that city.
function pulseRoute(u) {
  const c = collectorOf(u);
  if (!c || _calm || document.hidden) return;
  const known = u.as_path?.length
    ? u
    : _treeUpdates.findLast((x) => x.asn === u.asn && x.collector === u.collector);
  const id = known && `/${treeChain(known).join("/")}/city:${c.city}`;
  const node = id && _treeNodes[id];
  if (!node) return;
  const track = document.createElementNS("http://www.w3.org/2000/svg", "path");
  track.setAttribute(
    "d",
    "M500,500" +
      lineage(node)
        .map((n) => branchPath(n).curve)
        .join(""),
  );
  const len = track.getTotalLength(),
    steps = 28;
  const frames = Array.from({ length: steps + 1 }, (_, k) => {
    const pt = track.getPointAtLength((len * k) / steps);
    return { transform: `translate(${pt.x}px, ${pt.y}px)`, opacity: 1, offset: (k / steps) * 0.9 };
  });
  frames.push({ transform: `translate(${c.x}px, ${c.y}px) scale(2.6)`, opacity: 0, offset: 1 });
  const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  dot.setAttribute("class", `pulse ${u.kind}`);
  dot.style.setProperty("--isp", ISP_COLOURS[node.owner] || "#7d8097");
  dot.setAttribute("r", 6);
  document.getElementById("mapPulses").append(dot);
  dot.animate(frames, { duration: 900 + c.km * 0.1 }).onfinish = () => dot.remove();
}

function heard(updates) {
  for (const u of updates) {
    const c = collectorOf(u);
    if (!c) continue;
    CITIES[c.city].n += 1;
    if (u.as_path?.length) _treeUpdates.push(u);
  }
  _treeUpdates = _treeUpdates.slice(-TREE_KEEP);
  renderHeard();
}

function pushFeedRow(u) {
  const feed = document.getElementById("feed");
  feed.querySelector(".feed-empty")?.remove();
  feed.insertAdjacentHTML("afterbegin", feedRowHtml(u));
  while (feed.children.length > FEED_ROWS) feed.lastElementChild.remove();
  feed.classList.toggle("overflowing", feed.scrollHeight > feed.clientHeight + 1);
}

// Updates arrive in a batch every poll; drip them in across the poll window
// so the feed reads like the stream it is. Each row keeps its real
// timestamp, so nothing is misrepresented about when it happened.
function dripFeed() {
  clearInterval(_feedTimer);
  if (!_feedQueue.length) return;
  const every = Math.min(1500, Math.max(200, (POLL_MS - 1000) / _feedQueue.length));
  _feedTimer = setInterval(() => {
    const u = _feedQueue.shift();
    if (u) {
      pushFeedRow(u);
      pulseRoute(u);
    }
    if (!_feedQueue.length) clearInterval(_feedTimer);
  }, every);
}

let _feedIsSaved = false;
async function loadLive(saved) {
  if (saved && _serverUp) return;
  const live = saved ?? (await fetchApi("live", "/api/live?feed_limit=150"));
  if (!live) return;
  if (!saved && _feedIsSaved && !live.feed.length) return; // just woken: keep the saved view for now
  _live = live;

  // Feed. The first live response replaces saved rows outright: after a
  // Render restart the database is new, so update ids start again from 1.
  if (!saved && _feedIsSaved) {
    _feedIsSaved = false;
    _feedSeenId = null;
    _feedQueue = [];
    clearInterval(_feedTimer);
    document.getElementById("feed").innerHTML = "";
  }
  if (saved) _feedIsSaved = true;
  const fresh = [...live.feed].reverse(); // oldest first
  if (_feedSeenId === null) {
    fresh.slice(-FEED_ROWS).forEach(pushFeedRow);
    heard(fresh);
    fresh.slice(-12).forEach((u, i) => setTimeout(pulseRoute, 300 + i * 260, u));
  } else {
    heard(fresh.filter((u) => u.id > _feedSeenId));
    // anything not yet shown, and drop backlog that wouldn't stay visible anyway
    _feedQueue = _feedQueue.concat(fresh.filter((u) => u.id > _feedSeenId)).slice(-FEED_ROWS * 2);
    dripFeed();
  }
  if (fresh.length) _feedSeenId = Math.max(_feedSeenId ?? 0, fresh[fresh.length - 1].id);
  const newest = live.feed[0];
  document.getElementById("feedHint").textContent = newest
    ? `latest ${timeAgo(newest.timestamp)}`
    : "";

  // Activity chart: all tracked ASNs combined
  const n = live.window_minutes;
  const combined = { announcements: Array(n).fill(0), withdrawals: Array(n).fill(0) };
  for (const a of live.activity)
    for (let i = 0; i < n; i++) {
      combined.announcements[i] += a.announcements[i];
      combined.withdrawals[i] += a.withdrawals[i];
    }
  const hourTotal =
    combined.announcements.reduce((x, y) => x + y, 0) +
    combined.withdrawals.reduce((x, y) => x + y, 0);
  document.getElementById("activityHint").textContent = `${compactNumber(hourTotal)} total`;
  renderIfChanged(
    "activity",
    combined,
    document.getElementById("activityChart"),
    renderBars(combined, 170, false),
  );

  // Share of the last hour, per ASN
  const totals = live.activity
    .map((a) => ({
      asn: a.asn,
      total: a.announcements.reduce((x, y) => x + y, 0) + a.withdrawals.reduce((x, y) => x + y, 0),
    }))
    .sort((x, y) => y.total - x.total);
  const maxT = Math.max(1, totals[0]?.total ?? 1);
  renderIfChanged(
    "share",
    totals,
    document.getElementById("shareBars"),
    totals
      .map(
        (t) => `
    <div class="share-row" style="${ispVar(t.asn)}">
      <span class="nm">${SHORT_NAMES[t.asn]}</span>
      <span class="bar"><span style="width:${((t.total / maxT) * 100).toFixed(1)}%"></span></span>
      <span class="n">${compactNumber(t.total)}</span>
    </div>`,
      )
      .join(""),
  );

  renderGraph(live.upstreams);
}

// ---- Upstream graph -----------------------------------------------------

// The graph is always drawn at its full 10-row height, even while upstreams
// are still being discovered after a restart: if it grew row by row,
// everything below it would jump on each poll.
const GRAPH_W = 1180,
  GRAPH_ROW_H = 46,
  GRAPH_TOP = 6,
  GRAPH_ROWS = 10;
const GRAPH_H = GRAPH_ROWS * GRAPH_ROW_H + GRAPH_TOP * 2;

function renderGraph(edges) {
  const wrap = document.getElementById("graphWrap");
  if (!edges.length) {
    if (_lastRendered.graph === "[]") return;
    _lastRendered.graph = "[]";
    wrap.innerHTML = `<svg viewBox="0 0 ${GRAPH_W} ${GRAPH_H}" width="100%" role="img" aria-label="No upstreams observed yet">
      <text class="graph-empty" x="${GRAPH_W / 2}" y="${GRAPH_H / 2}" text-anchor="middle">No upstreams observed yet. They appear as announcements arrive.</text>
    </svg>`;
    return;
  }
  const sum = (key, val) =>
    edges.reduce((m, e) => ((m[e[key]] = (m[e[key]] || 0) + e.seen_count), m), {});
  const leftTotals = sum("asn"),
    rightTotals = sum("upstream_asn");
  const left = Object.keys(leftTotals)
    .map(Number)
    .sort((a, b) => leftTotals[b] - leftTotals[a]);
  const right = Object.keys(rightTotals)
    .map(Number)
    .sort((a, b) => rightTotals[b] - rightTotals[a])
    .slice(0, 10);
  const shown = edges.filter((e) => right.includes(e.upstream_asn));
  const names = Object.fromEntries(edges.map((e) => [e.upstream_asn, e.upstream_name]));

  const W = GRAPH_W,
    rowH = GRAPH_ROW_H,
    nodeW = 290,
    H = GRAPH_H;
  const yOf = (list, asn) => {
    const offset = (H - list.length * rowH) / 2;
    return offset + list.indexOf(asn) * rowH + rowH / 2;
  };
  const maxC = Math.max(...shown.map((e) => e.seen_count));
  const paths = shown
    .map((e) => {
      const y1 = yOf(left, e.asn),
        y2 = yOf(right, e.upstream_asn);
      const x1 = nodeW,
        x2 = W - nodeW,
        mx = (x1 + x2) / 2;
      const sw = (1.5 + 14 * Math.sqrt(e.seen_count / maxC)).toFixed(1);
      return `<path class="edge" style="${ispVar(e.asn)}" data-l="${e.asn}" data-r="${e.upstream_asn}" stroke-width="${sw}"
              d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}"><title>AS${e.upstream_asn} → AS${e.asn}: seen ${e.seen_count}×</title></path>`;
    })
    .join("");
  const node = (side, asn, x, label) => {
    const y = yOf(side === "l" ? left : right, asn);
    return `<g class="node" style="${side === "l" ? ispVar(asn) : ""}" data-side="${side}" data-asn="${asn}" transform="translate(${x},${y - 18})">
      <rect width="${nodeW}" height="36" rx="4"/>
      <text x="14" y="24">${esc(label)}</text>
      <text class="asn" x="${nodeW - 10}" y="24" text-anchor="end">AS${asn}</text>
    </g>`;
  };
  const html = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Upstream networks of tracked Indian ISPs">
    ${paths}
    ${left.map((a) => node("l", a, 0, SHORT_NAMES[a] || `AS${a}`)).join("")}
    ${right.map((a) => node("r", a, W - nodeW, shortHolder(a, names[a]).replace(/^(.{23}).{2,}$/, "$1…"))).join("")}
  </svg>`;
  if (_lastRendered.graph === JSON.stringify(shown)) return;
  _lastRendered.graph = JSON.stringify(shown);
  wrap.innerHTML = html;
}

renderGraph([]); // full-size empty frame until the first poll lands

document.getElementById("graphWrap").addEventListener("mouseover", (ev) => {
  const wrap = ev.currentTarget;
  const g = ev.target.closest(".node");
  wrap.querySelectorAll(".on").forEach((el) => el.classList.remove("on"));
  if (!g) {
    wrap.classList.remove("focus");
    return;
  }
  wrap.classList.add("focus");
  g.classList.add("on");
  const attr = g.dataset.side === "l" ? "data-l" : "data-r";
  const other = g.dataset.side === "l" ? "r" : "l";
  wrap.querySelectorAll(`.edge[${attr}="${g.dataset.asn}"]`).forEach((p) => {
    p.classList.add("on");
    wrap
      .querySelector(`.node[data-side="${other}"][data-asn="${p.getAttribute("data-" + other)}"]`)
      ?.classList.add("on");
  });
});
document
  .getElementById("graphWrap")
  .addEventListener("mouseleave", (ev) => ev.currentTarget.classList.remove("focus"));

// ---- Detector playground ------------------------------------------------

function slash24Inside(prefix) {
  const [addr, len] = prefix.split("/");
  if (addr.includes(":")) return Number(len) < 48 ? `${addr}/48` : prefix;
  return Number(len) < 24 ? `${addr}/24` : prefix;
}

function renderPresets() {
  if (!_asns) return;
  const p = Object.fromEntries(_asns.map((a) => [a.asn, a.sample_prefix]));
  const presets = [];
  if (p[55836])
    presets.push({ label: "Jio announces its own block", prefix: p[55836], origin: 55836 });
  if (p[24560])
    presets.push({
      label: "Exact-prefix hijack of Airtel by AS17557",
      prefix: p[24560],
      origin: 17557,
      title: "AS17557 (Pakistan Telecom) is the network behind the 2008 YouTube hijack",
    });
  if (p[55836])
    presets.push({
      label: "Sneaky more-specific inside Jio by AS4134",
      prefix: slash24Inside(p[55836]),
      origin: 4134,
      title: "AS4134 (China Telecom) leaked ~15% of the internet's routes in April 2010",
    });
  if (_latestEvent)
    presets.push({
      label: "Replay the latest real event",
      prefix: _latestEvent.prefix,
      origin: _latestEvent.observed_origin_asn,
    });
  presets.push({ label: "Google DNS (not Indian)", prefix: "8.8.8.0/24", origin: 15169 });

  renderIfChanged(
    "presets",
    presets,
    document.getElementById("simPresets"),
    presets
      .map(
        (x, i) =>
          `<button type="button" data-i="${i}" title="${esc(x.title || `${x.prefix} from AS${x.origin}`)}">${esc(x.label)}</button>`,
      )
      .join(""),
  );
  document.getElementById("simPresets").onclick = (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    const x = presets[b.dataset.i];
    document.getElementById("simPrefix").value = x.prefix;
    document.getElementById("simOrigin").value = x.origin;
    runDetector();
  };
}

function simStep(n, cls, head, detail, delay) {
  return `<div class="sim-step ${cls}" style="animation-delay:${delay}ms">
    <span class="n">${n}</span><div><div class="h">${head}</div>${detail ? `<div class="d">${detail}</div>` : ""}</div></div>`;
}

async function runDetector() {
  const prefix = document.getElementById("simPrefix").value.trim();
  const origin = document.getElementById("simOrigin").value.trim().replace(/^AS/i, "");
  const out = document.getElementById("simSteps");
  if (!prefix || !/^\d+$/.test(origin)) {
    out.innerHTML = simStep("!", "meh", "Enter a prefix and a numeric origin ASN.", "", 0);
    return;
  }
  out.innerHTML = simStep("…", "", "Checking the baseline and asking RIPEstat for RPKI…", "", 0);
  let r;
  try {
    const resp = await fetch(
      `${API}/api/check?prefix=${encodeURIComponent(prefix)}&origin=${origin}`,
    );
    r = await resp.json();
    if (!resp.ok) throw new Error(typeof r.detail === "string" ? r.detail : "Invalid input");
  } catch (err) {
    out.innerHTML = simStep("!", "bad", "Check failed", esc(err.message), 0);
    return;
  }

  const steps = [];
  if (!r.tracked) {
    steps.push([
      "1",
      "ok",
      `${esc(r.prefix)} isn't in any tracked baseline`,
      "None of the 9 Indian ISPs announce this address space.",
    ]);
    steps.push(["✓", "ok sim-verdict clean", "Ignored, no event", esc(r.explanation)]);
  } else {
    steps.push([
      "1",
      "ok",
      `Belongs to ${esc(r.expected_name)} (AS${r.expected_asn})`,
      r.match_kind === "exact"
        ? "Exact entry in the baseline."
        : "Falls inside a larger block in the baseline, so this is a more-specific.",
    ]);
    const originLabel = `AS${r.origin}${r.origin_name ? ` (${esc(r.origin_name)})` : ""}`;
    if (!r.flagged) {
      steps.push([
        "2",
        "ok",
        `Origin matches: announced by ${originLabel}`,
        "This is the expected owner, so it's normal traffic.",
      ]);
      steps.push([
        "✓",
        "ok sim-verdict clean",
        "Clean, no event",
        "This is what the vast majority of the live feed above looks like.",
      ]);
    } else {
      steps.push([
        "2",
        "bad",
        `Origin mismatch: announced by ${originLabel}`,
        `Expected AS${r.expected_asn}.`,
      ]);
      const rpki = {
        valid: ["ok", "RPKI valid", `A ROA explicitly authorizes AS${r.origin} for this prefix.`],
        invalid: [
          "bad",
          `RPKI ${esc(r.rpki_status)}`,
          r.rpki_status === "invalid_length"
            ? `A ROA covers this space, but not at a prefix this specific.`
            : `A ROA exists for this space and AS${r.origin} isn't on it.`,
        ],
      }[r.rpki_status?.startsWith("invalid") ? "invalid" : r.rpki_status] || [
        "meh",
        `RPKI ${esc(r.rpki_status ?? "unavailable")}`,
        "No ROA covers this, so RPKI can't confirm or reject it.",
      ];
      steps.push(["3", ...rpki]);
      steps.push([
        "!",
        `sim-verdict ${r.severity}`,
        `<span class="badge ${r.severity}">${r.severity}</span>, would be logged as <code>${r.event_type}</code>`,
        WHY[r.severity],
      ]);
    }
  }
  out.innerHTML = steps.map((s, i) => simStep(s[0], s[1], s[2], s[3], i * 220)).join("");
}

document.getElementById("simForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  runDetector();
});

// ---- Boot + polling -----------------------------------------------------

document.getElementById("sevFilter").addEventListener("change", () => loadEvents());

// While the server wakes, one poll can take ~50s; don't stack more on top.
let _polling = false;
async function poll() {
  if (_polling) return;
  _polling = true;
  try {
    await loadLive(); // first, so Overview and the ASN cards can use it
    await Promise.all([loadStatus(), loadAsns(), loadEvents()]);
  } finally {
    _polling = false;
  }
}
poll(); // start waking the server first...
showSavedData(); // ...and meanwhile draw the newest saved data
loadAnalysis(); // committed files from Pages: never waits for the server
setInterval(poll, POLL_MS);
// The committed files change a few times a day at most.
setInterval(loadAnalysis, 30 * 60 * 1000);
