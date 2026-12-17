// Specialist lifecycle rows in the thread — browser gate (XTRM-1208, docs/design/specialist-events.md).
//
// Boots the app in-process on its own port with a mocked API, so the rows are deterministic: one
// dispatcher pane with a dispatch, an ask, a fold of two events, a stop, a failure that woke a
// turn, and a live activation. At 1440 and 390, in both themes, it proves:
//
// - every event is one standalone agent message at its own timestamp, never inside a turn;
// - the 24 px agent mark, the text-xs header that leads with the specialist (role word, name chip, dot,
//   `act:` id in mono 10 px) and then names the dispatcher, on every verb;
// - a bubble only where the event records prose (asked, escalated, failed): 8 px radius, 14 px text,
//   the failure in the danger tone, the 80 % cap, and the meta row (time / verb / work / chevron)
//   under the bubble, aligned to its left edge;
// - the chevron only on dispatched, the live row, asked and escalated; none on failed, finished or stopped;
// - the row shares the turn's content grid, a waking row renders immediately above the turn it woke,
//   and consecutive rows of one activation fold to `N events` that opens into indented compact
//   lines under the group's own header;
// - clicking a row's words or its meta control opens the activation read-only, and Back returns;
// - the server derivation stays incremental and read-only: no subprocess, no new transcript read;
// - nothing overflows the page and the console stays clean.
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
    body: "The sandbox image is missing. May I use the host image instead? It is 2 GB larger, and the registry cannot reach this network from inside the container. Two options: audit the tree as it stands and record the gap, or wait until the runner is back and re-run the full suite against the pinned image. The first keeps the review moving but leaves the dependency unproven; the second is slower but records what the diff actually needs. Which one do you want on the record?",
  }),
  // Two consecutive rows of one activation: one folded line.
  row("act:c:asked:2", { activationId: "act:c", verb: "asked", at: NOW - 200_000, waking: true, body: "Which base?" }),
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
    // Five single rows plus the folded one (its two rows are not rendered until it opens).
    check(`${tag}: five standalone rows and one folded row`, count === 5, `rows ${count}`)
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
      const box = (element) => element.getBoundingClientRect()
      const style = (element) => getComputedStyle(element)
      // The danger colour as this theme renders it, so the failure's tone is measured, not assumed.
      const probe = document.createElement("span")
      probe.style.color = "var(--color-danger)"
      document.body.append(probe)
      const danger = style(probe).color
      probe.remove()
      const items = [...document.querySelectorAll("[data-specialist-row]")]
      const firstContent = items[0]?.querySelector('[data-slot="message-content"]')
      const turnContent = document.querySelector('.viewer-turn [data-slot="message-content"]')
      // The operator's own message is the reference bubble: the row must draw the same radius and text.
      const operator = document.querySelector('[data-slot="bubble-content"]')
      // The operator bubble is one desaturated navy in every theme: its fill and ink are fixed,
      // so the gate pins them rather than letting a theme token drift them back.
      const operatorFill = operator ? { bg: style(operator).backgroundColor, ink: style(operator).color } : null
      const agentBubble = document.querySelector("[data-agent-bubble]")
      const agentMark = agentBubble?.closest('[data-slot="message"]')?.querySelector('[data-slot="agent-mark"]')
      const intercom = document.querySelector('[data-slot="intercom-card"]')
      const peerBubble = intercom?.querySelector('[data-fold-host="intercom"]')
      const peerMark = intercom?.querySelector('[data-slot="agent-mark"]')
      const centre = (node) => node ? box(node).y + box(node).height / 2 : null
      const diff = (mark, surface) => {
        const sender = surface?.querySelector("[data-transcript-sender]")
        return mark && sender ? centre(mark) - centre(sender) : null
      }
      const borderless = [...document.querySelectorAll('[data-slot="agent-mark"], [data-agent-bubble], [data-fold-host="intercom"], [data-specialist-bubble]')].every((node) => style(node).borderTopWidth === "0px" && style(node).boxShadow === "none" && style(node).outlineStyle === "none")
      const inlineCode = peerBubble?.querySelector(".xtrm-prose code:not(pre code)")
      const fencedCode = peerBubble?.querySelector("[data-code-frame]")
      return {
        agentFill: agentBubble ? style(agentBubble).backgroundColor : null,
        agentX: agentBubble ? box(agentBubble).x : null,
        agentMarkX: agentMark ? box(agentMark).x : null,
        agentMarkOffset: diff(agentMark, agentBubble),
        borderless,
        peerFill: peerBubble ? style(peerBubble).backgroundColor : null,
        peerX: peerBubble ? box(peerBubble).x : null,
        peerMarkX: peerMark ? box(peerMark).x : null,
        peerMarkOffset: diff(peerMark, peerBubble),
        inlineFill: inlineCode ? style(inlineCode).backgroundColor : null,
        fencedFill: fencedCode ? style(fencedCode).backgroundColor : null,
        danger,
        operatorBubble: operator ? { radius: style(operator).borderRadius, font: style(operator).fontSize } : null,
        operatorFill,
        turnContentX: turnContent ? box(turnContent).x : null,
        columnWidth: firstContent ? box(firstContent).width : null,
        rows: items.map((element) => {
          const content = element.querySelector('[data-slot="message-content"]')
          const tile = element.querySelector('[data-slot="agent-mark"]')
          const header = element.querySelector("[data-specialist-header]")
          const chip = header?.querySelector("[data-specialist-name]")
          const dots = header ? [...header.querySelectorAll("span.rounded-full")] : []
          const act = header ? [...header.querySelectorAll("span")].find((span) => span.textContent?.trim().startsWith("act:")) : null
          const kids = header ? [...header.children] : []
          const role = header?.querySelector("[data-specialist-role]")
          const indexOf = (predicate) => kids.findIndex(predicate)
          const arrowAt = indexOf((node) => node.tagName.toLowerCase() === "svg")
          const bubble = element.querySelector("[data-specialist-bubble]")
          const meta = element.querySelector("[data-specialist-meta]")
          return {
            text: element.textContent?.replace(/\s+/g, " ").trim() ?? "",
            verb: element.closest("[data-specialist-verb]")?.getAttribute("data-specialist-verb") ?? "",
            live: element.closest("[data-specialist-live]") !== null,
            tile: tile ? { x: box(tile).x, y: box(tile).y, w: box(tile).width, h: box(tile).height, radius: style(tile).borderRadius, text: tile.textContent?.trim() ?? "" } : null,
            tileText: tile?.textContent?.trim() ?? "",
            senderOffset: diff(tile, header),
            header: header ? { y: box(header).y, font: style(header).fontSize, wrap: style(header).flexWrap, right: box(header).right, text: header.textContent?.replace(/\s+/g, " ").trim() ?? "" } : null,
            order: {
              role: indexOf((node) => node.matches("[data-specialist-role]")),
              chip: indexOf((node) => node.matches("[data-specialist-name]")),
              dot: indexOf((node) => node.matches("span.rounded-full")),
              act: indexOf((node) => (node.textContent ?? "").trim().startsWith("act:")),
              arrow: arrowAt,
              to: arrowAt >= 0 ? indexOf((node, index) => index > arrowAt && node.tagName === "SPAN") : -1,
            },
            chip: chip ? { h: box(chip).height, font: style(chip).fontSize, label: chip.textContent?.trim() ?? "", family: style(chip).fontFamily } : null,
            role: role ? role.textContent?.trim() ?? "" : null,
            dots: dots.map((dot) => ({ w: dot.offsetWidth, h: dot.offsetHeight })),
            notStateMarks: element.querySelectorAll('[data-slot="delivery"], .lucide-circle-check, .lucide-circle-x').length,
            act: act ? { text: act.textContent?.trim() ?? "", font: style(act).fontSize, family: style(act).fontFamily } : null,
            bubble: bubble
              ? { x: box(bubble).x, y: box(bubble).y, bottom: box(bubble).bottom, right: box(bubble).right, width: box(bubble).width, radius: style(bubble).borderRadius, font: style(bubble).fontSize, color: style(bubble).color, bg: style(bubble).backgroundColor }
              : null,
            meta: meta
              ? { x: box(meta).x, y: box(meta).y, right: box(meta).right, text: meta.textContent?.replace(/\s+/g, " ").trim() ?? "", chevron: Boolean(meta.querySelector("svg")), control: meta.tagName === "BUTTON" }
              : null,
            contentX: content ? box(content).x : null,
            contentRight: content ? box(content).right : null,
          }
        }),
      }
    })
    const data = sample.rows
    const near = (a, b) => Math.abs(a - b) <= 1
    const bubbleRows = data.filter((entry) => Boolean(entry.bubble))
    const dispatched = data.find((entry) => entry.verb === "dispatched" && !entry.live)
    const asked = data.find((entry) => entry.verb === "asked")
    const failed = data.find((entry) => entry.verb === "failed")
    const stopped = data.find((entry) => entry.verb === "stopped")
    const live = data.find((entry) => entry.live)

    // Peer, specialist and agent messages use one neutral surface and one mark column.
    check(`${tag}: peer and specialist prose share the agent bubble's surface`, Boolean(sample.agentFill && sample.peerFill === sample.agentFill && bubbleRows.every((entry) => entry.bubble.bg === sample.agentFill)), JSON.stringify([sample.agentFill, sample.peerFill, ...bubbleRows.map((entry) => entry.bubble.bg)]))
    check(`${tag}: peer and agent marks are centred on the sender text and share the same columns`, sample.agentMarkOffset !== null && sample.peerMarkOffset !== null && near(sample.agentMarkOffset, 0) && near(sample.peerMarkOffset, 0) && near(sample.agentMarkX, sample.peerMarkX) && near(sample.agentX, sample.peerX), JSON.stringify([sample.agentMarkOffset, sample.peerMarkOffset, sample.agentMarkX, sample.peerMarkX, sample.agentX, sample.peerX]))
    check(`${tag}: specialist marks centre on the specialist sender text`, data.every((entry) => entry.tile && entry.senderOffset !== null && near(entry.tile.x, sample.agentMarkX) && near(entry.senderOffset, 0)), JSON.stringify(data.map((entry) => [entry.tile?.x, entry.senderOffset])))
    check(`${tag}: transcript bubbles and marks are borderless and shadowless`, sample.borderless)
    if (theme === "dark") check(`${tag}: Markdown fenced and inline code both use #414141`, sample.inlineFill === "rgb(65, 65, 65)" && sample.fencedFill === sample.inlineFill, JSON.stringify([sample.inlineFill, sample.fencedFill]))

    // §7.0 #2 — the five slots.
    check(`${tag}: the tile is the 24 px agent mark`, data.every((entry) => entry.tile && near(entry.tile.w, 24) && near(entry.tile.h, 24)), JSON.stringify(data.map((entry) => entry.tile)))
    check(`${tag}: the tile carries the specialist's monogram`, data.every((entry) => entry.tileText.length > 0) && live?.tileText === "ex" && asked?.tileText === "re", data.map((entry) => `${entry.verb}:${entry.tileText}`).join(" "))
    check(`${tag}: the header is the text-xs line`, data.every((entry) => entry.header?.font === "11.52px"), data.map((entry) => entry.header?.font).join(","))
    // The operator's reading order (2026-12-12): role, specialist name, dot, its act: id, then the
    // arrow and the dispatcher, on every verb.
    check(
      `${tag}: the specialist leads every header, with its act: id before the arrow`,
      data.every(
        (entry) =>
          entry.order.role === 0 &&
          entry.order.chip === 1 &&
          entry.order.dot === 2 &&
          entry.order.act === 3 &&
          (entry.order.arrow === 4 || entry.order.arrow === -1),
      ),
      JSON.stringify(data.map((entry) => entry.order)),
    )
    check(
      `${tag}: the role word labels the name, and the name is the chip`,
      data.every((entry) => entry.role === "Specialist" && entry.chip && near(entry.chip.h, 16) && entry.chip.font === "10px" && /mono/i.test(entry.chip.family)),
      data.map((entry) => `${entry.role}/${entry.chip && `${entry.chip.h}/${entry.chip.font}/${entry.chip.label}`}`).join(" "),
    )
    check(
      `${tag}: the chip carries the specialist's name, not the role word`,
      data.every((entry) => entry.chip?.label && entry.chip.label !== "Specialist" && entry.header?.text.includes(entry.chip.label)),
      data.map((entry) => `${entry.verb}:${entry.chip?.label}`).join(" "),
    )
    check(
      `${tag}: the header names both parties in one direction, the specialist first`,
      Boolean(asked?.header?.text.startsWith("Specialistpr-reviewer") && asked.header.text.indexOf("act:") < asked.header.text.indexOf("corefix")),
      `${asked?.header?.text}`,
    )
    check(`${tag}: exactly one 6 px dot per header`, data.every((entry) => entry.dots.length === 1 && near(entry.dots[0].w, 6) && near(entry.dots[0].h, 6)), JSON.stringify(data.map((entry) => entry.dots)))
    check(`${tag}: the activation id is a 10 px mono act: id`, data.every((entry) => entry.act?.text.startsWith("act:") && entry.act.font === "10px" && /mono/i.test(entry.act.family)), JSON.stringify(data.map((entry) => entry.act)))

    // §7.0 #4, #7 — one state mark, and a bubble only where a body is recorded.
    check(`${tag}: one state mark, no delivery check or cross`, data.every((entry) => entry.notStateMarks === 0), data.map((entry) => entry.notStateMarks).join(","))
    const specialistRails = await page.locator("[data-specialist-row] [data-action-row=specialist]").evaluateAll(rows => rows.map(row => {
      const bubble = row.closest("[data-transcript-column]").querySelector("[data-specialist-bubble]")
      const header = row.closest("[data-specialist-row]").querySelector("[data-transcript-header-time]")
      const a = row.getBoundingClientRect(), b = bubble.getBoundingClientRect()
      return Boolean(header && a.left >= b.right - 0.5 && Math.abs(a.top + a.height / 2 - b.top - b.height / 2) <= 1)
    }))
    check(`${tag}: specialist prose timestamp in header and copy beside the bubble`, specialistRails.length === 2 && specialistRails.every(Boolean), JSON.stringify(specialistRails))
    check(`${tag}: only the ask and the failure carry a bubble`, bubbleRows.length === 2 && bubbleRows.every((entry) => entry.verb === "asked" || entry.verb === "failed"), `${bubbleRows.length} bubbles: ${bubbleRows.map((entry) => entry.verb).join(",")}`)
    check(
      `${tag}: the operator bubble keeps its theme's navy with white ink`,
      sample.operatorFill?.bg === (theme === "dark" ? "rgb(23, 62, 118)" : "rgb(38, 60, 89)") && sample.operatorFill?.ink === "rgb(255, 255, 255)",
      JSON.stringify(sample.operatorFill),
    )
    check(
      `${tag}: the bubble draws the operator message's radius and text size`,
      bubbleRows.every((entry) => entry.bubble.radius === sample.operatorBubble?.radius && entry.bubble.font === sample.operatorBubble?.font),
      `row ${bubbleRows.map((entry) => `${entry.bubble.radius}/${entry.bubble.font}`).join(" ")} vs operator ${sample.operatorBubble?.radius}/${sample.operatorBubble?.font}`,
    )
    check(`${tag}: the failure's bubble is the danger tone`, failed?.bubble?.color === sample.danger && asked?.bubble?.color !== sample.danger, `${failed?.bubble?.color} vs danger ${sample.danger}; ask ${asked?.bubble?.color}`)
    check(`${tag}: the bubble keeps the 80 % cap`, bubbleRows.every((entry) => entry.bubble.width <= sample.columnWidth * 0.8 + 1), bubbleRows.map((entry) => `${entry.bubble.width.toFixed(0)}/${sample.columnWidth.toFixed(0)}`).join(" "))

    // §7.0 #3, #5 — the meta row under the bubble, the chevron only where something opens.
    check(`${tag}: the meta row sits under the bubble, aligned to its left edge`, bubbleRows.every((entry) => entry.meta && entry.meta.y >= entry.bubble.bottom - 0.5 && near(entry.meta.x, entry.bubble.x)), bubbleRows.map((entry) => `${entry.verb}: meta y=${entry.meta?.y.toFixed(1)} bubble bottom=${entry.bubble.bottom.toFixed(1)} dx=${(entry.meta?.x ?? 0) - entry.bubble.x}`).join(" "))
    check(`${tag}: the meta row says time · verb · work`, Boolean(dispatched?.meta?.text.includes("dispatched") && dispatched.meta.text.includes("XTRM-1190")), dispatched?.meta?.text)
    check(`${tag}: the ask is addressed to the dispatcher`, Boolean(asked?.meta?.text.includes("asked") && asked.header?.text.includes("pr-reviewer") && asked.header.text.includes("corefix")), `${asked?.header?.text} | ${asked?.meta?.text}`)
    check(`${tag}: the live row says running`, Boolean(live?.meta?.text.includes("running")), live?.meta?.text)
    check(
      `${tag}: the chevron is present exactly where a row opens something`,
      Boolean(dispatched?.meta?.chevron && live?.meta?.chevron && asked?.meta?.chevron) &&
        failed?.meta?.chevron === false &&
        stopped?.meta?.chevron === false,
      data.map((entry) => `${entry.verb}${entry.live ? "(live)" : ""}:${entry.meta?.chevron}`).join(" "),
    )
    check(`${tag}: the open control is a focusable button`, data.every((entry) => entry.meta?.control), data.map((entry) => entry.meta?.control).join(","))

    // §7.0 #8 — the row and the turn share one column.
    check(`${tag}: the row starts on the turn's content grid`, data.every((entry) => entry.contentX !== null && near(entry.contentX, sample.turnContentX)), `row ${data[0]?.contentX} vs turn ${sample.turnContentX}`)
    check(`${tag}: nothing in a row spills past its column`, data.every((entry) => entry.header.right <= entry.contentRight + 1), data.map((entry) => `${(entry.header.right - (entry.contentRight ?? 0)).toFixed(1)}`).join(","))
    check(`${tag}: the header may wrap`, data.every((entry) => entry.header?.wrap === "wrap"))

    // §7.0 #1 — the 390 stack: nothing spills and the bubble keeps its cap (measured above).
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

    // Substrate hover exposes the same projected facts as the click-open popover.
    const issue = page.locator('[data-reference="@issue:DEMO-7"]')
    await issue.hover()
    const preview = page.locator("[data-substrate-preview]:visible")
    await preview.waitFor()
    const previewText = await preview.innerText()
    check(`${tag}: Substrate hover exposes real status and contract metadata`, ["Verify transcript previews", "Blocked", "P1", "HIGH", "rev 3", "DEMO-6", "DEMO-1"].every((part) => previewText.includes(part)), previewText)
    await issue.click()
    await page.waitForTimeout(150)
    check(`${tag}: click preserves the Substrate detail popover`, await page.locator('[data-substrate-preview]:visible').count() === 1)
    await page.keyboard.press("Escape")
    await page.mouse.move(0, 0)

    // The fold opens in place: the group keeps the tile, the header and the act id, and its events
    // indent under that content as compact lines — no repeated headers, no repeated tiles.
    const group = page.locator("[data-specialist-group]").first()
    const foldText = (await group.innerText()).replace(/\s+/g, " ")
    check(`${tag}: the fold says its count`, foldText.includes("2 events"), foldText)
    check(`${tag}: the fold is the row's own header`, foldText.includes("Specialist") && foldText.includes("pr-reviewer") && foldText.includes("corefix") && foldText.includes("act:"), foldText)
    const groupToggle = group.locator("[data-specialist-meta][aria-expanded]")
    await groupToggle.click()
    await page.waitForTimeout(150)
    const opened = await group.locator("[data-specialist-compact]").count()
    check(`${tag}: the fold opens in place`, opened === 2, `${opened} rows, ${await groupToggle.getAttribute("aria-expanded")}`)
    const compactGeometry = await group.evaluate((element) => {
      const box = (node) => node.getBoundingClientRect()
      const groupContent = element.querySelector('[data-slot="message-content"]')
      return {
        headers: element.querySelectorAll("[data-specialist-header]").length,
        tiles: element.querySelectorAll('[data-slot="agent-mark"]').length,
        indent: [...element.querySelectorAll("[data-specialist-compact]")].map((node) => {
          const text = node.querySelector("[data-specialist-meta]")
          return text ? box(text).x - box(element).x : null
        }),
        align: [...element.querySelectorAll("[data-specialist-compact]")].map((node) => {
          const text = node.querySelector("[data-specialist-meta]")
          return text ? box(text).x - box(groupContent).x : null
        }),
      }
    })
    check(`${tag}: the group's header is not repeated inside it`, compactGeometry.headers === 1 && compactGeometry.tiles === 1, JSON.stringify(compactGeometry))
    check(
      `${tag}: the fold's events indent one tile under the group and line up with its header`,
      compactGeometry.indent.every((value) => value !== null && near(value, 36)) && compactGeometry.align.every((value) => value !== null && near(value, 0)),
      `${JSON.stringify(compactGeometry.indent)} / ${JSON.stringify(compactGeometry.align)}`,
    )
    const openedMeta = await group.locator("[data-specialist-compact] [data-specialist-meta]").all()
    const openedChevrons = await Promise.all(openedMeta.map((entry) => entry.locator("svg").count()))
    check(`${tag}: an opened terminal row keeps no chevron`, openedChevrons.includes(0), openedChevrons.join(","))
    await groupToggle.click()
    await page.waitForTimeout(150)
    const closed = await group.locator("[data-specialist-compact]").count()
    check(`${tag}: the fold closes again`, closed === 0, `${closed} rows`)

    // §7.2 Q2 — the ask's body is inline and folds at three lines, not hidden behind the chevron.
    const askRow = page.locator('[data-specialist-verb="asked"]').first()
    const askFold = askRow.locator("[data-fold]")
    check(`${tag}: the ask body folds at three lines`, (await askFold.count()) === 1 && Boolean((await askFold.textContent())?.includes("Show more")), await askFold.count())
    const clipped = await askRow.locator('[data-specialist-bubble] [data-slot="line-fold"]').evaluate((element) => ({ client: element.clientHeight, scroll: element.scrollHeight }))
    check(`${tag}: the fold clips the bubble`, clipped.scroll > clipped.client, `${clipped.client}/${clipped.scroll}`)
    await askFold.click()
    await page.waitForTimeout(100)
    const unfolded = await askRow.locator('[data-specialist-bubble] [data-slot="line-fold"]').evaluate((element) => element.clientHeight)
    check(`${tag}: Show more reveals the whole ask`, unfolded > clipped.client && (await askFold.getAttribute("aria-expanded")) === "true", `${clipped.client} → ${unfolded}`)
    await askFold.click()
    await page.waitForTimeout(100)

    // The row's open control is a real button, so it is reachable from the keyboard.
    const openers = page.locator('[data-specialist-row] [data-specialist-meta][title="Open the activation"]')
    check(`${tag}: every row has a focusable open control`, (await openers.count()) === 5, `${await openers.count()} of 5`)
    await openers.first().focus()
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("title") ?? "")
    check(`${tag}: the open control takes focus`, focused === "Open the activation", focused)
    await page.keyboard.press("Enter")
    await page.waitForSelector('[data-testid="activation-view"]', { timeout: 10_000 })
    await page.getByRole("button", { name: /back/i }).click()
    await page.waitForSelector("[data-specialist-row]", { timeout: 10_000 })

    // Click-through: a row opens its activation read-only; Back returns to the thread.
    await page.locator("[data-specialist-row] [data-specialist-header]").first().click()
    await page.waitForSelector('[data-testid="activation-view"]', { timeout: 10_000 })
    const head = await page.locator('[data-testid="activation-head"]').textContent()
    check(`${tag}: clicking the row's words opens the activation`, Boolean(head?.includes("act:aaa")), head ?? "")
    await page.getByRole("button", { name: /back/i }).click()
    await page.waitForSelector("[data-specialist-row]", { timeout: 10_000 })
    check(`${tag}: Back returns to the thread`, (await page.locator("[data-specialist-row]").count()) === 5)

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
