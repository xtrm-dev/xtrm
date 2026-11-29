// Agent graph mockups (XTRM-1181). Static frames; frame ids match
// docs/design/xtrm-1181-agent-graph.md. No application code. The layout function below is the
// prototype of the phase-2 builder: a layered tidy tree, roots stacked, parent centred on its children.
const P = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  folder: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>',
  sidebar: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  server: '<rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><path d="M6 6h.01M6 18h.01"/>',
  // lucide "network": the graph button
  network: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3M12 12V8"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
}
const i = (n, s = 14) =>
  `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${P[n]}</svg>`

// ---- data -----------------------------------------------------------------
// LIVE: the default server on 2026-11-29 12:08 (tmux list-panes -a with the @agent_* options). Names are
// the sidebar's (pane titles); status words are illustrative.
const LIVE = [
  { id: "%0", name: "thread-lead", role: "lead", rt: "Claude", repo: "xtrm", issue: "XTRM-1098", loc: "xx › threads", st: "working", holder: "thread-lead" },
  { id: "%30", name: "retryui", rt: "Pi", repo: "xtrm", issue: "XTRM-1179", loc: "xx › workers", branch: "xt/retryui", st: "working", parent: "%0", disp: "thread-lead" },
  { id: "%32", name: "graphview", rt: "Claude", repo: "xtrm", issue: "XTRM-1181", loc: "xx › workers", branch: "xt/graphview", st: "working", parent: "%0", disp: "thread-lead" },
  { id: "%31", name: "corefix", rt: "Pi", repo: "core", issue: "CORE-2812", loc: "xx › workers", branch: "xt/corefix", st: "idle", parent: "%0", disp: "thread-lead" },
  { id: "%7", name: "xtrm-xt-pi-dulu", rt: "Pi", repo: "xtrm", loc: "xx › threads", branch: "main", st: "idle" },
  { id: "%5", name: "xtrm-xt-claude-25nn", role: "advisor", rt: "Claude", repo: "xtrm", loc: "xx › console-ui", branch: "xt/25nn", st: "idle" },
  { id: "%11", name: "core-xt-claude-k9lz", role: "advisor", rt: "Claude", repo: "core", loc: "xx › node", branch: "main", st: "attention" },
  { id: "%9", name: "core-xt-pi-9hym", rt: "Pi", repo: "core", loc: "xx › node", branch: "main", st: "idle" },
]
// GATE: the phase-2 gate shape plus every edge state the builder must draw (private server, two sessions).
const GATE = [
  { id: "%1", name: "gate-lead", role: "lead", rt: "Claude", repo: "scratch", issue: "GATE-1", loc: "gate › lead", st: "working", holder: "gate-lead" },
  { id: "%2", name: "worker-a", role: "worker", rt: "Pi", repo: "scratch", issue: "GATE-2", loc: "gate › workers", branch: "xt/worker-a", st: "working", parent: "%1", disp: "gate-lead", holder: "worker-a" },
  { id: "%3", name: "child-a1", role: "test-runner", rt: "Pi", repo: "scratch", issue: "GATE-3", loc: "gate-2 › child", branch: "xt/child-a1", st: "idle", parent: "%2", disp: "worker-a" },
  { id: "%4", name: "worker-b", role: "worker", rt: "Claude", repo: "scratch", issue: "GATE-4", loc: "gate › workers", branch: "xt/worker-b", st: "attention", parent: "%1", disp: "someone-else", conflict: true },
  { id: "%6", name: "worker-c", rt: "Pi", repo: "scratch", issue: "GATE-5", loc: "gate › workers", branch: "xt/worker-c", st: "idle", disp: "gate-lead", byName: "%1" },
  { id: "%8", name: "orphan-d", rt: "Pi", repo: "scratch", issue: "GATE-6", loc: "gate-2 › orphans", branch: "xt/orphan-d", st: "error", parent: "%12", disp: "old-lead", gone: true },
  { id: "%9", name: "loop-e", rt: "Pi", repo: "scratch", loc: "gate-2 › loop", st: "idle", parent: "%10" },
  { id: "%10", name: "loop-f", rt: "Pi", repo: "scratch", loc: "gate-2 › loop", st: "idle", parent: "%9", cycleRoot: true, cycle: "parent loop-e" },
]

