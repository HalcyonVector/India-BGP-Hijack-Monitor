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
