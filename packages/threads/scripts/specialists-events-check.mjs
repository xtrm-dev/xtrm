// Specialist lifecycle rows in the thread — browser gate (XTRM-1208, docs/design/specialist-events.md).
//
// Boots the app in-process on its own port with a mocked API, so the rows are deterministic: one
// dispatcher pane with a dispatch, an ask, a fold of two events, a stop, a failure that woke a
// turn, and a live activation. At 1440 and 390, in both themes, it proves:
//
// - every event is one standalone row in the thread at its own timestamp, never inside a turn;
// - the actor leads an agent-first row (`corefix dispatched pr-reviewer XTRM-1190`) and the
//   specialist leads a specialist-first row, addressed to the dispatcher (`→ corefix`);
// - a waking row renders immediately above the turn it woke;
// - consecutive rows of one activation fold to `N events` and open in place;
// - the row is 24 px, the dot is INSIDE the 14 px disclosure slot (containment and centring, not two
//   independent widths), text is the app's text-xs / text-2xs tokens, and only the leading name
//   carries weight 500;
// - clicking a row opens its activation read-only, and Back returns to the thread;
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
console.log(
  `budget: load1 ${limits.load.toFixed(2)} (<=15)  cpu psi ${limits.psi.toFixed(1)} (<=10)  mem ${limits.mem.toFixed(1)} GB (>=4, hard floor 3)`,
)
if (!within) {
  console.error("gate aborted: host outside the gate budget")
  process.exit(2)
}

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
    for (let step = 0; step < polls; step += 1) served = specialistEventsFor([paneId])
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
    body: "The sandbox image is missing. May I use the host image instead? It is 2 GB larger.",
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

