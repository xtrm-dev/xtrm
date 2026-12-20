// Specialist lifecycle rows in the thread — browser gate (XTRM-1208, docs/design/specialist-events.md).
//
// Boots the app in-process on its own port with a mocked API, so the rows are deterministic: one
// dispatcher pane with a dispatch, an ask, a fold of two events, a stop, a failure that woke a
// turn, and a live activation. At 1440 and 390, in both themes, it proves:
//
// - prose asks/escalations use exactly the Intercom bubble, with inset sender/time and the
//   centered lateral action rail; rich references render through Markdown;
// - dispatch, finish, stop and failure are centered, avatar-free operational events;
// - lifecycle-only groups expand in place, while prose, source timestamps, and wake order survive;
// - verified GitHub/Substrate activity follows the same centered row and density filter;
// - inspector PR lists: standalone rows bare vs tree elbows, earlier PRs default-collapsed
//   behind the aria-expanded toggle in both contexts (XTRM-1362);
// - activation navigation, rich reference previews, palette and mobile overflow remain covered.
//
// Budget: the script refuses to run above the gate limits (load1 15, CPU PSI 10, MemAvailable 4 GB,
// abort below 3 GB) and boots nothing in that case.
//
//   node scripts/specialists-events-check.mjs [screenshot-dir]
//   node scripts/specialists-events-check.mjs --measure <pi-transcript.jsonl> <claude-transcript.jsonl>
//
// `--measure` is the live-transcript half of the validation: it derives rows from two real
// dispatcher transcripts (one per provider), prints what it found, and times the cold derivation
// against a warm poll, so "no new request on the poll path" is a number and not a claim.
import { mkdirSync, readFileSync } from "node:fs"
import { createServer } from "vite"
import { chromium } from "playwright"

// A second run must set its own port: `strictPort` below makes the loser fail to boot, and its tail
// reads like a check failure when it is only a collision on this box.
const PORT = Number(process.env.THREADS_EVENTS_GATE_PORT ?? 5194)
const SESSION = "xx"
const NOW = Date.now()

/** Gate budget, in the units of the files it reads. Abort before booting anything. */
function budget() {
  const load = Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0])
  const psi = Number(/some avg10=([\d.]+)/.exec(readFileSync("/proc/pressure/cpu", "utf8"))?.[1] ?? Number.NaN)
  const mem = Number(/MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 1024 / 1024
  return { load, psi, mem }
}

const limits = budget()
const within = limits.load <= 15 && limits.psi <= 10 && limits.mem >= 4
/**
 * `THREADS_EVENTS_GATE_IGNORE_BUDGET=1` runs the correctness checks on a busy host and says so in the
 * log. The budget exists so a performance figure is never read from a loaded machine; when only the
 * layout is under test, the figures are not being read at all.
 */
const forced = process.env.THREADS_EVENTS_GATE_IGNORE_BUDGET === "1"
console.log(
  `budget: load1 ${limits.load.toFixed(2)} (<=15)  cpu psi ${limits.psi.toFixed(1)} (<=10)  mem ${limits.mem.toFixed(1)} GB (>=4, hard floor 3)`,
)
if (!within && !forced) {
  console.error("gate aborted: host outside the gate budget (THREADS_EVENTS_GATE_IGNORE_BUDGET=1 runs the layout checks anyway)")
  process.exit(2)
}
if (!within) console.warn("budget ignored by THREADS_EVENTS_GATE_IGNORE_BUDGET=1: no performance figure from this run is comparable")

/** The rows of two real transcripts, and what one poll costs once the state is warm. */
async function measure(files) {
  const { refreshSpecialists, resetSpecialists, scanTranscriptRows, specialistEventsFor } = await import(
    "../server/specialists.ts"
  )
  let bad = 0
  for (const [index, [provider, file]] of files.entries()) {
    const entries = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
    const cold = performance.now()
    const rows = scanTranscriptRows(entries, provider)
    const coldMs = performance.now() - cold
    const verbs = {}
    for (const row of rows) verbs[row.verb] = (verbs[row.verb] ?? 0) + 1
    console.log(`${provider}: ${file}`)
    console.log(`  ${entries.length} entries → ${rows.length} rows in ${coldMs.toFixed(1)} ms cold  ${JSON.stringify(verbs)}`)
    for (const row of rows.slice(0, 4)) {
      console.log(`    ${new Date(row.at).toISOString().slice(11, 19)} ${row.verb.padEnd(10)} ${row.specialist} ${row.work}${row.body ? ` — ${row.body.replace(/\s+/g, " ").slice(0, 48)}` : ""}`)
    }
    if (rows.length === 0) {
      console.error(`  FAIL ${provider}: no rows derived from this transcript`)
      bad += 1
      continue
    }
    // The poll path: pane state is built by discovery, and a poll is a map walk over it.
    const paneId = `%${index + 1}`
    const agent = {
      id: paneId,
      paneId,
      panePid: process.pid,
      piPid: process.pid,
      tmuxSession: "measure",
      windowIndex: 0,
      windowId: "@0",
      windowName: "w0",
      paneIndex: index,
      name: `dispatcher-${provider}`,
      title: "",
      cwd: process.cwd(),
      sessionFile: file,
      sessionId: `measure-${provider}`,
      sessionName: `dispatcher-${provider}`,
      provider,
      model: null,
      thinkingLevel: null,
      role: null,
      modifiedAt: Date.now(),
      lastWriteAt: Date.now(),
      eventCount: entries.length,
      status: "idle",
      statusNote: null,
      statusDetail: null,
    }
    resetSpecialists()
    const first = performance.now()
    refreshSpecialists([agent], { hostStart: () => 1 })
    const firstMs = performance.now() - first
    const polls = 200
    const warm = performance.now()
    let served = []
    for (let step = 0; step < polls; step += 1) served = specialistEventsFor([agent])
    const warmMs = (performance.now() - warm) / polls
    const named = served.filter((row) => row.dispatcher === `dispatcher-${provider}`).length
    console.log(
      `  pane state: one discovery pass ${firstMs.toFixed(1)} ms, then ${warmMs.toFixed(3)} ms per poll for ${served.length} rows`,
    )
    console.log(`  ${named}/${served.length} rows carry the pane's name (${`dispatcher-${provider}`}) and ${served.filter((row) => row.live).length} is live`)
    if (named !== served.length) {
      console.error(`  FAIL ${provider}: a row did not carry its dispatcher's name`)
      bad += 1
    }
  }
  resetSpecialists?.()
  console.log(bad ? `\nmeasure: ${bad} check(s) failed` : "\nmeasure: both providers derive rows from a live transcript")
  process.exit(bad ? 1 : 0)
}

