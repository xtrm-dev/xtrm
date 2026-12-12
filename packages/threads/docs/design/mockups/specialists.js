// Specialists in the sidebar mockups (XTRM-1062). Static frames; frame ids match
// docs/design/specialists.md. No application code.
//
// The row carries no runtime wording (operator ruling R2, 2026-11-29): a specialist child is
// drawn like an agent pane row — name, work ref, and the viewer's own status dot. Strings below
// are the runtime's, used only in the row tooltip, its accessible label and the activation header:
//   marker   src/tools/specialist/specialist-display.ts:207-220  (◐◓◑◒ spinner, ● idle, ! ask, ✓ settled, ✕ failed)
//   verb     src/tools/specialist/specialist-display.ts:185-196  (starting running waiting "needs reply" escalated
//                                                                settled failed stopped idle blocked)
//   metrics  src/tools/specialist/specialist-display.ts:248-266  (`<elapsed> <n> turn(s) <spend>`, `asked 19s`, `idle 42s`)
//   work     src/tools/specialist/specialist-display.ts:98-100   (issue_ref ?? bead_id ?? issue_id)
//   identity `<specialist>:<shortId>`  plugins/specialists/hooks/register.tsx:244
//   dot      src/lib/status-dot.ts  (SIDEBAR_DOT, SIDEBAR_DOT_SHOWN, STATUS_WORD) + src/styles.css:636-670
// The dot is the viewer's agent dot, in the same slot, with the same colours and animations.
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
              { id: "9a61d0c4", sp: "executor", st: "working", verb: "running", work: "CORE-2834", metrics: "1m29s 19 turns 452k" },
              { id: "b6f7e7e6", sp: "explorer", st: "attention", verb: "blocked", work: "CORE-2831", metrics: "asked 19s" },
              { id: "5c2b8e71", sp: "planner", st: "error", verb: "failed", work: "CORE-2829", metrics: "18m03s 26 turns 1.2M" },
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
              { id: "7a49c472", sp: "pr-reviewer", st: "error", verb: "failed", work: "XTRM-1187", metrics: "4m12s 9 turns 96k" },
              { id: "389f7f32", sp: "pr-reviewer", st: "working", verb: "running", work: "XTRM-1190", metrics: "2m40s 3 turns 94k" },
            ],
          },
          {
            id: "%0", name: "thread-lead", role: "lead", rt: "Claude", repo: "xtrm", status: "att", dot: "att",
            specialists: [
              { id: "0320ec83", sp: "pr-reviewer", st: "error", verb: "failed", work: "XTRM-901", metrics: "12m20s 14 turns 310k" },
              { id: "af2b075c", sp: "executor", st: "quiet", verb: "idle", work: "XTRM-1098", metrics: "idle 1m12s" },
            ],
          },
        ],
      },
    ],
  },
]

// T3: a dispatcher with many activations, in the plugin's order (blocked first, then live work).
// Only live and blocked activations are rows (operator ruling, 2026-11-29): `settled` never reaches
// a row, and `stopped` leaves the runtime's registry, so neither appears here.
const MANY = [
  { id: "1f4d0c33", sp: "reviewer", st: "attention", verb: "blocked", work: "XTRM-1201", metrics: "asked 2m41s" },
  { id: "9a61d0c4", sp: "executor", st: "working", verb: "running", work: "CORE-2834", metrics: "3m02s 6 turns 88k" },
  { id: "5b7ce104", sp: "executor", st: "working", verb: "starting", work: "CORE-2839", metrics: "0s 0 turns 0" },
  { id: "77ae2105", sp: "debugger", st: "working", verb: "running", work: "XTRM-1199", metrics: "11m40s 22 turns 610k" },
  { id: "4b0c9d21", sp: "executor", st: "quiet", verb: "idle", work: "CORE-2836", metrics: "idle 42s" },
  { id: "cc9ad0a6", sp: "pr-reviewer", st: "attention", verb: "blocked", work: "XTRM-1190", metrics: "asked 6m10s" },
  { id: "389f7f32", sp: "explorer", st: "working", verb: "running", work: "XTRM-1188", metrics: "6m10s 8 turns 140k" },
  { id: "5c2b8e71", sp: "planner", st: "quiet", verb: "idle", work: "XTRM-1184", metrics: "idle 58s" },
  { id: "6d1a9406", sp: "quant-ops", st: "error", verb: "failed", work: "XTRM-1177", metrics: "3m55s 7 turns 71k" },
]

