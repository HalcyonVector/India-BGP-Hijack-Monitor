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
