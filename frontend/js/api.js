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