if (process.argv[2] === "--measure") {
  const [, , , piFile, claudeFile] = process.argv
  if (!piFile || !claudeFile) {
    console.error("usage: node scripts/specialists-events-check.mjs --measure <pi.jsonl> <claude.jsonl>")
    process.exit(2)
  }
  await measure([
    ["pi", piFile],
    ["claude", claudeFile],
  ])
}

const row = (id, over) => ({
  id,
  activationId: "act:aaa",
  specialist: "pr-reviewer",
  work: "XTRM-1190",
  paneId: "%41",
  dispatcher: "corefix",
  waking: false,
  ...over,
})

const specialists = [
  row("act:a:dispatched:0", { activationId: "act:a", verb: "dispatched", at: NOW - 400_000 }),
  // The ask woke the dispatcher; it is its own row and it carries the question.
  row("act:b:asked:1", {
    activationId: "act:b",
    verb: "asked",
    at: NOW - 300_000,
    waking: true,
    // Long enough to fold at 1440 and at 390: the ask is the row's reason to exist (§7.2 Q2).
    body: "The sandbox image is missing. May I use the host image instead? It is 2 GB larger, and the registry cannot reach this network from inside the container. Two options: audit the tree as it stands and record the gap, or wait until the runner is back and re-run the full suite against the pinned image. The first keeps the review moving but leaves the dependency unproven; the second is slower but records what the diff actually needs. Which one do you want on the record? Review: **owner/repo#43**.",
  }),
  row("act:b:replied", { activationId: "act:b", verb: "replied", at: NOW - 250_000, body: "Use the host image and verify the SHA." }),
  // Two consecutive rows of one activation: one folded line.
  row("act:c:dispatched:2", { activationId: "act:c", verb: "dispatched", at: NOW - 200_000 }),
  row("act:c:finished:3", { activationId: "act:c", verb: "finished", at: NOW - 198_000, waking: true }),
  row("act:d:stopped:4", { activationId: "act:d", verb: "stopped", at: NOW - 150_000 }),
  // The failure woke the turn that starts 200 ms earlier in the transcript: it must render above it.
  row("act:e:failed:5", {
    activationId: "act:e",
    verb: "failed",
    at: NOW - 60_000,
    waking: true,
    body: "Timeout after 900 s\nat run (worker.ts:41)",
  }),
  // The newest row of a running activation is the live line.
  row("act:f:dispatched:6", { activationId: "act:f", specialist: "executor", work: "CORE-2834", verb: "dispatched", at: NOW - 20_000, live: true }),
]

const agent = {
  id: "%41",
  paneId: "%41",
  panePid: 41,
  piPid: 41,
  provider: "pi",
  tmuxSession: SESSION,
  windowIndex: 0,
  windowId: "@1",
  windowName: "w0",
  paneIndex: 41,
  name: "corefix",
  title: "",
  cwd: "/home/u/corefix",
  repo: "xtrm",
  githubRepo: "owner/repo",
  issue: "DEMO-7",
  sessionFile: "/tmp/corefix.jsonl",
  sessionId: "s41",
  sessionName: "corefix",
  model: "claude-opus-5-5",
  thinkingLevel: null,
  role: "worker",
  modifiedAt: NOW,
  lastWriteAt: NOW,
  eventCount: 6,
  status: "idle",
  statusNote: null,
  statusDetail: null,
  specialists: [],
  systemEvents: [
    { id: "github:owner/repo#43:opened", source: "github", kind: "pr.opened", at: NOW - 490_000, actor: "author", ref: "owner/repo#43", title: "Align message layout" },
    { id: "github:owner/repo#43:review:1", source: "github", kind: "review.pass", at: NOW - 350_000, actor: "reviewer", ref: "owner/repo#43", commit: "a".repeat(40) },
    { id: "github:owner/repo#43:merged", source: "github", kind: "pr.merged", at: NOW - 340_000, actor: "merger", ref: "owner/repo#43" },
    // Standalone pull history for the inspector PullList gate: #47 latest active, #43 latest
    // merged (featured), #46/#45 earlier history collapsed under the toggle.
    { id: "github:owner/repo#47:reopened", source: "github", kind: "pr.reopened", at: NOW - 120_000, actor: "author", ref: "owner/repo#47", title: "Standalone active PR" },
    { id: "github:owner/repo#46:closed", source: "github", kind: "pr.closed", at: NOW - 360_000, actor: "closer", ref: "owner/repo#46", title: "Standalone earlier closed" },
    { id: "github:owner/repo#45:closed", source: "github", kind: "pr.closed", at: NOW - 480_000, actor: "closer", ref: "owner/repo#45", title: "Standalone oldest closed" },
    { id: "substrate:checkpoint", source: "substrate", kind: "journal.checkpoint", at: NOW - 330_000, actor: "corefix", ref: "XTRM-1190", secondary: true },
  ],
}

const peer = {
  ...agent,
  id: "%42",
  paneId: "%42",
  panePid: 42,
  piPid: 42,
  paneIndex: 42,
  name: "pr-reviewer",
  cwd: "/home/u/review",
  repo: "review",
  githubRepo: "peer/repo",
  sessionFile: "/tmp/review.jsonl",
  sessionId: "s42",
  sessionName: "review",
  model: "claude-sonnet-5-5",
  role: "reviewer",
  eventCount: 0,
  specialists: [],
  systemEvents: [],
}

const agents = [agent, peer]
const events = [
  {
    id: "%41:0",
    agentId: "%41",
    agentName: "corefix",
    seq: 0,
    at: NOW - 500_000,
    kind: "user",
    role: "user",
    summary: "dispatch the review",
    text: "dispatch the review",
    onBranch: true,
  },
  {
    id: "%41:1",
    agentId: "%41",
    agentName: "corefix",
    seq: 1,
    at: NOW - 450_000,
    kind: "assistant",
    role: "assistant",
    summary: "dispatched the review: PR #41 #42 #43 #44 #45.\n\n@issue:DEMO-7.",
    text: "dispatched the review: PR #41 #42 #43 #44 #45.\n\n@issue:DEMO-7.",
    parts: [{ type: "text", text: "dispatched the review: PR #41 #42 #43 #44 #45.\n\n@issue:DEMO-7." }],
    onBranch: true,
  },
  {
    id: "%41:2",
    agentId: "%41",
    agentName: "corefix",
    seq: 2,
    // The prompt that opened the turn the failure woke, 400 ms before the failure row.
    at: NOW - 60_400,
    kind: "user",
    role: "user",
    summary: "re-run the review",
    text: "re-run the review",
    onBranch: true,
  },
  {
    id: "%41:3",
    agentId: "%41",
    agentName: "corefix",
    seq: 3,
    // Written 200 ms before the failure row: the row is lifted above this turn.
    at: NOW - 60_200,
    kind: "assistant",
    role: "assistant",
    summary: "that one timed out; I will re-run on the host image",
    text: "that one timed out; I will re-run on the host image",
    parts: [{ type: "text", text: "that one timed out; I will re-run on the host image" }],
    onBranch: true,
  },
  {
    id: "%41:4",
    agentId: "%41",
    agentName: "corefix",
    seq: 4,
    at: NOW - 10_000,
    kind: "intercom",
    summary: "Review result",
    text: "Review result",
    onBranch: true,
    intercom: {
      direction: "received",
      from: "pr-reviewer",
      fromId: "%42",
      to: "corefix",
      delivery: "received",
      body: "Review result: #43 `pass`\n\n```json\n{\"status\":\"pass\"}\n```",
    },
  },
]

