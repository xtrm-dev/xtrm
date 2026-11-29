// Specialists in the sidebar mockups (XTRM-1062). Static frames; frame ids match
// docs/design/specialists.md. No application code.
//
// Every string below is copied from the specialists runtime, not invented:
//   marker   src/tools/specialist/specialist-display.ts:207-220  (◐◓◑◒ spinner, ● idle, ! ask, ✓ settled, ✕ failed)
//   verb     src/tools/specialist/specialist-display.ts:185-196  (starting running waiting "needs reply" escalated
//                                                                settled failed stopped idle blocked)
//   metrics  src/tools/specialist/specialist-display.ts:248-266  (`<elapsed> <n> turn(s) <spend>`, `asked 19s`, `idle 42s`)
//   work     src/tools/specialist/specialist-display.ts:98-100   (issue_ref ?? bead_id ?? issue_id)
//   identity `<specialist>:<shortId>`  plugins/specialists/hooks/register.tsx:244
//   header   `Specialists · <display header>`  plugins/specialists/hooks/register.tsx:270
const P = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  folder: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>',
  sidebar: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  network: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3M12 12V8"/>',
}
const i = (n, s = 14) =>
  `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${P[n]}</svg>`
const chev = (open) => `<span class="chev">${i(open ? "down" : "right", 14)}</span>`

// ---- data (live evidence, 2026-11-29) ---------------------------------------
// Dispatchers and their activations as the transcripts hold them (XTRM-1062 §2).
const TREES = [
  {
    session: "core",
    windows: [
      {
        name: "workers",
        panes: [
          {
            id: "%31", name: "corefix", role: "work", rt: "Pi", repo: "core", status: "run", dot: "run",
            specialists: [
              { id: "9a61d0c4", sp: "executor", verb: "running", mark: "◑", cls: "run", work: "CORE-2834", metrics: "1m29s 19 turns 452k" },
              { id: "b6f7e7e6", sp: "explorer", verb: "blocked", mark: "!", cls: "blk", work: "CORE-2831", metrics: "asked 19s" },
              { id: "cc9ad0a6", sp: "pr-reviewer", verb: "settled", mark: "✓", cls: "ok", work: "CORE-2829", metrics: "18m03s 26 turns 1.2M" },
            ],
          },
        ],
      },
    ],
  },
  {
    session: "xtrm",
    windows: [
      {
        name: "threads",
        panes: [
          {
            id: "%33", name: "xtrm-xt-claude-threadlead2", role: "lead", rt: "Claude", repo: "xtrm", status: "run", dot: "run",
            specialists: [
              { id: "7a49c472", sp: "pr-reviewer", verb: "failed", mark: "✕", cls: "err", work: "XTRM-1187", metrics: "4m12s 9 turns 96k" },
              { id: "389f7f32", sp: "pr-reviewer", verb: "settled", mark: "✓", cls: "ok", work: "XTRM-1190", metrics: "22m40s 31 turns 1.4M" },
            ],
          },
          {
            id: "%0", name: "thread-lead", role: "lead", rt: "Claude", repo: "xtrm", status: "att", dot: "att",
            specialists: [
              { id: "0320ec83", sp: "pr-reviewer", verb: "failed", mark: "✕", cls: "err", work: "XTRM-901", metrics: "12m20s 14 turns 310k" },
              { id: "af2b075c", sp: "executor", verb: "settled", mark: "✓", cls: "ok", work: "XTRM-1098", metrics: "1h02m 44 turns 2.8M" },
            ],
          },
        ],
      },
    ],
  },
]

// T3: a dispatcher with many activations, in the plugin's order (blocked, live, then the rest).
const MANY = [
  { id: "1f4d0c33", sp: "reviewer", verb: "blocked", mark: "!", cls: "blk", work: "XTRM-1201", metrics: "asked 2m41s" },
  { id: "9a61d0c4", sp: "executor", verb: "running", mark: "◓", cls: "run", work: "CORE-2834", metrics: "3m02s 6 turns 88k" },
  { id: "4b0c9d21", sp: "executor", verb: "idle", mark: "●", cls: "idle", work: "CORE-2836", metrics: "idle 42s" },
  { id: "77ae2105", sp: "debugger", verb: "running", mark: "◑", cls: "run", work: "XTRM-1199", metrics: "11m40s 22 turns 610k" },
  { id: "cc9ad0a6", sp: "pr-reviewer", verb: "settled", mark: "✓", cls: "ok", work: "CORE-2829", metrics: "18m03s 26 turns 1.2M" },
  { id: "389f7f32", sp: "explorer", verb: "settled", mark: "✓", cls: "ok", work: "XTRM-1190", metrics: "6m10s 8 turns 140k" },
  { id: "5c2b8e71", sp: "planner", verb: "settled", mark: "✓", cls: "ok", work: "XTRM-1184", metrics: "9m44s 12 turns 260k" },
  { id: "6d1a9406", sp: "quant-ops", verb: "failed", mark: "✕", cls: "err", work: "XTRM-1177", metrics: "3m55s 7 turns 71k" },
  { id: "8e0f3b12", sp: "seconder", verb: "stopped", mark: "●", cls: "stop", work: "XTRM-1171", metrics: "41s 1 turn 12k" },
]