// ---- layout (prototype of src/lib/graph-layout.ts) -------------------------
const W = 232, H = 64, GH = 44, COL = 300, GAP = 12
function forest(agents) {
  const by = new Map(agents.map((a) => [a.id, a]))
  const kids = new Map()
  const roots = []
  const ghosts = []
  for (const a of agents) {
    const p = a.cycleRoot ? null : a.parent && by.has(a.parent) ? a.parent : a.byName || null
    if (p) (kids.get(p) ?? kids.set(p, []).get(p)).push(a)
    else if (a.gone) { const g = { id: `ghost:${a.parent}`, ghost: true, name: `${a.parent} · parent gone`, disp: a.disp }; ghosts.push(g); kids.set(g.id, [a]); roots.push(g) }
    else roots.push(a)
  }
  const linked = roots.filter((r) => kids.has(r.id))
  const unlinked = roots.filter((r) => !kids.has(r.id))
  return { kids, linked, unlinked }
}
function layout(agents) {
  const { kids, linked, unlinked } = forest(agents)
  const pos = new Map()
  let y = 0
  const place = (n, d) => {
    const ch = kids.get(n.id) ?? []
    const h = n.ghost ? GH : H
    if (!ch.length) { pos.set(n.id, { n, x: d * COL, y, h }); y += H + GAP; return }
    const ys = ch.map((c) => (place(c, d + 1), pos.get(c.id).y))
    const top = ys[0], bot = ys[ys.length - 1]
    pos.set(n.id, { n, x: d * COL, y: (top + bot) / 2 + (H - h) / 2, h })
  }
  for (const r of linked) { place(r, 0); y += 16 }
  const edges = []
  for (const [pid, ch] of kids) for (const c of ch) edges.push({ from: pos.get(pid), to: pos.get(c.id), c })
  return { pos, edges, height: y, unlinked }
}

// ---- pieces ---------------------------------------------------------------
function roleLabel(r) {
  if (!r) return ""
  const l = r.charAt(0).toUpperCase() + r.slice(1)
  if (r === "lead") return `<span class="lead">${l}</span>`
  if (r === "manager") return `<span class="b" style="color:var(--x-role-manager-ink)">${l}</span>`
  return `<span class="role">${l}</span>`
}
function node(a, x, y, o = {}) {
  const style = x === undefined ? "" : `left:${x}px;top:${y}px`
  if (a.ghost) return `<div class="node ghost" style="${style}"><div class="l1"><span class="nm">${a.name}</span></div><div class="l2"><span>dispatcher <span class="mono">${a.disp}</span> not on this server</span></div></div>`
  const cls = [o.cur && "cur", o.hov && "hov", o.dim && "dim"].filter(Boolean).join(" ")
  const badge = a.conflict ? '<span class="badge">dispatcher differs</span>' : a.cycle ? `<span class="badge">cycle · ${a.cycle}</span>` : ""
  return `<div class="node ${cls}" style="${style}">
    <div class="l1"><span class="gdot ${a.st}"></span><span class="nm">${a.name}</span>${badge}<span class="host" title="This machine">${i("monitor", 12)}</span></div>
    <div class="l2">${roleLabel(a.role)}<span>${a.rt}</span>${a.issue ? `<span class="mono">${a.issue}</span>` : ""}<span style="display:inline-flex;gap:2px;align-items:center">${i("folder", 10)}${a.repo}</span></div>
    <div class="l3"><span>${a.loc}</span>${a.branch ? `<span class="mono">${a.branch}</span>` : ""}</div></div>`
}
function edgePath(e) {
  const x1 = e.from.x + W, y1 = e.from.y + e.from.h / 2, x2 = e.to.x, y2 = e.to.y + H / 2
  const mx = (x1 + x2) / 2
  return `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`
}
function edgeKind(c) {
  if (c.byName) return "name"
  if (c.conflict || c.gone || !c.disp) return "pane"
  return "solid"
}
function canvas(agents, o = {}) {
  const L = layout(agents)
  const ox = 24, oy = 20
  const lineage = o.hover ? new Set([o.hover, ...(agents.find((a) => a.id === o.hover)?.parent ? [agents.find((a) => a.id === o.hover).parent] : [])]) : null
  const edges = L.edges.map((e) => {
    const hot = lineage && lineage.has(e.c.id) && lineage.has(e.from.n.id)
    return `<path class="edge ${edgeKind(e.c)} ${hot ? "hot" : lineage ? "dim" : ""}" d="${edgePath(e)}"/>`
  }).join("")
  const nodes = [...L.pos.values()].map((p) => node(p.n, p.x, p.y, { cur: o.cur === p.n.id, hov: o.hover === p.n.id, dim: lineage && !lineage.has(p.n.id) })).join("")
  const unl = L.unlinked.length && o.unlinked !== false
    ? `<div class="unl" style="top:${oy + L.height + 16}px"><div class="uh"><span>Not dispatched by an agent · ${L.unlinked.length}</span><span class="rule"></span></div><div class="ug">${L.unlinked.map((a) => node(a, undefined, undefined, { dim: !!lineage, cur: o.cur === a.id })).join("")}</div></div>`
    : ""
  return `<div class="canvas"><div style="position:absolute;left:${ox}px;top:${oy}px"><svg class="edges" width="1" height="1">${edges}</svg>${nodes}</div>${unl}${o.tip || ""}</div>`
}
function gbar(o = {}) {
  const sessions = o.sessions || ["xx"]
  const chips = sessions.length > 1 ? `<span class="chip on">All sessions</span>${sessions.map((s) => `<span class="chip">${s}</span>`).join("")}` : `<span class="chip on">xx</span>`
  return `<div class="gbar">${chips}<span class="chip ${o.unlinked === false ? "" : "on"}">Show unlinked</span><span class="sp"></span>
  <span class="legend"><span><i></i>pane and dispatcher agree</span><span><i class="dash"></i>pane only</span><span><i class="dot"></i>dispatcher name only</span></span></div>`
}