const activation = {
  id: "act:aaa",
  specialist: "pr-reviewer",
  work: "XTRM-1190",
  phase: "failed",
  dispatchedAt: NOW - 299_000,
  lastActivityAt: NOW - 6_000,
  askedAt: NOW - 120_000,
  askKind: "question",
  askBody: "The sandbox image is missing. May I use the host image instead? It is 2 GB larger.",
  askMessageId: null,
  sessionFile: null,
  sessionId: null,
  worktree: null,
  model: null,
  thinkingLevel: null,
  turns: 4,
  tokens: null,
  resultStatus: "failed",
  note: null,
}

const shots = process.argv[2] || null
if (shots) mkdirSync(shots, { recursive: true })

const results = []
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail })
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`)
}

// The derivation contract, read from the source: rows come from the transcript the view already
// parses, through the incremental scan, and nothing on that path spawns a process.
const derivationSource = readFileSync("server/specialists.ts", "utf8")
check("derivation adds no subprocess", !/node:child_process/.test(derivationSource))
check(
  "derivation reuses the incremental scan",
  /appendedLines\(/.test(derivationSource) && /function addRow\(/.test(derivationSource),
)
const cacheSource = readFileSync("server/thread-cache.ts", "utf8")
check(
  "the payload carries rows from the pane state, not a new read",
  /specialistEventsFor\(inScope/.test(cacheSource),
)

const server = await createServer({ root: process.cwd(), logLevel: "error", server: { host: "127.0.0.1", port: PORT, strictPort: true } })
await server.listen()
const base = `http://127.0.0.1:${PORT}`
const browser = await chromium.launch({ headless: true })