const pane = ({ id, name, role, rt, repo, status, dot, specialists, open = false, hov = false }) => {
  const n = specialists?.length ?? 0
  return `<div class="row p ${hov ? "hov" : ""}" data-pane="${id}">
    <div class="ind" style="--indent:16px">
      <div style="display:flex;align-items:center;gap:4px;min-width:0">
        <span class="nm">${name}</span>${n ? chev(open) : ""}
      </div>
      <div class="l2"><span class="${role === "lead" ? "lead" : "role"}">${role}</span><span>·</span><span>${rt}</span><span>${i("folder", 11)}</span><span>${repo}</span></div>
    </div>
    <div class="rc">${n ? `<span class="cnt">${n}</span>` : ""}<span class="dot ${dot}"></span></div>
  </div>`
}

const specialRow = ({ id, sp, verb, mark, cls, work, metrics, last, sel }) => `<div class="sprow ${last ? "last" : ""} ${sel ? "sel" : ""}">
  <span class="mark ${cls}">${mark}</span>
  <span class="who"><span class="nm2">${sp}</span></span>
  <span class="verb ${cls === "blk" ? "blk" : cls === "err" ? "err" : ""}">${verb}</span>
  <span class="work">${work}</span>
</div>`

const spBlock = (list, { sel } = {}) =>
  `<div class="spblock" style="--sp-indent:16px">${list
    .map((s, k) => specialRow({ ...s, last: k === list.length - 1, sel: sel === s.id })).join("")}</div>`

// The group header reuses the runtime's fleet-header rule over the group's own rows:
// exclusive counts, blocked = a row with an ask, live = running/starting.
const fleetHeader = (list) => {
  const blocked = list.filter((s) => s.cls === "blk").length
  const running = list.filter((s) => s.cls === "run").length
  const parts = []
  if (running) parts.push(`${running} running`)
  if (list.some((s) => s.verb === "waiting")) parts.push(`${list.filter((s) => s.verb === "waiting").length} waiting`)
  if (blocked) parts.push(`${blocked} blocked`)
  return parts.length ? parts.join(" ") : "idle"
}

const orphanGroup = (list) => `<div class="sph">
  <span class="t">Specialists<span class="d"> · </span></span><span class="verb">${fleetHeader(list)}</span>
  <div class="rc"><span class="cnt">${list.length}</span>${i("down", 14)}</div>
</div>${spBlock(list)}`

const tree = ({ expanded = [], sel, orphan = false, many = false }) => {
  const rows = []
  TREES.forEach((session) => {
    rows.push(`<div class="row g hov"><div class="ind" style="--indent:0">${i("folder", 14)}<span class="nm">${session.session}</span><span class="cnt" style="margin-left:auto">${session.windows.length}</span></div></div>`)
    session.windows.forEach((w) => {
      rows.push(`<div class="row g"><div class="ind" style="--indent:8px"><span class="nm">${w.name}</span>${chev(true) }</div></div>`)
      w.panes.forEach((p, index) => {
        const open = expanded.includes(p.id)
        rows.push(pane({ ...p, open, specialists: many && index === 0 ? MANY : p.specialists }))
        if (open) rows.push(spBlock(many && index === 0 ? MANY : p.specialists, { sel }))
      })
    })
  })
  if (orphan) rows.push(orphanGroup([{ id: "5b7ce104", sp: "executor", verb: "running", mark: "◐", cls: "run", work: "CORE-2798", metrics: "48m12s 61 turns 3.1M" }]))
  return rows.join("")
}

const sidebar = ({ expanded = [], sel, orphan = false, many = false }) => `<div class="side">
  <div class="hdr"><span class="ib">${i("menu")}</span><div class="seg"><span class="on">Work</span><span>Agent</span></div><span class="sp"></span><span class="ib">${i("network")}</span><span class="ib">${i("sidebar")}</span></div>
  <div class="sh"><span class="txs muted">Sessions</span><span class="plus">${i("plus", 14)}</span></div>
  <div class="tree">${tree({ expanded, sel, orphan, many })}</div>
</div>`