const pane = ({ id, name, role, rt, repo, status, dot, specialists, open = false, hov = false }) => {
  const n = specialists?.length ?? 0
  return `<div class="row p ${hov ? "hov" : ""}" data-pane="${id}">
    <div class="ind" style="--indent:16px">
      <div style="display:flex;align-items:center;gap:4px;min-width:0">
        <span class="nm">${name}</span>${n ? chev(open) : ""}
      </div>
      <div class="l2"><span class="${role === "lead" ? "lead" : "role"}">${role}</span><span>·</span><span>${rt}</span><span>${i("folder", 12)}</span><span>${repo}</span>${n ? `<span class="chip" title="${n} specialists">${n}</span>` : ""}</div>
    </div>
    <div class="rc"><span class="dotslot"><i class="dot ${dot}"></i></span></div>
  </div>`
}

// One child row, in the pane row's anatomy (operator 2026-12-12): name and activation id on the first
// line; the model and the worktree's last segment on the second; the same dot slot and offset. No role
// word, and the id is set at the role's own size and weight.
const DOT_WORD = { working: "Working", attention: "Needs you", quiet: "Quiet", waiting: "Waiting", error: "Failed", idle: "Idle", unknown: "Unknown" }
const dotSlot = (st) => st === "waiting" || st === "idle"
  ? `<span class="dotslot" aria-hidden></span>`
  : `<span class="dotslot" aria-hidden><i class="dot ${st}"></i></span>`

const specialRow = ({ id, sp, st, verb, work, metrics, model = "claude-sonnet-5-5", repo = "xtrm-xt-pi-7vsx", last, sel }) => {
  const label = `${sp}${work ? `, ${work}` : ""}, ${DOT_WORD[st] ?? st}, specialists ${verb}${metrics ? ` ${metrics}` : ""}, act:${id}`
  return `<div class="sprow ${last ? "last" : ""} ${sel ? "sel" : ""}" role="treeitem" aria-level="4" aria-label="${label}" title="${sp} · ${work} · ${verb} ${metrics} · act:${id} · click to read the transcript">
  <span class="body">
    <span class="l1"><span class="nm2">${sp}</span><span class="actid">act:${id.slice(0, 8)}</span></span>
    <span class="l2"><span>${model}</span><span class="repo">${i("folder", 12)}${repo}</span></span>
  </span>
  ${dotSlot(st)}
</div>`
}

// --sp-line is the dispatcher's own text column: children hang one indent step right of it.
const spBlock = (list, { sel } = {}) =>
  `<div class="spblock" style="--sp-line:24px">${list
    .map((s, k) => specialRow({ ...s, last: k === list.length - 1, sel: sel === s.id })).join("")}</div>`

const tree = ({ expanded = [], sel, many = false }) => {
  const rows = []
  TREES.forEach((session) => {
    rows.push(`<div class="row g hov"><div class="ind" style="--indent:0">${i("folder", 14)}<span class="nm">${session.session}</span><span class="cnt" style="margin-left:auto">${session.windows.length}</span></div></div>`)
    session.windows.forEach((w) => {
      rows.push(`<div class="row g"><div class="ind" style="--indent:8px"><span class="nm">${w.name}</span>${chev(true) }</div></div>`)
      w.panes.forEach((p) => {
        const open = expanded.includes(p.id)
        const list = many && p.id === "%31" ? MANY : p.specialists
        rows.push(pane({ ...p, open, specialists: list }))
        if (open) rows.push(spBlock(list, { sel }))
      })
    })
  })
  return rows.join("")
}

