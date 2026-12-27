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