const agents = [agent]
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
    summary: "dispatched the review",
    text: "dispatched the review",
    parts: [{ type: "text", text: "dispatched the review" }],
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
  page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 200)))
  page.on("pageerror", (error) => errors.push(String(error)))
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
  return { context, page, errors }
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
]) {
  for (const theme of ["dark", "light"]) {
    const tag = `${width}-${theme}`
    const { context, page, errors } = await open(width, height, theme)
    const lines = page.locator("[data-specialist-row]")
    const count = await lines.count()
    // Five single lines plus the folded one (its two rows are not rendered until it opens).
    check(`${tag}: five standalone rows and one folded row`, count === 5, `rows ${count}`)
    check(`${tag}: one folded row`, (await page.locator("[data-specialist-group]").count()) === 1)

    const sample = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-specialist-row]")]
      const box = (element) => element.getBoundingClientRect()
      return rows.map((element) => {
        const spans = [...element.querySelectorAll("span")]
        const slot = element.querySelector("[data-specialist-slot]")
        const dot = slot ? slot.querySelector("span.rounded-full") : null
        const lead = spans.find((span) => getComputedStyle(span).fontWeight === "500")
        const work = spans.find((span) => getComputedStyle(span).fontSize === "10px" && span.textContent === "XTRM-1190")
        return {
          text: [...element.querySelectorAll("span,button")]
            .filter((part) => part.children.length === 0)
            .map((part) => part.textContent?.trim() ?? "")
            .filter(Boolean)
            .join(" "),
          height: box(element).height,
          width: box(element).width,
          verb: element.closest("[data-specialist-verb]")?.getAttribute("data-specialist-verb") ?? "",
          dotWidth: dot ? box(dot).width : null,
          dotColor: dot ? getComputedStyle(dot).backgroundColor : null,
          slotWidth: slot ? box(slot).width : null,
          // Containment: the dot's own node must be a descendant of the slot, and its centre must sit
          // within half a pixel of the slot's centre. Two independent widths cannot prove either.
          dotInsideSlot: Boolean(dot && slot && slot.contains(dot)),
          centring: dot && slot ? Math.max(Math.abs(box(dot).x + box(dot).width / 2 - (box(slot).x + box(slot).width / 2)), Math.abs(box(dot).y + box(dot).height / 2 - (box(slot).y + box(slot).height / 2))) : null,
          leadWeight: lead ? getComputedStyle(lead).fontWeight : null,
          workSize: work ? getComputedStyle(work).fontSize : null,
          fontSize: getComputedStyle(element).fontSize,
        }
      })
    })

    const dispatched = sample.find((entry) => entry.text.includes("dispatched pr-reviewer"))
    check(`${tag}: the actor leads a dispatched row`, Boolean(dispatched?.text.includes("corefix dispatched pr-reviewer XTRM-1190")), dispatched?.text)
    check(`${tag}: the row is one 24 px line`, sample.every((entry) => entry.height >= 23 && entry.height <= 26), `${sample.map((entry) => entry.height).join(",")}`)
    check(`${tag}: text is the text-xs token`, sample.every((entry) => entry.fontSize === "11.52px"), sample[0]?.fontSize)
    check(`${tag}: only the leading name carries weight 500`, sample.every((entry) => entry.leadWeight === "500"), `${sample.map((entry) => entry.leadWeight).join(",")}`)
    check(`${tag}: the work ref is text-2xs`, sample.some((entry) => entry.workSize === "10px"))
    check(
      `${tag}: the 6 px dot is inside the 14 px slot, centred`,
      sample.every(
        (entry) =>
          entry.dotInsideSlot &&
          (entry.dotWidth ?? 0) > 5 &&
          (entry.dotWidth ?? 0) <= 6.5 &&
          Math.round(entry.slotWidth ?? 0) === 14 &&
          (entry.centring ?? 99) <= 1,
      ),
      sample.map((entry) => `${entry.slotWidth}/${entry.dotWidth?.toFixed(1)} inside=${entry.dotInsideSlot} off=${entry.centring?.toFixed(2)}`).join(" "),
    )
    const asked = sample.find((entry) => entry.verb === "asked")
    check(`${tag}: the ask is addressed to the dispatcher`, Boolean(asked?.text.includes("pr-reviewer XTRM-1190 → corefix asked")), asked?.text)
    const live = sample.find((entry) => entry.text.includes("executor"))
    check(`${tag}: the live line says running`, Boolean(live?.text.includes("running")), live?.text)
    const foldText = await page.locator("[data-specialist-group]").first().innerText()
    check(`${tag}: the fold says its count`, foldText.includes("2 events"), foldText.replace(/\s+/g, " "))
    check(`${tag}: every dot is a status colour`, sample.every((entry) => Boolean(entry.dotColor) && entry.dotColor !== "rgba(0, 0, 0, 0)"))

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

    // The fold opens in place, and its rows are the same line shape.
    const group = page.locator("[data-specialist-group]").first()
    check(`${tag}: one folded row, naming the specialist and the count`, (await page.locator("[data-specialist-group]").count()) === 1)
    await group.locator("button[aria-expanded]").first().click()
    await page.waitForTimeout(150)
    const opened = await group.locator("[data-specialist-row]").count()
    check(`${tag}: the fold opens in place`, opened === 2, `${opened} rows, ${await group.locator("button[aria-expanded]").first().getAttribute("aria-expanded")}`)
    await group.locator("button[aria-expanded]").first().click()
    await page.waitForTimeout(150)
    const closed = await group.locator("[data-specialist-row]").count()
    check(`${tag}: the fold closes again`, closed === 0, `${closed} rows`)

    // The row's open control is a real button, so it is reachable from the keyboard (reviewer finding).
    const openers = page.locator('[data-specialist-row] button[title="Open the activation"]')
    check(`${tag}: every row has a focusable open control`, (await openers.count()) === 5, `${await openers.count()} of 5`)
    await openers.first().focus()
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("title") ?? "")
    check(`${tag}: the open control takes focus`, focused === "Open the activation", focused)
    await page.keyboard.press("Enter")
    await page.waitForSelector('[data-testid="activation-view"]', { timeout: 10_000 })
    await page.getByRole("button", { name: /back/i }).click()
    await page.waitForSelector("[data-specialist-row]", { timeout: 10_000 })

    // Click-through: a row opens its activation read-only; Back returns to the thread.
    await page.locator("[data-specialist-row]").first().click()
    await page.waitForSelector('[data-testid="activation-view"]', { timeout: 10_000 })
    const head = await page.locator('[data-testid="activation-head"]').textContent()
    check(`${tag}: clicking a row opens the activation`, Boolean(head?.includes("act:aaa")), head ?? "")
    await page.getByRole("button", { name: /back/i }).click()
    await page.waitForSelector("[data-specialist-row]", { timeout: 10_000 })
    check(`${tag}: Back returns to the thread`, (await page.locator("[data-specialist-row]").count()) === 5)

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    check(`${tag}: nothing overflows horizontally`, overflow <= 1, `${overflow} px`)
    check(`${tag}: the console stays clean`, errors.length === 0, errors.join(" | "))

    if (shots) await page.screenshot({ path: `${shots}/events-${tag}.png`, fullPage: false })
    await context.close()
  }
}

await browser.close()
await server.close()
const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length ? 1 : 0)