// ---- sidebar and top bar (live tree, README "Sidebar") ---------------------
function prow(name, role, rt, repo, st, ind, cls = "") {
  return `<div class="row p ${cls}" style="padding-left:${8 + ind * 12}px"><div style="min-width:0;flex:1"><div class="tsm ink" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${name}</div>
  <div class="l2">${roleLabel(role)}<span>${rt}</span><span style="display:inline-flex;gap:2px;align-items:center">${i("folder", 10)}${repo}</span></div></div><span class="dot ${st === "working" ? "run" : st === "error" ? "err" : "idle"}"></span></div>`
}
const grow = (name, n, ind, session) =>
  `<div class="row g" style="padding-left:${8 + ind * 12}px"><span class="tsm ${session ? "b ink" : "m muted"}">${name}</span><span class="chev">${i("down", 12)}</span><span class="slot"><span class="cnt">${n}</span></span></div>`
function sidebar(o = {}) {
  return `<aside class="side" style="${o.mobile ? "width:300px;position:absolute;z-index:31;left:0;top:0;bottom:0;box-shadow:var(--x-shadow-float)" : ""}">
  <div class="hdr"><div class="seg"><span>Work</span><span class="on">Agents</span></div><span class="ib" style="margin-left:auto">${i("sidebar")}</span></div>
  <div class="sh"><h2 class="tsm m ink" style="margin:0">Sessions</h2><span class="txs faint">8</span>
    <span class="ib gbtn ${o.on ? "on" : ""}" aria-label="Agent graph" style="${o.on ? "color:var(--x-ink)" : ""}">${i("network")}</span><span class="ib plus" aria-label="New thread in new session">${i("plus")}</span>
    ${o.tip ? `<span class="tip-g">Agent graph <span class="kbd">⌃⌥G</span></span>` : ""}</div>
  <div class="tree">
    ${grow("xx", 8, 0, true)}
    ${grow("threads", 2, 1)}${prow("thread-lead", "lead", "Claude", "xtrm", "working", 2)}${prow("xtrm-xt-pi-dulu", null, "Pi", "xtrm", "idle", 2)}
    ${prow("xtrm-xt-claude-25nn", "advisor", "Claude", "xtrm", "idle", 1)}
    ${grow("node", 2, 1)}${prow("core-xt-claude-k9lz", "advisor", "Claude", "core", "attention", 2)}${prow("core-xt-pi-9hym", null, "Pi", "core", "idle", 2)}
    ${grow("workers", 3, 1)}${prow("retryui", null, "Pi", "xtrm", "working", 2)}${prow("graphview", null, "Claude", "xtrm", "working", 2, o.on ? "" : "sel")}${prow("corefix", null, "Pi", "core", "idle", 2)}
  </div></aside>`
}
function topbar(title) {
  return `<div class="top"><span class="tsm m ink">${title}</span><span class="txs faint">read-only · updates with the sidebar</span>
  <span class="r"><span class="ib">${i("sun")}</span><span class="ib" title="Close graph (Esc)">${i("x")}</span></span></div>`
}
const desktop = (side, body) => `<div class="frame desktop">${side}<div class="main">${body}</div></div>`

// ---- frames ---------------------------------------------------------------
const tipG2 = `<div class="etip" style="left:600px;top:150px">
  <div class="h">thread-lead → graphview</div>
  <div class="r"><span class="k">@agent_parent_pane</span><span class="mono">%0</span><span class="ok">live pane</span></div>
  <div class="r"><span class="k">@agent_dispatcher</span><span class="mono">thread-lead</span><span class="ok">= %0 @agent_holder</span></div>
  <div class="r"><span class="k">issue</span><span class="mono">XTRM-1181</span></div>
  <div class="r"><span class="k">source</span><span>tmux pane options, read with list-panes</span></div></div>`