async function open(width, height, theme) {
  const context = await browser.newContext({ viewport: { width, height } })
  await context.addInitScript((value) => {
    localStorage.setItem("threads-theme", value)
    localStorage.removeItem("threads-sidebar")
    localStorage.removeItem("xtrm.console.layout.v1")
  }, theme)
  const page = await context.newPage()
  const errors = []
  let releasePulls
  const pullsReady = new Promise((resolve) => { releasePulls = resolve })
  page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 200)))
  page.on("pageerror", (error) => errors.push(String(error)))
  // A failed resource arrives as a console line without its URL; report the URL instead, so a 404 is
  // diagnosable rather than a bare "Failed to load resource".
  page.on("response", (response) => response.status() >= 400 && errors.push(`${response.status()} ${response.url()}`))
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url())
    const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
    if (url.pathname === "/api/sessions") return json({ sessions: [{ name: SESSION, agents, capturedAt: NOW }], capturedAt: NOW })
    if (url.pathname === "/api/activation") {
      return json({
        paneId: "%41",
        activation,
        dispatcher: { name: "corefix", provider: "pi", sessionId: "s41", sessionFile: "/tmp/corefix.jsonl" },
        events: [],
        capturedAt: NOW,
      })
    }
    if (url.pathname === "/api/topology") return json({ windows: [], capturedAt: NOW })
    // Protocol 0: the gate reads the polled API, not the host stream, so the mock stays a single request.
    if (url.pathname === "/api/host") return json({ id: "gate-host", protocol: 0, status: "ready", sockets: [] })
    if (url.pathname === "/api/references/inspector/links") {
      const ref = url.searchParams.get("ref")
      // Tree-context pull history for DEMO-7: #51 latest active, #52 latest merged (featured), #53 earlier.
      const links = ref === "DEMO-7" ? [
        { repository: "owner/repo", number: 51, relation: "created_from", title: "Tree active PR", state: "open", stateSource: "observed", createdAt: NOW - 200_000, mergedAt: null },
        { repository: "owner/repo", number: 52, relation: "created_from", title: "Tree merged PR", state: "merged", stateSource: "observed", createdAt: NOW - 400_000, mergedAt: NOW - 300_000 },
        { repository: "owner/repo", number: 53, relation: "created_from", title: "Tree earlier closed", state: "closed", stateSource: "observed", createdAt: NOW - 600_000, mergedAt: null },
      ] : []
      return json({ ref, links })
    }
    if (url.pathname === "/api/references/inspector/pr") {
      const ref = url.searchParams.get("ref")
      const number = Number(ref.split("#").at(-1))
      const [repo] = ref.split("#")
      return json({ number, title: "Align message layout", author: "author", headBranch: "xt/events", baseBranch: "main",
        state: "merged", draft: false, checks: "passing", review: "approved", reviewCount: 1, additions: 1, deletions: 1,
        changedFiles: 1, comments: 0, updatedAt: new Date(NOW).toISOString(), createdAt: new Date(NOW - 490_000).toISOString(),
        url: `https://github.com/${repo}/pull/${number}`, body: "System event mapping\n\n**Bold detail** and @issue:DEMO-7.\n\n- first item", mergeable: null, mergeableState: null, commits: 1,
        reviews: [], conversationComments: [], reviewComments: [], files: [], unavailableSections: [] })
    }
    if (url.pathname === "/api/references/inspector/issue") {
      const ref = url.searchParams.get("ref")
      return json({ id: "iss_demo7", ref, locator: "DEMO-7", title: "Verify transcript previews", kind: "task", lifecycle: "open", revision: 3, priority: 1, scrutiny: "HIGH",
        createdAt: NOW - 4 * 86_400_000, updatedAt: NOW - 3_600_000, lastActivityAt: NOW - 3_600_000, eventCount: 1, pointerCount: 0, primaryPr: null,
        attestation: "current", contractComplete: true, dispatchable: false, parentRef: "DEMO-1", parentLocator: "DEMO-1", childCount: 0, childrenDone: 0,
        blockedBy: ["DEMO-6"], readiness: "blocked", projectId: "prj_demo", readinessState: "blocked", dispatchable: false, reasons: ["blocked"],
        contract: { problem: "**Rich issue** body with @issue:DEMO-1.", success: "Rich issue result.", scope: [], nonGoals: [], constraints: [], validation: [], output: [], references: [], raw: { problem: "**Rich issue** body with @issue:DEMO-1.", success: "Rich issue result.", scrutiny: "HIGH" } },
        claim: null, closure: { closed: false, closedAt: null, reason: null, closureId: null, outcome: null, actor: null, session: null, revision: null, contractHash: null },
        parent: { id: "iss_demo1", ref: "DEMO-1", locator: "DEMO-1", title: "Blocked parent", lifecycle: "open", kind: "task" },
        children: [], blockers: [{ id: "iss_demo6", ref: "DEMO-6", locator: "DEMO-6", title: "Blocker", lifecycle: "open", kind: "task" }], release: null,
        journal: [], journalError: null, journalPaging: null, journalTotal: 0,
        provenance: { attestation: null, claims: [], bindings: [], receipts: [], checkpoints: [], commits: [], prs: [], externalBindings: [] },
        pullRequests: [], linkEvents: [], linkGate: { mode: "manual", manual: { verdict: "pass", codes: [] } } })
    }
    if (url.pathname === "/api/references/pr") {
      await pullsReady
      const ref = url.searchParams.get("ref")
      const [repo] = ref.split("#")
      const number = Number(ref.split("#").at(-1))
      const state = { 41: "open", 42: "open", 43: "merged", 44: "closed" }[number]
      return json({ pull: state ? { state, draft: number === 42, title: `PR ${number}`, url: `https://github.com/${repo}/pull/${number}` } : null })
    }
    if (url.pathname === "/api/references/substrate") return json({ issue: { ref: "DEMO-7", locator: "DEMO-7", title: "Verify transcript previews", lifecycle: "open", readiness: "blocked", claim: "none", dispatchable: false, blockedBy: ["DEMO-6"], parentRef: "DEMO-1", kind: "task", priority: 1, scrutiny: "HIGH", revision: 3 } })
    if (url.pathname !== "/api/thread") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    const meta = { session: SESSION, version: "v1", agents, capturedAt: NOW }
    if (url.searchParams.get("meta") === "1") return json(meta)
    return json({ ...meta, events, specialists, cursor: events.length, revision: "r1", hasEarlier: false, earlier: null, earlierTurns: 0 })
  })
  await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
  await page.waitForSelector('[data-testid="top-bar"]', { timeout: 30_000 })
  await page.waitForSelector("[data-specialist-row]", { timeout: 30_000 })
  // On a narrow screen the sidebar is a drawer with a backdrop over the thread: close it first.
  const backdrop = page.locator('[data-testid="sidebar-backdrop"]')
  if (await backdrop.count()) {
    await backdrop.click({ position: { x: width - 10, y: 10 } })
    await page.waitForTimeout(250)
  }
  await page.waitForTimeout(300)
  return { context, page, errors, releasePulls }
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
]) {
  for (const theme of ["dark", "light"]) {
    const tag = `${width}-${theme}`
    const { context, page, errors, releasePulls } = await open(width, height, theme)
    const rows = page.locator("[data-specialist-row]")
    const count = await rows.count()
    // Six single rows plus the folded one (its two rows are not rendered until it opens).
    check(`${tag}: six standalone rows and one folded row`, count === 6, `rows ${count}`)
    check(`${tag}: one folded row`, (await page.locator("[data-specialist-group]").count()) === 1)

    const measurePulls = () => page.locator(".viewer-turn [data-pr-number]").evaluateAll((nodes) => nodes.map((node) => {
      const r = node.getBoundingClientRect(), p = node.parentElement.getBoundingClientRect(), svg = node.querySelector("svg")
      return { number: node.getAttribute("data-pr-number"), state: node.getAttribute("data-pr-state"), tag: node.tagName,
        geometry: [r.x - p.x, r.y - p.y, r.width, r.height], icon: svg?.getAttribute("class") ?? "" }
    }))
    const before = await measurePulls()
    check(`${tag}: pending bare references occupy neutral non-link slots`, before.length === 5 && before.every((row) => row.state === "unknown" && row.tag === "SPAN"), JSON.stringify(before))
    releasePulls()
    await Promise.all([["41", "open"], ["42", "draft"], ["43", "merged"], ["44", "closed"]].map(([number, state]) => page.waitForSelector(`[data-pr-number="${number}"][data-pr-state="${state}"]`)))
    const after = await measurePulls()
    check(`${tag}: delayed PR metadata does not change any reference geometry`, before.length === after.length && after.every((row, i) => row.number === before[i].number && row.geometry.every((v, j) => Math.abs(v - before[i].geometry[j]) <= 0.5)), JSON.stringify([before, after]))
    const expectedPulls = [["open", "git-pull-request-arrow"], ["draft", "git-pull-request-draft"], ["merged", "git-merge"], ["closed", "git-pull-request-closed"]]
    check(`${tag}: all four PR states change the glyph, and unresolved numbers never link`, expectedPulls.every(([state, icon], i) => after[i]?.state === state && after[i].tag === "A" && after[i].icon.includes(icon)) && after[4]?.tag === "SPAN", JSON.stringify(after))
    const peerRef = page.locator('[data-reference="@pr:peer/repo#43"]')
    await peerRef.waitFor({ state: "attached", timeout: 5000 })
    check(`${tag}: received Intercom resolves bare PR refs to the sender repo`, (await peerRef.getAttribute("href")) === "https://github.com/peer/repo/pull/43", await peerRef.getAttribute("href"))

    const sample = await page.evaluate(() => {
      const box = (node) => node.getBoundingClientRect()
      const style = (node) => getComputedStyle(node)
      const centre = (node) => box(node).y + box(node).height / 2
      const surface = (selector) => {
        const node = document.querySelector(selector)
        const message = node.closest('[data-slot="intercom-card"], [data-slot="specialist-message"]')
        const mark = message.querySelector('[data-slot="agent-mark"]')
        const sender = node.querySelector('[data-transcript-sender]')
        const rail = message.querySelector('[data-transcript-rail]')
        return {
          bg: style(node).backgroundColor, radius: style(node).borderRadius, font: style(node.querySelector('.xtrm-prose')).fontSize,
          x: box(node).x, markX: box(mark).x, offset: centre(mark) - centre(sender),
          width: box(node).width, lane: box(message.querySelector('[data-transcript-column]')).width,
          markSize: [box(mark).width, box(mark).height], markRadius: style(mark).borderTopLeftRadius, timeInside: Boolean(node.querySelector('[data-transcript-header-time]')),
          railCentred: Math.abs(centre(rail) - centre(node)) <= 1,
          borderless: [node, mark].every(el => style(el).borderTopWidth === "0px" && style(el).boxShadow === "none"),
        }
      }
      const agent = document.querySelector('[data-agent-bubble]')
      const peer = document.querySelector('[data-fold-host="intercom"]')
      const operator = document.querySelector('[data-slot="bubble-content"]')
      const code = peer.querySelector('.xtrm-prose code:not(pre code)')
      const fence = peer.querySelector('[data-code-frame]')
      const centered = [...document.querySelectorAll('[data-system-event]')].map(node => {
        const summary = node.querySelector('.system-event-summary')
        const rect = box(node), text = box(summary)
        return { delta: (rect.left + rect.width / 2) - (text.left + text.width / 2), avatar: Boolean(node.querySelector('[data-slot="agent-mark"]')), bubble: Boolean(node.querySelector('[data-specialist-bubble]')) }
      })
      return { intercom: surface('[data-fold-host="intercom"]'), specialist: surface('[data-fold-host="specialist"]'), agentFill: style(agent).backgroundColor, centered,
        inlineFill: code ? style(code).backgroundColor : null, fencedFill: fence ? style(fence).backgroundColor : null,
        operatorFill: { bg: style(operator).backgroundColor, ink: style(operator).color } }
    })
    const near = (a, b) => Math.abs(a - b) <= 1
    const { intercom, specialist } = sample
    check(`${tag}: specialist and peer share the same neutral surface and typography`, specialist.bg === intercom.bg && specialist.bg === sample.agentFill && specialist.radius === "16px" && intercom.radius === "16px" && specialist.markRadius === "50%" && intercom.markRadius === "50%" && specialist.font === intercom.font, JSON.stringify(sample))
    check(`${tag}: peer and specialist share the bubble and avatar columns`, near(intercom.x, specialist.x) && near(intercom.markX, specialist.markX) && near(intercom.offset, 0) && near(specialist.offset, 0), JSON.stringify([intercom, specialist]))
    check(`${tag}: both peer types have borderless bubbles, aligned timestamps and centered action rail`, [intercom, specialist].every(row => row.borderless && row.timeInside && row.railCentred && row.markSize.every(size => near(size, 24)) && row.width <= row.lane * 0.8 + 1), JSON.stringify([intercom, specialist]))
    check(`${tag}: only the actual ask and reply are specialist bubbles`, await page.locator('[data-specialist-bubble]').count() === 2)
    check(`${tag}: standalone lifecycle and source events are centered without avatars or bubbles`, sample.centered.length >= 7 && sample.centered.every(row => near(row.delta, 0) && !row.avatar && !row.bubble), JSON.stringify(sample.centered))
    check(`${tag}: confirmed dispatcher reply reverses the sender`, (await page.locator('[data-specialist-verb="replied"] [data-transcript-sender]').innerText()) === "corefix")
    check(`${tag}: specialist prose resolves the same rich PR references`, await page.locator('[data-specialist-bubble] [data-pr-number="43"]').count() === 1)
    check(`${tag}: GitHub opened, PASS and merged survive as separate events`, (await page.locator('[data-system-event="pr.opened"]').count()) === 1 && (await page.locator('[data-system-event="review.pass"]').count()) === 1 && (await page.locator('[data-system-event="pr.merged"]').count()) === 1)
    const pass = page.locator('[data-system-event="review.pass"]')
    const laneBefore = await page.locator(".thread-inspector-chat").boundingBox()
    await pass.locator('.system-event-toggle').click()
    check(`${tag}: review detail includes reviewed SHA and actual reviewer`, (await pass.innerText()).includes("a".repeat(40)) && (await pass.innerText()).includes("reviewer"))
    const inspector = page.getByTestId("thread-inspector")
    await inspector.getByRole("heading", { name: "Align message layout" }).waitFor()
    check(`${tag}: event opens the canonical PR read model in floating inspector`, await inspector.getAttribute("data-mode") === "floating")
    const laneFloating = await page.locator(".thread-inspector-chat").boundingBox()
    check(`${tag}: floating inspector never resizes the chat lane`, Math.abs(laneBefore.width - laneFloating.width) <= 1)
    const rich = await inspector.locator(".xtrm-prose strong").allTextContents()
    check(`${tag}: detail renders the Console PR body with rich Markdown`, rich.includes("Bold detail") && await inspector.getByText("Description", { exact: true }).count() === 1 && await inspector.getByText("Files changed", { exact: false }).count() >= 1, JSON.stringify(rich))
    const detailLayout = await page.evaluate(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return { width: r.width, height: r.height, top: r.top, bottom: r.bottom } }
      const frame = document.querySelector("[data-thread-inspector-frame]")
      const inspector = document.querySelector('[data-testid="thread-inspector"]')
      const composer = document.querySelector("[data-chat-composer-region]")
      return { frame: box(frame), inspector: box(inspector), composer: box(composer), composerHeight: getComputedStyle(frame).getPropertyValue("--thread-composer-height") }
    })
    const expectedWidth = width >= 768 ? Math.min(detailLayout.frame.width * 0.5, 44 * 16) : detailLayout.frame.width - 16
    check(`${tag}: floating detail expands toward half the chat width`, Math.abs(detailLayout.inspector.width - expectedWidth) <= 2, JSON.stringify(detailLayout))
    check(`${tag}: floating detail clears the composer without covering it`, detailLayout.inspector.bottom <= detailLayout.composer.top + 1 && detailLayout.composer.top - detailLayout.inspector.bottom <= 16 && detailLayout.inspector.height > 250, JSON.stringify(detailLayout))
    check(`${tag}: composer height is published for the floating detail`, Math.abs(parseFloat(detailLayout.composerHeight) - Math.ceil(detailLayout.composer.height)) <= 1, JSON.stringify(detailLayout))
    await inspector.locator('[data-reference="@issue:DEMO-7"]').first().click()
    await inspector.getByRole("heading", { name: "Verify transcript previews" }).waitFor()
    const issueRich = await inspector.locator(".xtrm-prose strong").allTextContents()
    check(`${tag}: reference opens the rich Console issue body in the floating inspector`, issueRich.includes("Rich issue") && await inspector.getByText("Read-only: Substrate writes are disabled for this source.").count() === 1 && await inspector.getByText("Journal", { exact: true }).count() >= 1, JSON.stringify(issueRich))
    await inspector.getByRole("button", { name: "Back to overview" }).click()
    check(`${tag}: inspector overview shows scoped agents`, await inspector.getByTestId("inspector-agent").count() === agents.length)
    // PullList: standalone rows render bare (no tree elbows outside .thread-inspector-tree),
    // tree rows keep the child wrapper; earlier PRs default-collapsed in both contexts.
    const standalonePulls = inspector.locator(".thread-inspector-section").filter({ hasText: "Pull requests" })
    const standaloneToggle = standalonePulls.getByTestId("inspector-earlier-pulls")
    await standaloneToggle.waitFor()
    const standaloneRef = (ref) => standalonePulls.locator(`[data-inspector-ref="${ref}"]`).count()
    check(`${tag}: standalone earlier PRs default-collapsed behind aria-expanded toggle`, (await standaloneToggle.getAttribute("aria-expanded")) === "false" && (await standaloneToggle.innerText()).includes("Show 2 earlier PRs") && (await standaloneRef("owner/repo#47")) === 1 && (await standaloneRef("owner/repo#43")) === 1 && (await standaloneRef("owner/repo#46")) === 0 && (await standaloneRef("owner/repo#45")) === 0)
    check(`${tag}: standalone PR rows carry no tree child wrapper`, (await standalonePulls.locator(".thread-inspector-child").count()) === 0 && (await standalonePulls.locator(".thread-inspector-tree").count()) === 0)
    await standaloneToggle.click()
    check(`${tag}: standalone toggle expands earlier PRs bare and flips aria-expanded`, (await standaloneToggle.getAttribute("aria-expanded")) === "true" && (await standaloneRef("owner/repo#46")) === 1 && (await standaloneRef("owner/repo#45")) === 1 && (await standalonePulls.locator(".thread-inspector-child").count()) === 0)
    await standaloneToggle.click()
    check(`${tag}: standalone toggle collapses earlier PRs again`, (await standaloneToggle.getAttribute("aria-expanded")) === "false" && (await standaloneRef("owner/repo#46")) === 0)
    const treePulls = inspector.locator(".thread-inspector-tree")
    const treeToggle = treePulls.getByTestId("inspector-earlier-pulls")
    await treeToggle.waitFor()
    const treeChildRef = (ref) => treePulls.locator(`.thread-inspector-child [data-inspector-ref="${ref}"]`).count()
    check(`${tag}: tree earlier PRs default-collapsed behind aria-expanded toggle`, (await treeToggle.getAttribute("aria-expanded")) === "false" && (await treeToggle.innerText()).includes("Show 1 earlier PRs") && (await treeChildRef("owner/repo#51")) === 1 && (await treeChildRef("owner/repo#52")) === 1 && (await treeChildRef("owner/repo#53")) === 0)
    await treeToggle.click()
    check(`${tag}: tree toggle expands earlier PRs inside child wrappers`, (await treeToggle.getAttribute("aria-expanded")) === "true" && (await treeChildRef("owner/repo#53")) === 1)
    await treeToggle.click()
    const overviewLong = await inspector.evaluate((node) => {
      const body = node.querySelector(".thread-inspector-body")
      const filler = document.createElement("div")
      filler.style.cssText = "height: 2000px; flex: none;"
      body.appendChild(filler)
      const panel = node.getBoundingClientRect()
      const composer = document.querySelector("[data-chat-composer-region]").getBoundingClientRect()
      const scrollHeight = body.scrollHeight, clientHeight = body.clientHeight
      filler.remove()
      return { bottom: panel.bottom, composerTop: composer.top, scrollHeight, clientHeight }
    })
    check(`${tag}: floating overview caps a long list above the composer and scrolls inside`, overviewLong.bottom <= overviewLong.composerTop + 1 && overviewLong.scrollHeight > overviewLong.clientHeight, JSON.stringify(overviewLong))
    await inspector.getByTestId("inspector-lock").click()
    check(`${tag}: focus lock independent of layout`, await inspector.getByTestId("inspector-lock").getAttribute("aria-pressed") === "true")
    await inspector.getByTestId("inspector-pin").click()
    check(`${tag}: inspector pins independently of focus lock`, await inspector.getAttribute("data-mode") === "pinned" && await inspector.getByTestId("inspector-lock").getAttribute("aria-pressed") === "true")
    if (width >= 768) {
      const lane = page.locator(".thread-inspector-chat")
      const lanePinned = await lane.boundingBox()
      check(`${tag}: pinned inspector consumes a real column`, lanePinned.width < laneBefore.width - 100)
      const cardBefore = await inspector.boundingBox()
      const pinnedLook = await inspector.evaluate((node) => { const s = getComputedStyle(node); return { radius: s.borderRadius, shadow: s.boxShadow } })
      check(`${tag}: pinned inspector keeps the floating card look on the chat canvas`, pinnedLook.radius === "16px" && pinnedLook.shadow !== "none", JSON.stringify(pinnedLook))
      check(`${tag}: pinned inspector reservation is card width plus the right inset`, Math.abs((laneBefore.width - lanePinned.width) - (cardBefore.width + 12)) <= 2, JSON.stringify({ laneBefore: laneBefore.width, lanePinned: lanePinned.width, card: cardBefore.width }))
      const reservedPaint = await page.evaluate(() => {
        const reserved = document.querySelector(".thread-inspector-reserved")
        const canvas = document.querySelector("[data-chat-canvas]")
        if (!reserved || !canvas) return null
        const r = getComputedStyle(reserved), c = getComputedStyle(canvas)
        return { reserved: r.backgroundColor, canvas: c.backgroundColor, borderTop: r.borderTopWidth }
      })
      check(`${tag}: reserved strip paints the chat canvas, not the shell plane behind it`, reservedPaint !== null && reservedPaint.reserved === reservedPaint.canvas && reservedPaint.borderTop === "1px", JSON.stringify(reservedPaint))
      const handle = inspector.getByTestId("inspector-resize-handle")
      check(`${tag}: pinned inspector shows a resize handle`, await handle.isVisible())
      // A detail opened in pinned mode expands left over the chat; the lane does not reflow.
      await page.locator('[data-reference="@issue:DEMO-7"]').first().click()
      await inspector.getByRole("heading", { name: "Verify transcript previews" }).waitFor()
      const wideBox = await inspector.boundingBox()
      const laneWide = await lane.boundingBox()
      const frameBox = await page.locator("[data-thread-inspector-frame]").boundingBox()
      check(`${tag}: pinned detail expands left beyond the column without reflowing the lane`, wideBox.width > cardBefore.width + 40 && Math.abs(laneWide.width - lanePinned.width) <= 1 && await inspector.getAttribute("data-expanded") === "true", JSON.stringify({ wide: wideBox.width, column: cardBefore.width, laneWide: laneWide.width, lanePinned: lanePinned.width }))
      check(`${tag}: pinned wide detail keeps the frame right inset`, Math.abs((frameBox.x + frameBox.width) - (wideBox.x + wideBox.width) - 12) <= 1, JSON.stringify({ frame: frameBox.width, wide: wideBox.width }))
      await inspector.getByTestId("inspector-expand").click()
      const narrowBox = await inspector.boundingBox()
      const laneNarrow = await lane.boundingBox()
      check(`${tag}: pinned detail toggle returns the detail to column width`, Math.abs(narrowBox.width - cardBefore.width) <= 2 && Math.abs(laneNarrow.width - lanePinned.width) <= 1 && await inspector.getAttribute("data-expanded") === "false", JSON.stringify({ narrow: narrowBox.width, column: cardBefore.width }))
      await inspector.getByRole("button", { name: "Back to overview" }).click()
      // Drag the left edge left: card and reservation grow by the same delta.
      const handleBox = await handle.boundingBox()
      await page.mouse.move(handleBox.x + 5, handleBox.y + handleBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(handleBox.x + 5 - 120, handleBox.y + handleBox.height / 2, { steps: 8 })
      await page.mouse.up()
      const draggedBox = await inspector.boundingBox()
      const laneDragged = await lane.boundingBox()
      check(`${tag}: dragging the pinned left edge left widens card and reservation together`, Math.abs(draggedBox.width - (cardBefore.width + 120)) <= 3 && Math.abs(laneDragged.width - (lanePinned.width - 120)) <= 3, JSON.stringify({ dragged: draggedBox.width, column: cardBefore.width, laneDragged: laneDragged.width, lanePinned: lanePinned.width }))
      await handle.focus()
      await page.keyboard.press("ArrowRight")
      const keyedBox = await inspector.boundingBox()
      check(`${tag}: resize handle keyboard step narrows by 16px`, Math.abs(keyedBox.width - (draggedBox.width - 16)) <= 2, JSON.stringify({ keyed: keyedBox.width, dragged: draggedBox.width }))
      await page.keyboard.press("Home")
      check(`${tag}: resize handle Home reaches the minimum width`, Math.abs((await inspector.boundingBox()).width - 272) <= 2)
      await page.keyboard.press("End")
      const endBox = await inspector.boundingBox()
      const expectedMax = Math.min(704, Math.floor(frameBox.width * 0.6))
      check(`${tag}: resize handle End reaches the frame-relative maximum`, Math.abs(endBox.width - expectedMax) <= 2, JSON.stringify({ end: endBox.width, expectedMax, frame: frameBox.width }))
      const storedWidth = await page.evaluate(() => { try { return JSON.parse(localStorage.getItem("xtrm.console.layout.v1") ?? "null")?.inspectorWidth } catch { return null } })
      check(`${tag}: pinned width persists to layout storage`, Math.abs(Number(storedWidth) - expectedMax) <= 2, String(storedWidth))
    } else {
      check(`${tag}: narrow pinned overlay has no resize handle`, await inspector.getByTestId("inspector-resize-handle").count() === 0)
    }
    await inspector.getByTestId("inspector-lock").click()
    await inspector.getByTestId("inspector-pin").click()
    await inspector.getByRole("button", { name: "Collapse inspector" }).click()
    check(`${tag}: collapsed inspector leaves no overlay`, await inspector.count() === 0)
    const summaryButton = page.getByTestId("inspector-summary")
    await summaryButton.waitFor()
    const summaryMetrics = await summaryButton.evaluate((node) => Object.fromEntries([...node.querySelectorAll("[data-summary-metric]")].map((el) => [el.getAttribute("data-summary-metric"), el.textContent?.trim() ?? ""])))
    const summaryGeometry = await summaryButton.evaluate((node) => {
      const rect = node.getBoundingClientRect(), frame = document.querySelector("[data-thread-inspector-frame]").getBoundingClientRect(), style = getComputedStyle(node)
      return { width: rect.width, height: rect.height, top: rect.top, right: rect.right, frameTop: frame.top, frameRight: frame.right, radius: style.borderRadius, overflowX: style.overflowX }
    })
    check(`${tag}: collapsed inspector leaves a one-row rounded summary trigger at top right`, summaryGeometry.height <= 40 && summaryGeometry.radius === "16px" && summaryGeometry.width < detailLayout.inspector.width && summaryGeometry.frameRight - summaryGeometry.right <= 16 && summaryGeometry.top - summaryGeometry.frameTop <= 16 && summaryGeometry.overflowX === "hidden", JSON.stringify(summaryGeometry))
    check(`${tag}: summary reports open agents and PR states`, summaryMetrics.agents === "2" && summaryMetrics.open === "2" && summaryMetrics.merged === "2" && summaryMetrics.closed === "3", JSON.stringify(summaryMetrics))
    check(`${tag}: duplicate top-bar inspector icon remains`, await page.getByTestId("inspector-toggle").count() === 1)
    // The collapse click leaves the pointer over the trigger's anchor, so it can already
    // be hovered when it appears; park the pointer away and let the transition settle.
    await page.mouse.move(0, 0)
    await page.waitForTimeout(180)
    const summaryRest = await summaryButton.evaluate((node) => { const style = getComputedStyle(node); return { bg: style.backgroundColor, shadow: style.boxShadow, border: style.borderColor } })
    await summaryButton.hover()
    await page.waitForTimeout(180)
    const summaryHover = await summaryButton.evaluate((node) => { const style = getComputedStyle(node); return { bg: style.backgroundColor, shadow: style.boxShadow, border: style.borderColor } })
    check(`${tag}: summary shows a hover affordance`, summaryRest.bg !== summaryHover.bg || summaryRest.shadow !== summaryHover.shadow || summaryRest.border !== summaryHover.border, JSON.stringify([summaryRest, summaryHover]))
    await summaryButton.click()
    await inspector.waitFor()
    check(`${tag}: clicking collapsed summary opens the inspector`, await inspector.getAttribute("data-mode") === "floating")
    await inspector.getByRole("button", { name: "Collapse inspector" }).click()
    await summaryButton.waitFor()
    await page.keyboard.press("Control+I")
    await inspector.waitFor()
    check(`${tag}: Ctrl+I opens the inspector`, await inspector.getAttribute("data-mode") === "floating")
    await page.keyboard.press("Control+I")
    await inspector.waitFor({ state: "detached" })
    check(`${tag}: Ctrl+I toggles back to the collapsed summary`, await summaryButton.count() === 1)
    // The existing expanded source fact stays available after the inspector closes.
    await pass.locator('.system-event-toggle').click()
    check(`${tag}: checkpoints hidden until More activity`, (await page.locator('[data-system-event="journal.checkpoint"]').count()) === 0)
    // Keyboard activation: at 390px the collapsed summary trigger overlays this button's scrolled-to spot.
    const moreActivity = page.getByRole('button', { name: 'More activity' })
    await moreActivity.focus()
    await page.keyboard.press("Enter")
    check(`${tag}: More activity shows checkpoint`, (await page.locator('[data-system-event="journal.checkpoint"]').count()) === 1)
    const lessActivity = page.getByRole('button', { name: 'Less activity' })
    await lessActivity.focus()
    await page.keyboard.press("Enter")
    if (theme === "dark") check(`${tag}: Markdown fenced and inline code both use #414141`, sample.inlineFill === "rgb(65, 65, 65)" && sample.fencedFill === sample.inlineFill, JSON.stringify([sample.inlineFill, sample.fencedFill]))
    check(`${tag}: operator bubble uses the selected blue with white ink`, sample.operatorFill.bg === "rgb(0, 159, 229)" && sample.operatorFill.ink === "rgb(255, 255, 255)")
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    check(`${tag}: nothing overflows horizontally`, overflow <= 1, `${overflow} px`)

    // Placement: the failure sits above the turn it woke; no row sits inside a turn.
    const order = await page.evaluate(() => {
      const items = [...document.querySelectorAll(".viewer-turn, [data-specialist-row], [data-specialist-group]")]
      return items.map((element) => {
        const text = element.textContent?.replace(/\s+/g, " ").trim() ?? ""
        return element.matches(".viewer-turn") ? `turn:${text.slice(0, 60)}` : text
      })
    })
    const failedAt = order.findIndex((entry) => entry.includes("failed"))
    const wokeTurn = order.findIndex((entry) => entry.startsWith("turn:") && entry.includes("that one timed out"))
    check(`${tag}: the woke turn is in the thread`, wokeTurn >= 0, order.join(" | ").slice(0, 300))
    check(`${tag}: the waking row sits above the turn it woke`, failedAt >= 0 && wokeTurn >= 0 && failedAt < wokeTurn, `${failedAt} < ${wokeTurn}`)
    check(
      `${tag}: rows are standalone, not inside a turn`,
      await page.evaluate(() => !document.querySelector(".viewer-turn [data-specialist-row], .viewer-turn [data-specialist-group]")),
    )

    // Substrate hover previews the projected facts; clicking a chat reference opens
    // the inspector detail instead of the click popover (XTRM-1346).
    const issue = page.locator('[data-reference="@issue:DEMO-7"]')
    await issue.hover()
    const preview = page.locator("[data-substrate-preview]:visible")
    await preview.waitFor()
    const previewText = await preview.innerText()
    check(`${tag}: Substrate hover exposes real status and contract metadata`, ["Verify transcript previews", "Blocked", "P1", "HIGH", "rev 3", "DEMO-6", "DEMO-1"].every((part) => previewText.includes(part)), previewText)
    await issue.click()
    const chatInspector = page.getByTestId("thread-inspector")
    await chatInspector.getByRole("heading", { name: "Verify transcript previews" }).waitFor()
    check(`${tag}: clicking a chat issue reference opens its inspector detail`, await chatInspector.getAttribute("data-detail") === "true" && await page.locator('[data-substrate-preview]:visible').count() === 0)
    await chatInspector.getByRole("button", { name: "Collapse inspector" }).click()
    await chatInspector.waitFor({ state: "detached" })
    await peerRef.click()
    await chatInspector.getByRole("heading", { name: "Align message layout" }).waitFor()
    check(`${tag}: clicking a chat PR reference opens its inspector detail`, await chatInspector.getAttribute("data-detail") === "true")
    await chatInspector.getByRole("button", { name: "Collapse inspector" }).click()
    await chatInspector.waitFor({ state: "detached" })
    await page.keyboard.press("Escape")
    await page.mouse.move(0, 0)

    const group = page.locator('[data-specialist-group]').first()
    check(`${tag}: group summarizes two lifecycle events`, (await group.innerText()).includes("2 events"))
    const groupToggle = group.locator('.system-event-toggle').first()
    await groupToggle.click()
    check(`${tag}: group expands two compact events`, (await group.locator('[data-specialist-compact]').count()) === 2)
    check(`${tag}: group contains no fabricated messages`, (await group.locator('[data-slot="agent-mark"], [data-specialist-bubble]').count()) === 0)
    await groupToggle.click()
    check(`${tag}: fold closes`, (await group.locator('[data-specialist-compact]').count()) === 0)

    const askRow = page.locator('[data-specialist-verb="asked"]').first()
    const askFold = askRow.locator('[data-fold]')
    const body = askRow.locator('[data-slot="specialist-body"]')
    check(`${tag}: ask body folds without hiding the parties`, (await askFold.count()) === 1 && (await askRow.locator('[data-transcript-sender]').innerText()) === "pr-reviewer")
    const clipped = await body.evaluate(el => ({ client: el.clientHeight, scroll: el.scrollHeight }))
    check(`${tag}: body clips at three lines`, clipped.scroll > clipped.client)
    await askFold.click()
    check(`${tag}: Show more reveals the ask`, (await body.evaluate(el => el.clientHeight)) > clipped.client)
    await askFold.click()

    // Failure is an event, with the recorded reason accessible and activation navigation intact.
    const failure = page.locator('[data-system-event="specialist.failed"]')
    check(`${tag}: failure reason is visible at rest`, (await failure.innerText()).includes("Timeout after 900 s"))
    await failure.locator('.system-event-toggle').click()
    check(`${tag}: failure detail preserves the complete recorded reason`, (await failure.innerText()).includes("at run (worker.ts:41)"))
    const activationLink = failure.getByTitle("Open the activation")
    await activationLink.focus()
    check(`${tag}: activation link is keyboard focusable`, await activationLink.evaluate(el => document.activeElement === el))
    await page.keyboard.press("Enter")
    await page.waitForSelector('[data-testid="activation-view"]', { timeout: 10_000 })
    await page.getByRole('button', { name: /back/i }).click()
    await page.waitForSelector('[data-specialist-row]', { timeout: 10_000 })
    check(`${tag}: Back returns to the thread`, (await page.locator('[data-specialist-row]').count()) === 6)

    const noise = errors.filter((entry) => /Failed to load resource/.test(entry))
    const real = errors.filter((entry) => !/Failed to load resource/.test(entry))
    check(`${tag}: the console stays clean`, real.length === 0, real.join(" | "))

    if (shots) await page.screenshot({ path: `${shots}/events-${tag}.png`, fullPage: false })
    await context.close()
  }
}

await browser.close()
await server.close()
const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length ? 1 : 0)