const mainThread = (title) => `<div class="main">
  <div class="top"><span class="ib">${i("sidebar")}</span><span class="t ink">${title}</span><div class="r">${i("network", 16)}</div></div>
  <div class="thread"><div class="lane">
    <div class="ev"><div class="p">Review PR #538 when the branch cools down; report file:line for every finding.</div></div>
    <div class="ev"><div class="p muted">Two dispatches landed. One reviewer is blocked on a question, the executor is on CORE-2834.</div></div>
  </div></div>
</div>`

// T4: the selected activation, read-only, with the canonical strings in its header.
const activationThread = () => `<div class="main">
  <div class="top"><span class="ib">${i("sidebar")}</span><span class="t ink">pr-reviewer:cc9ad0a6</span><div class="r">${i("network", 16)}</div></div>
  <div class="thread"><div class="lane">
    <div class="head">
      <div class="l1"><span class="mark ok" style="width:12px;text-align:center;color:var(--x-ink-faint)">✓</span><span class="nm">pr-reviewer:cc9ad0a6</span><span class="verb">settled</span><span class="work">CORE-2829</span><span class="faint">18m03s 26 turns 1.2M</span></div>
      <div class="meta">
        <div><span class="k">dispatcher</span><span class="v">corefix · %31 · 01a226f6-8022</span></div>
        <div><span class="k">activation</span><span class="v">act:cc9ad0a6-925</span></div>
        <div><span class="k">session</span><span class="v">01a22704-31c1-7060-8b3e-33fe80d8405a</span></div>
        <div><span class="k">worktree</span><span class="v">core/.xtrm/worktrees/core-sp-pr-reviewer-core-2829</span></div>
        <div><span class="k">transcript</span><span class="v">~/.pi/agent/sessions/--home-dawid-dev-core-…--/2026-11-29T11-15-16-033Z_01a22704-….jsonl</span></div>
      </div>
    </div>
    <div class="banner">read-only · the activation session is the specialists host's; this view replays its transcript</div>
    <div class="ev"><div class="k">contract</div><div class="p">PROBLEM: the two commits on PR #526 need an independent review…</div></div>
    <div class="ev"><div class="k">tool call · bash</div><div class="tool">npm run typecheck --workspace packages/pi-viewer</div></div>
    <div class="ev"><div class="k">assistant</div><div class="p">Verdict: approve with nits. Four findings, one major.</div></div>
  </div></div>
</div>`

// T5: the geometry, measured against the row box.
const geo = () => `<div class="main" style="background:var(--x-deep)">
  <div class="geo">
    <div class="panel">
      <div class="tree">
        <div class="row p">
          <div class="ind" style="--indent:16px">
            <div style="display:flex;align-items:center;gap:4px;min-width:0"><span class="nm">corefix</span>${chev(true)}</div>
            <div class="l2"><span class="role">work</span><span>·</span><span>Pi</span><span>${i("folder", 11)}</span><span>core</span></div>
          </div>
          <div class="rc"><span class="cnt">3</span><span class="dot run"></span></div>
        </div>
        ${spBlock([
          { id: "9a61d0c4", sp: "executor", verb: "running", mark: "◑", cls: "run", work: "CORE-2834", metrics: "" },
          { id: "b6f7e7e6", sp: "explorer", verb: "blocked", mark: "!", cls: "blk", work: "CORE-2831", metrics: "" },
          { id: "cc9ad0a6", sp: "pr-reviewer", verb: "settled", mark: "✓", cls: "ok", work: "CORE-2829", metrics: "" },
        ])}
      </div>
      <div class="guide" style="left:8px"></div>
      <div class="guide" style="left:16px"></div>
      <div class="guide" style="left:24px"></div>
      <div class="guide" style="left:30px"></div>
      <div class="guide" style="left:42px"></div>
      <div class="cap">8 · 16 · 24 · 30 · 42 px</div>
    </div>
    <div class="rules">
      <h3>Geometry, measured from the row box</h3>
      <table>
        <tr><th></th><th>level</th><th>indent</th><th>x</th><th>text x</th></tr>
        <tr><td>1</td><td>row padding</td><td><code>px-2</code></td><td>8</td><td>—</td></tr>
        <tr><td>2</td><td>window</td><td><code>8</code></td><td>16</td><td>16 · connector</td></tr>
        <tr><td>3</td><td>pane</td><td><code>16</code></td><td>24</td><td>24 · dispatcher text = child content</td></tr>
        <tr><td>4</td><td>specialist</td><td><code>16</code> + elbow</td><td>30</td><td>30 · marker slot, 12 wide</td></tr>
        <tr><td>5</td><td>specialist</td><td>—</td><td>42</td><td>42 · child text</td></tr>
      </table>
      <p><code>--row-indent: (level - 1) × 8px</code> (<code>INDENT_REM = 0.5</code>). Row box padding <code>8px</code> (<code>px-2</code>). A pane at level 2 (single-pane window, <code>flatten()</code>) puts its text at 16; its children follow: connector on 8, content on 16.</p>
      <p>Connector: <code>1px</code> <code>--x-border</code> on the indent edge, an <code>8px</code> elbow with a <code>4px</code> bottom-left radius that lands on the child's content start. The vertical starts at the dispatcher row's bottom edge and stops at the last child's centre (<code>y = 12</code> of a <code>24px</code> row); it is a single element on the block, so nine children cost one hairline, not nine.</p>
      <p>Child row: <code>24px</code> high, <code>gap 6px</code>, markdown slot <code>12px</code>, text <code>12/16</code>. No child row has its own disclosure or status dot; its state is the marker and the verb.</p>
      <p>Disclosure: the chevron sits immediately after the pane name (<code>14px</code>, <code>ink-faint</code> — the group rows' position and rule: chevron click toggles only). The count sits in the right cluster before the status dot, in the slot the timestamps use.</p>
    </div>
  </div>
</div>`