const sidebar = ({ expanded = [], sel, many = false }) => `<div class="side">
  <div class="hdr"><span class="ib">${i("menu")}</span><div class="seg"><span class="on">Work</span><span>Agent</span></div><span class="sp"></span><span class="ib">${i("network")}</span><span class="ib">${i("sidebar")}</span></div>
  <div class="sh"><span class="txs muted">Sessions</span><span class="plus">${i("plus", 14)}</span></div>
  <div class="tree">${tree({ expanded, sel, many })}</div>
</div>`

const mainThread = (title) => `<div class="main">
  <div class="top"><span class="ib">${i("sidebar")}</span><span class="t ink">${title}</span><div class="r">${i("network", 16)}</div></div>
  <div class="thread"><div class="lane">
    <div class="ev"><div class="p">Review PR #538 when the branch cools down; report file:line for every finding.</div></div>
    <div class="ev"><div class="p muted">Two dispatches landed. One reviewer is blocked on a question, the executor is on CORE-2834.</div></div>
  </div></div>
</div>`

// T4: the selected activation, its canonical header, and the actions its state allows.
const activationThread = () => `<div class="main">
  <div class="top"><span class="ib">${i("sidebar")}</span><span class="t ink">pr-reviewer:cc9ad0a6</span><div class="r">${i("network", 16)}</div></div>
  <div class="thread"><div class="lane">
    <div class="head">
      <div class="l1"><span class="mark ok" style="width:12px;text-align:center;color:var(--x-accent)">!</span><span class="nm">pr-reviewer:cc9ad0a6</span><span class="verb">blocked</span><span class="work">XTRM-1190</span><span class="faint">asked 2m41s</span></div>
      <div class="meta">
        <div><span class="k">dispatcher</span><span class="v">corefix · %31 · 01a226f6-8022</span></div>
        <div><span class="k">activation</span><span class="v">act:cc9ad0a6-925</span></div>
        <div><span class="k">session</span><span class="v">01a22704-31c1-7060-8b3e-33fe80d8405a</span></div>
        <div><span class="k">worktree</span><span class="v">core/.xtrm/worktrees/core-sp-pr-reviewer-core-2829</span></div>
        <div><span class="k">transcript</span><span class="v">~/.pi/agent/sessions/--home-dawid-dev-core-…--/2026-11-29T11-15-16-033Z_01a22704-….jsonl</span></div>
      </div>
    </div>
    <div class="acts">
      <div class="ask">Which base should the review target: origin/main or the merged stack?</div>
      <div class="row"><span class="box">origin/main — review the merged stack too</span><span class="btn primary">Send</span></div>
      <div class="row end"><span class="faint">reply · stop — the host's own verbs, over its unix socket</span><span class="btn muted">Stop</span></div>
    </div>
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
            <div class="l2"><span class="role">work</span><span>·</span><span>Pi</span><span>${i("folder", 12)}</span><span>core</span><span class="chip">3</span></div>
          </div>
          <div class="rc"><span class="dot run"></span></div>
        </div>
        ${spBlock([
          { id: "9a61d0c4", sp: "executor", st: "working", verb: "running", work: "CORE-2834", metrics: "" },
          { id: "b6f7e7e6", sp: "explorer", st: "attention", verb: "blocked", work: "CORE-2831", metrics: "" },
          { id: "cc9ad0a6", sp: "pr-reviewer", st: "attention", verb: "blocked", work: "XTRM-1190", metrics: "asked 2m41s" },
        ])}
      </div>
      <div class="guide" style="left:8px"></div>
      <div class="guide" style="left:16px"></div>
      <div class="guide" style="left:24px"></div>
      <div class="guide" style="left:32px"></div>
      <div class="cap">8 · 16 · 24 · 32 px · dot slot at the right edge</div>
    </div>
    <div class="rules">
      <h3>Geometry, measured from the row box</h3>
      <table>
        <tr><th></th><th>part</th><th>value</th><th>x</th><th>what sits there</th></tr>
        <tr><td>1</td><td>row box padding</td><td><code>px-2</code></td><td>8</td><td>row edge</td></tr>
        <tr><td>2</td><td>window text (level 2)</td><td><code>8 + 8</code></td><td>16</td><td>the window name — nothing of the nest sits here</td></tr>
        <tr><td>3</td><td>pane text (level 3)</td><td><code>16 + 8</code></td><td>24</td><td>the dispatcher name · <b>the connector's 1px vertical</b></td></tr>
        <tr><td>4</td><td>child text (level 4)</td><td><code>24 + 8</code> = (4−1)×8 + 8</td><td>32</td><td>specialist name, one <code>INDENT_REM</code> right of the line</td></tr>
        <tr><td>4b</td><td>arm gap</td><td><code>4</code> = <code>--sp-gap</code></td><td>28 → 32</td><td>the arm's right edge stops here; the name starts 4 px later</td></tr>
        <tr><td>5</td><td>dot slot</td><td><code>14</code> = size-3.5</td><td>right − 8 − 14</td><td>6px dot centred, the agent rows' slot</td></tr>
      </table>
      <p><code>--row-indent: (level - 1) × 8px</code> (<code>INDENT_REM = 0.5</code>). Row box padding <code>8px</code> (<code>px-2</code>). A child is a real <b>level-4</b> row: <code>(4−1)×8 + 8 = 32</code>, exactly one indent step below its dispatcher pane. A pane at level 2 (single-pane window, <code>flatten()</code>) puts its text at 16; its children then follow: connector on 16, content on 24.</p>
      <p>Connector: <code>1px</code> <code>--x-border</code> down from the dispatcher row on the dispatcher's text column (24), with a <b>rounded elbow per child</b> — a <code>4px</code> arm with a <code>4px</code> bottom-left radius, ending at <code>28</code> on the row's centre (<code>y = 12</code> of a <code>24px</code> row), i.e. <b>4 px clear of the name</b> at <code>32</code>. The hairline never touches the text. Between two children a hairline carries on from one elbow to the next; the last child ends on its own elbow, so no line continues below it.</p>
      <p>Child row: <code>24px</code> high, <code>gap 6px</code>, text <code>12/16</code>: name at <code>32</code> (truncating), the work ref immediately after it, then the <code>14px</code> dot slot at the right edge. No marker glyph, no verb text, no metrics on the row — that is the operator's R2, and the runtime's wording lives in the tooltip, the accessible label and the activation header.</p>
      <p>Dot: <code>StatusDot</code> at <code>size-1.5</code> (6px) inside the sidebar's <code>size-3.5</code> (14px) slot, classes from <code>SIDEBAR_DOT</code>: working <code>bg-accent viewer-pulse</code> (1.6s), attention <code>bg-accent viewer-fade</code> (1.8s), quiet <code>bg-ink-muted</code>, error <code>bg-danger</code>, unknown a hollow <code>ink-muted</code> ring. <code>waiting</code> and <code>idle</code> draw nothing (<code>SIDEBAR_DOT_SHOWN</code>, operator 2026-11-26, XTRM-1058) and keep the empty slot, so a state change moves nothing.</p>
      <p>Disclosure: the chevron sits immediately after the pane name (<code>14px</code>, <code>ink-faint</code> — the group rows' position and rule: chevron click toggles only) and every nest starts folded. The count is a <code>12px</code> circle at the end of the row's second line, after the folder metadata; the folder icon is 12 too, so neither pushes the dot off its column.</p>
    </div>
  </div>
</div>`