const FRAMES = [
  { id: "G1", t: "Graph open, live data", why: "The default server at 12:08: one lead dispatched three workers; four agents were started by the operator and sit under Not dispatched by an agent. The current thread (graphview) carries the accent ring.",
    d: () => desktop(sidebar({ on: true }), topbar("Agent graph") + `<div class="graph">${gbar()}${canvas(LIVE, { cur: "%32" })}</div>`) },
  { id: "G2", t: "Hover: lineage and edge evidence", why: "Hovering a node lights its edge to the parent and dims the rest; the tooltip names each option and whether the two signals agree. Click opens the thread.",
    d: () => desktop(sidebar({ on: true }), topbar("Agent graph") + `<div class="graph">${gbar()}${canvas(LIVE, { cur: "%32", hover: "%32", tip: tipG2 })}</div>`) },
  { id: "G3", t: "Every edge state (gate shape)", why: "Two sessions, depth 2 (lead → worker-a → child-a1, across sessions), a dispatcher that differs (dashed + badge), a dispatcher-name-only link (dotted), a parent that is gone (ghost), and a cycle broken at loop-f (badge).",
    d: () => desktop(sidebar({ on: true }), topbar("Agent graph") + `<div class="graph">${gbar({ sessions: ["gate", "gate-2"] })}${canvas(GATE, { cur: "%2" })}</div>`) },
  { id: "G4", t: "Entry button and the empty state", why: "The Sessions header carries the graph button left of the \"+\"; tooltip with the shortcut. With no dispatch edge on the server, the view says so and how edges appear; agents still list under Not dispatched.",
    d: () => desktop(sidebar({ tip: true }), topbar("Agent graph") + `<div class="graph">${gbar({ unlinked: false })}<div class="empty"><div><h3>No agent dispatched another on this server</h3><p>An agent started with <span class="mono">xt pi</span> or <span class="mono">xt claude</span> from another agent's pane is drawn under that agent. Agents the operator started are listed under Not dispatched by an agent.</p></div></div></div>`) },
]
function outline(agents, o = {}) {
  const { kids, linked, unlinked } = forest(agents)
  const rows = []
  const walk = (n, d) => {
    const k = edgeKind(n)
    rows.push(`<div class="orow" style="margin-left:${d * 16}px">${d ? `<span class="elbow ${k === "solid" ? "" : "pane"}" style="left:-12px"></span>` : ""}${node(n, undefined, undefined, { cur: o.cur === n.id })}</div>`)
    for (const c of kids.get(n.id) ?? []) walk(c, d + 1)
  }
  linked.forEach((r) => walk(r, 0))
  return `<div class="outline">${rows.join("")}<div class="mhead">Not dispatched by an agent · ${unlinked.length}</div>${unlinked.map((a) => `<div class="orow">${node(a)}</div>`).join("")}</div>`
}
const mtop = (t) => `<div class="mtop"><span class="ib">${i("menu")}</span><span class="tsm m ink">${t}</span><span class="r"><span class="ib">${i("x")}</span></span></div>`
const MFRAMES = [
  { id: "M1", t: "Phone: the forest as an outline", why: "No canvas at 390: the same forest, indented 16px a level with elbow connectors; full-width cards; tap opens the thread.",
    d: () => `<div class="frame mobile">${mtop("Agent graph")}<div class="gbar" style="padding:0 12px"><span class="chip on">xx</span><span class="chip on">Show unlinked</span></div>${outline(LIVE, { cur: "%32" })}</div>` },
  { id: "M2", t: "Phone: entry from the sidebar overlay", why: "The button sits in the same Sessions header; opening the graph closes the overlay.",
    d: () => `<div class="frame mobile">${mtop("graphview")}<div class="thread"></div>${`<div class="backdrop"></div>`}${sidebar({ mobile: true, tip: true })}</div>` },
]

function render() {
  const q = new URLSearchParams(location.search)
  const th = q.get("theme")
  document.documentElement.dataset.theme = th || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
  const phone = q.get("w") === "390"
  const only = q.get("f")
  const list = (phone ? MFRAMES : FRAMES).filter((f) => !only || f.id === only)
  document.getElementById("frames").innerHTML = list
    .map((f) => `<section data-frame="${f.id}"><div class="cap"><span class="id">${f.id}</span><b>${f.t}</b><span class="why">${f.why}</span></div><div class="wrap">${f.d()}</div></section>`)
    .join("")
  if (phone) document.getElementById("frames").className = "mgrid"
}