const FRAMES = [
  {
    id: "T1", t: "A dispatcher, its specialists nested", why: "Pane %31 corefix (Pi dispatcher) expanded: two live children and one settled. The child rows start at the pane's text column with a rounded elbow that attaches to the row above; the disclosure chevron sits after the name and the count before the status dot.",
    d: () => `<div class="frame desktop">${sidebar({ expanded: ["%31"], orphan: false })}${mainThread("corefix")}</div>`,
  },
  {
    id: "T2", t: "Collapsed: the count carries the children", why: "Every dispatcher folded. The count is the number of activations the row holds; the chevron points right. Nothing else moves — the pane rows keep their height and their text column.",
    d: () => `<div class="frame desktop">${sidebar({ expanded: [] })}${mainThread("xtrm-xt-claude-threadlead2")}</div>`,
  },
  {
    id: "T3", t: "Many activations, and a dispatcher that is not a live pane", why: "Nine under one dispatcher, ordered as the plugin orders them (blocked, then live, then the rest), every row 24px. The two `executor` rows show how duplicates stay readable: the work ref distinguishes them, and the activation id stays in the row's tooltip, its accessible label and the header. Nine rows fit without a scrollbar at 1440x820. The bottom group holds an activation whose dispatcher pane is gone: it has no row to nest under, so it is listed under a group header that applies the plugin's own fleet header to the group's rows, `Specialists · 1 running`.",
    d: () => `<div class="frame desktop tall">${sidebar({ expanded: ["%31"], many: true, orphan: true })}${mainThread("corefix")}</div>`,
  },
  {
    id: "T4", t: "Selecting a child: the activation, read-only", why: "A child row selects; the main pane replays the activation's own Pi session transcript. The header carries the same marker, identity, verb, work and metrics as the row, plus the dispatcher, activation id, session id and worktree read from the transcripts.",
    d: () => `<div class="frame desktop">${sidebar({ expanded: ["%31"], sel: "cc9ad0a6" })}${activationThread()}</div>`,
  },
  {
    id: "T5", t: "The indent geometry", why: "Guides at 8/16/24/30/42 px from the row box: row padding, indent edge (connector), dispatcher text = child content, marker, child text. The elbow is 8px wide with a 4px radius; the vertical is 1px on the indent edge.",
    d: () => `<div class="frame desktop wide">${geo()}</div>`,
  },
]

const mtop = (t) => `<div class="top" style="padding:0 12px"><span class="ib">${i("menu")}</span><span class="t ink tsm">${t}</span><div class="r"><span class="ib">${i("x")}</span></div></div>`
const MFRAMES = [
  {
    id: "M1", t: "Phone: the same nest", why: "390 wide: the sidebar is the screen. The nest, the elbow and the 24px child rows are unchanged; the identity column truncates at the specialist name and keeps the short id.",
    d: () => `<div class="frame mobile">${mtop("Sessions")}<div class="side" style="flex:1">${sidebar({ expanded: ["%31"] }).replace(/^<div class="side">|<\/div>$/g, "")}</div></div>`,
  },
  {
    id: "M2", t: "Phone: a selected activation", why: "Tap a child: the transcript replaces the tree, the header keeps the canonical strings. Back returns to the tree with the child selected.",
    d: () => `<div class="frame mobile">${mtop("pr-reviewer:cc9ad0a6")}${activationThread().replace('class="main"', 'class="main" style="flex:1"')}</div>`,
  },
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