const FRAMES = [
  {
    id: "T1", t: "By default: folded, the count on the dispatcher's row", why: "Every nest starts folded. The dispatcher's second line carries a small circle with the number of activations it holds — 3 for corefix, 1 for dulu — no larger than the folder icon beside it, so nothing is added to the right cluster and every dot keeps the column it shares with the other agent rows. The chevron points right; the row itself still selects the pane.",
    d: () => `<div class="frame desktop">${sidebar({ expanded: [] })}${mainThread("corefix")}</div>`,
  },
  {
    id: "T2", t: "Opened by hand: the children under their dispatcher", why: "The operator clicked corefix's chevron: one running, one blocked, one failed — a settled activation keeps no row. Each child is an agent row (operator, 2026-12-12): the role label, the specialist and its activation id on the first line, the model and the worktree's last segment on the second, and the viewer's own status dot in the right cluster at the pane's own offset — one indent step below the pane's text column, each under its own rounded elbow on that column. The count stays on the row above while the nest is open.",
    d: () => `<div class="frame desktop">${sidebar({ expanded: ["%31"] })}${mainThread("corefix")}</div>`,
  },
  {
    id: "T3", t: "Nine activations under one dispatcher", why: "Blocked first, then live, then the rest — the plugin's own order. The dot carries every state that reaches a row: attention (blocked), working (running, starting), quiet (one silent 42s), error (failed). Two `executor` rows stay apart by work ref; the activation id and the runtime wording are in the tooltip and the label. A stopped activation has left the runtime's registry, so no row shows `stopped` and there is no group for dispatcher-less activations: a native dispatch always has one.",
    d: () => `<div class="frame desktop tall">${sidebar({ expanded: ["%31"], many: true })}${mainThread("corefix")}</div>`,
  },
  {
    id: "T4", t: "Selecting a child: the activation, and what its state allows", why: "A child row selects; the main pane replays the activation's own Pi session transcript. Here the runtime's own wording lives: marker, identity, verb, work and metrics in the header, plus the dispatcher, activation id, session id and worktree read from the transcripts. Because it is blocked, the ask and a reply box sit above the transcript, with Stop beside them — a running activation shows Stop, a failed one Retry, a settled one Resume with a prompt. Every action goes to the host's unix socket and the view re-reads the activation afterwards.",
    d: () => `<div class="frame desktop">${sidebar({ expanded: ["%31"], sel: "cc9ad0a6" })}${activationThread()}</div>`,
  },
  {
    id: "T5", t: "The indent geometry", why: "Guides at 8/16/24/32 px from the row box: row padding, the window's text column (the nest stays out of it), the dispatcher's text column where the connector runs, and the child's text one indent step right of it. There is no marker slot: the child's role label starts at 32, and the dot sits in the agent rows' own 14px slot at the right edge.",
    d: () => `<div class="frame desktop wide">${geo()}</div>`,
  },
]

const mtop = (t) => `<div class="top" style="padding:0 12px"><span class="ib">${i("menu")}</span><span class="t ink tsm">${t}</span><div class="r"><span class="ib">${i("x")}</span></div></div>`
const MFRAMES = [
  {
    id: "M1", t: "Phone: folded by default, the same nest one tap away", why: "390 wide: the sidebar is the screen. The count circle and the chevron are unchanged; tapping the chevron opens the same nest, the elbow, the 48px child rows and the dot unchanged — the name truncates and the activation id keeps its place beside it.",
    d: () => `<div class="frame mobile">${mtop("Sessions")}<div class="side" style="flex:1">${sidebar({ expanded: [] }).replace(/^<div class="side">|<\/div>$/g, "")}</div></div>`,
  },
  {
    id: "M2", t: "Phone: a selected activation, with its actions", why: "Tap a child: the transcript replaces the tree, the header keeps the canonical strings, and the action bar of that state sits under it — the ask, the reply box, Send and Stop. Back returns to the tree with the child selected.",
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
