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
