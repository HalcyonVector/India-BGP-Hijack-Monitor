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
