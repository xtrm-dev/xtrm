// Specialists nest browser gate (XTRM-1062 R1–R7, §5.2–§5.3).
//
// Boots the app in-process with a mocked API (its own port, stopped at the end), so the nest is
// deterministic: one pane dispatched three activations (blocked, running, settled — the settled one
// must not appear), one pane none.
// At 1440 and 390, in both themes, it proves:
// - the dispatcher row holds the disclosure chevron right after its name, folded by default, and the
//   count of its rows as plain text before the chevron on hover or focus;
// - the nest is open by default while a child is live, and the chevron folds and unfolds it;
// - every child row is the pane row's two-line anatomy (44 px), at the dispatcher's text start plus
//   one INDENT_REM (8 px): name, activation id and status slot on line 1; model and repository on line 2;
// - the connector's vertical rides the dispatcher's text column and its 4 px arm keeps 4 px clear of
//   the child's name (R7), with a 4 px rounded corner (R6);
// - the child's dot sits in the pane's own dot column;
// - keyboard: ArrowUp/ArrowDown reach a child, Enter opens it, Back returns;
// - aria: a child is one level below its dispatcher, named with the runtime's words;
// - actions (XTRM-1062 §9.1): a blocked child answers, a live child stops, and each posts the verb the
//   host expects with the id the row carried;
// - nothing overflows the page.
//
//   node scripts/specialists-check.mjs [screenshot-dir]
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { createServer } from "vite"
import { chromium } from "playwright"

// A second run must set its own port: `strictPort` below makes the loser fail to boot, and its tail
// reads like a check failure when it is only a collision on this box.
const PORT = Number(process.env.THREADS_GATE_PORT ?? 5193)
const SESSION = "xx"
const NOW = Date.now()

const children = [
  {
    id: "act:b6f7e7e6-a29",
    specialist: "pr-reviewer",
    work: "XTRM-1190",
    phase: "needs_reply",
    dispatchedAt: NOW - 240_000,
    lastActivityAt: NOW - 30_000,
    askedAt: NOW - 25_000,
    askKind: "question",
    askBody: "Which base should the review target: origin/main or the merged stack?",
    askMessageId: "msg:612982c6-5b7",
    sessionFile: null,
    sessionId: "01a22704-31c1-7060-8b3e-33fe80d8405a",
    worktree: "/home/u/dev/core/.xtrm/worktrees/core-sp-executor-core-2829",
    model: "claude-sonnet-4-5",
    thinkingLevel: "high",
    turns: 12,
    tokens: { input: 120_000, output: 18_000, cacheRead: 300_000, cacheWrite: 40_000 },
    resultStatus: null,
    note: null,
  },
  {
    id: "act:9a61d0c4-341",
    specialist: "executor",
    work: "CORE-2834",
    phase: "running",
    dispatchedAt: NOW - 90_000,
    lastActivityAt: NOW,
    askedAt: null,
    askKind: null,
    sessionFile: null,
    sessionId: "01a226f6-8022-7222-9e49-c3f107b0032d",
    worktree: null,
    model: "claude-sonnet-4-5",
    thinkingLevel: "high",
    turns: 19,
    tokens: { input: 8_000, output: 4_000, cacheRead: 200, cacheWrite: 100 },
    resultStatus: null,
    note: null,
  },
  {
    id: "act:cc9ad0a6-925",
    specialist: "reviewer",
    work: "CORE-2798",
    phase: "settled",
    dispatchedAt: NOW - 600_000,
    lastActivityAt: NOW - 60_000,
    askedAt: null,
    askKind: null,
    sessionFile: null,
    sessionId: null,
    worktree: null,
    model: null,
    thinkingLevel: null,
    turns: 3,
    tokens: null,
    resultStatus: "completed",
    note: null,
  },
]

function agent(index, name, specialists) {
  return {
    id: `%${index}`,
    paneId: `%${index}`,
    panePid: index,
    piPid: index,
    provider: "pi",
    tmuxSession: SESSION,
    windowIndex: 0,
    windowId: "@1",
    windowName: "w0",
    paneIndex: index,
    name,
    title: "",
    cwd: `/home/u/${name}`,
    repo: "xtrm",
    sessionFile: `/tmp/${name}.jsonl`,
    sessionId: `s${index}`,
    sessionName: name,
    model: "claude-opus-5-5",
    thinkingLevel: null,
    role: "worker",
    modifiedAt: NOW,
    lastWriteAt: NOW,
    eventCount: 0,
    status: "idle",
    statusNote: null,
    statusDetail: null,
    ...(specialists ? { specialists } : {}),
  }
}

const agents = [agent(31, "corefix", children), agent(32, "graphview", null)]
const events = [
  {
    id: "%31:0",
    agentId: "%31",
    agentName: "corefix",
    seq: 0,
    at: NOW - 300_000,
    kind: "user",
    role: "user",
    summary: "dispatch the two of them",
    text: "dispatch the two of them",
    onBranch: true,
  },
]

const activationEvents = [
  {
    id: "%31-e0",
    agentId: "%31",
    agentName: "executor",
    seq: 0,
    at: NOW - 89_000,
    kind: "user",
    role: "user",
    summary: "PROBLEM: the join must read transcripts",
    text: "PROBLEM: the join must read transcripts\nSUCCESS: a row per activation",
    onBranch: true,
  },
  {
    id: "%31-e1",
    agentId: "%31",
    agentName: "executor",
    seq: 1,
    at: NOW - 88_000,
    kind: "assistant",
    role: "assistant",
    summary: "reading the dispatcher transcripts",
    parts: [{ type: "text", text: "reading the dispatcher transcripts" }],
    onBranch: true,
  },
  {
    id: "%31-e2",
    agentId: "%31",
    agentName: "executor",
    seq: 2,
    at: NOW - 87_000,
    kind: "assistant",
    role: "assistant",
    summary: "read README",
    parts: [
      { type: "text", text: "Checking the files." },
      { type: "tool-call", toolCallId: "tc1", toolName: "read", summary: "README.md" },
    ],
    stopReason: "toolUse",
    onBranch: true,
  },
]

/**
 * Click with the pointer parked away from the target first: hover tooltips from the control that
 * opened the overlay otherwise sit over the row and swallow the click.
 */
async function tap(page, locator, label) {
  await page.mouse.move(1, 1)
  await page.waitForTimeout(140)
  try {
    await locator.click({ timeout: 5000 })
  } catch (error) {
    // A hover tooltip (radix PlusAffordance, side=right) can cover the target at 390. The row and
    // the control are proven visible and sized by the geometry checks above; hit testing is not what
    // this gate measures, so the click is forced and the failure is reported rather than swallowed.
    console.error(`forced click: ${label}: ${String(error).split("\n")[0]}`)
    await locator.click({ force: true })
  }
  await page.waitForTimeout(150)
}

const shots = process.argv[2] || null
if (shots) mkdirSync(shots, { recursive: true })

const server = await createServer({ root: process.cwd(), logLevel: "error", server: { host: "127.0.0.1", port: PORT, strictPort: true } })
await server.listen()
const base = `http://127.0.0.1:${PORT}`
const browser = await chromium.launch({ headless: true })

const results = []
const check = (name, ok, detail = "") => results.push({ name, ok, detail })

/** The colours the connector is drawn with, read from the row's own computed style. */
async function elbow(page, selector) {
  return page.evaluate((sel) => {
    const row = document.querySelector(sel)
    if (!row) return null
    const before = getComputedStyle(row, "::before")
    const after = getComputedStyle(row, "::after")
    const box = row.getBoundingClientRect()
    const name = row.querySelector('[data-testid="specialist-name"]') ?? row.querySelector("span")
    const dot = row.querySelector('[data-testid="sidebar-dot"], [data-testid="sidebar-dot-slot"]')
    return {
      left: parseFloat(before.left),
      width: parseFloat(before.width),
      radius: before.borderBottomLeftRadius,
      border: before.borderLeftWidth,
      afterLeft: parseFloat(after.left),
      afterTop: parseFloat(after.top),
      afterWidth: parseFloat(after.width),
      rowLeft: box.left,
      nameLeft: name?.getBoundingClientRect().left ?? null,
      dotCenter: dot ? dot.getBoundingClientRect().left + dot.getBoundingClientRect().width / 2 : null,
      height: box.height,
      background: before.borderLeftColor,
    }
  }, selector)
}

async function open(width, height, theme) {
  const context = await browser.newContext({ viewport: { width, height } })
  await context.addInitScript((value) => {
    localStorage.setItem("threads-theme", value)
    localStorage.removeItem("threads-sidebar")
    localStorage.removeItem("xtrm.console.layout.v1")
  }, theme)
  const page = await context.newPage()
  const errors = []
  // A refused request names its own URL: the console text alone says "404" and leaves the reader guessing
  // which route the app asked for (the same rule the lifecycle gate follows).
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`)
  })
  page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 200)))
  page.on("pageerror", (error) => errors.push(String(error)))
  const actions = []
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url())
    const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
    if (url.pathname === "/api/activation/action" && route.request().method() === "POST") {
      const posted = JSON.parse(route.request().postData() ?? "{}")
      actions.push(posted)
      return json({ ok: true, action: posted.action, activationId: posted.activationId, data: {}, at: NOW })
    }
    if (url.pathname === "/api/sessions") return json({ sessions: [{ name: SESSION, agents, capturedAt: NOW }], capturedAt: NOW })
    if (url.pathname === "/api/activation") {
      const id = url.searchParams.get("id")
      const activation = children.find((row) => row.id === id) ?? null
      if (!activation) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "no such activation" }) })
      return json({
        paneId: "%31",
        activation,
        dispatcher: { name: "corefix", provider: "pi", sessionId: "s31", sessionFile: "/tmp/corefix.jsonl" },
        events: activationEvents,
        capturedAt: NOW,
      })
    }
    if (url.pathname === "/api/topology") return json({ windows: [], capturedAt: NOW })
    // The shell asks which host it runs on; unmocked, this route 404s and the gate reads it as a console
    // error (main rotted the same way before XTRM-1301 fixed the lifecycle gate).
    if (url.pathname === "/api/host") return json({ id: "gate-host", protocol: 0, status: "ready", sockets: [] })
    if (url.pathname !== "/api/thread") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    const meta = { session: SESSION, version: "v1", agents, capturedAt: NOW }
    if (url.searchParams.get("meta") === "1") return json(meta)
    return json({ ...meta, events, cursor: events.length, revision: "r1", hasEarlier: false, earlier: null, earlierTurns: 0 })
  })
  await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
  await page.waitForSelector('[data-testid="top-bar"]', { timeout: 30_000 })
  if (width < 768) {
    const openSidebar = page.getByRole("button", { name: "Open sidebar" })
    if (await openSidebar.count()) {
      await tap(page, openSidebar, "open sidebar")
      await page.waitForTimeout(250)
    }
  }
  await page.waitForSelector('[data-key="p:%31"]', { timeout: 30_000 })
  await page.waitForTimeout(300)
  return { context, page, errors, actions }
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
]) {
  for (const theme of ["dark", "light"]) {
    const tag = `${width}-${theme}`
    const { context, page, errors, actions } = await open(width, height, theme)
    const narrow = width < 768

    const paneKey = '[data-key="p:%31"]'
    const pane = page.locator(paneKey)
    const paneLevel = Number(await pane.getAttribute("aria-level"))
    const paneBox = await pane.boundingBox()
    const paneDot = await page.evaluate(() => {
      const row = document.querySelector('[data-key="p:%31"]')
      const dot = row.querySelector('[data-testid="sidebar-dot"], [data-testid="sidebar-dot-slot"]')
      // An idle pane row draws no dot and no empty slot in its inline activity slot (XTRM-1307): its
      // dot column is the trailing 14px where the dot would sit, at the row's content edge.
      const box = dot
        ? dot.getBoundingClientRect()
        : { left: row.querySelector('[data-testid="pane-row-activity"]').getBoundingClientRect().right - 14, width: 14 }
      return { center: box.left + box.width / 2, width: box.width }
    })
    const paneName = await page.evaluate(() => {
      const row = document.querySelector('[data-key="p:%31"]')
      const name = row.querySelector("span.truncate")
      return name.getBoundingClientRect().left
    })

    // The disclosure and the count ride the dispatcher row.
    const disclosure = pane.getByTestId("specialists-disclosure")
    check(`${tag} the dispatcher row carries the disclosure`, (await disclosure.count()) === 1)
    // Only live and blocked activations keep a row (operator ruling): the settled fixture child does not.
    const live = children.filter((c) => c.phase !== "settled" && c.phase !== "stopped")
    check(`${tag} the count is the live and blocked rows`, (await pane.getByTestId("specialists-count").textContent()).trim() === String(live.length), `${await pane.getByTestId("specialists-count").textContent()} vs ${live.length} of ${children.length}`)
    const counter = pane.getByTestId("specialists-count")
    const geometry = () => page.evaluate(() => {
      const row = document.querySelector('[data-key="p:%31"]')
      const name = row.querySelector("span.truncate").getBoundingClientRect()
      const count = row.querySelector('[data-testid="specialists-count"]')
      const box = count.getBoundingClientRect()
      const chevron = row.querySelector('[data-testid="specialists-disclosure"]').getBoundingClientRect()
      const line = row.querySelector('[data-testid="pane-row-identity"]').getBoundingClientRect()
      const style = getComputedStyle(count)
      return { afterName: box.left >= name.right - 0.6, beforeChevron: box.right <= chevron.left + 0.6, inLine: box.top >= line.top - 0.6 && box.bottom <= line.bottom + 0.6, border: style.borderTopWidth, visibility: style.visibility, x: chevron.x, nameWidth: name.width, gap: chevron.left - name.right, countWidth: box.width }
    })
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.activeElement?.blur())
    const rest = await geometry()
    check(`${tag} the plain count is hidden at rest and reserves no gap before the chevron`, rest.visibility === "hidden" && rest.afterName && rest.beforeChevron && rest.inLine && parseFloat(rest.border) === 0 && rest.gap <= 8 && rest.countWidth <= 0.6, JSON.stringify(rest))
    await pane.hover()
    const hovered = await geometry()
    check(`${tag} hovering reveals the count between the name and the chevron`, hovered.visibility === "visible" && hovered.afterName && hovered.beforeChevron && hovered.countWidth > 4 && Math.abs(hovered.nameWidth - rest.nameWidth) < 0.6, JSON.stringify({ rest, hovered }))
    await page.mouse.move(0, 0)
    await pane.focus()
    check(`${tag} keyboard focus also reveals the count`, await counter.evaluate((el) => getComputedStyle(el).visibility === "visible" && el.getBoundingClientRect().width > 4))
    // Folded by default: the chevron carries the disclosure, with the count on hover or focus (operator ruling, 2026-11-29).
    const rows = page.locator("[data-activation]")
    check(`${tag} the nest starts folded`, (await rows.count()) === 0, String(await rows.count()))
    await tap(page, disclosure, `${tag} open`)
    check(`${tag} the live and blocked children are drawn once opened`, (await rows.count()) === live.length, String(await rows.count()))

    // The pane row's anatomy (operator, 2026-12-12; density 2026-12-15): two lines, 44 px, one level below the dispatcher.
    const heights = []
    for (let index = 0; index < live.length; index += 1) heights.push((await rows.nth(index).boundingBox()).height)
    check(`${tag} every child row holds the pane row's 44px`, heights.every((value) => Math.abs(value - 44) < 0.6), JSON.stringify(heights))
    check(`${tag} a child is one aria level below its dispatcher`, Number(await rows.first().getAttribute("aria-level")) === paneLevel + 1)
    check(`${tag} the child names the runtime's words`, /specialists (running|needs reply|blocked)/.test(await rows.first().getAttribute("aria-label")))
    check(`${tag} each child row carries its activation id`, (await rows.nth(0).getAttribute("data-activation")) === children[0].id)

    // Geometry: the name starts one INDENT_REM right of the dispatcher's text, the connector on that column.
    const first = await elbow(page, "[data-activation]")
    check(`${tag} the child name starts 8px right of the dispatcher's text`, first.nameLeft - paneName - 8 < 0.6 && first.nameLeft - paneName - 8 > -0.6, `${(first.nameLeft - paneName).toFixed(1)}px`)
    const connectorX = first.rowLeft + first.left
    check(`${tag} the connector rides the dispatcher's text column`, Math.abs(connectorX - paneName) < 0.6, `${(connectorX - paneName).toFixed(1)}px`)
    const armRight = first.rowLeft + first.left + first.width
    check(`${tag} the arm keeps 4px clear of the name (R7)`, first.nameLeft - armRight >= 3.9, `${(first.nameLeft - armRight).toFixed(1)}px`)
    check(`${tag} the corner is the spec's 4px radius`, first.radius === "4px", first.radius)
    check(`${tag} the connector is a 1px hairline`, first.border === "1px", first.border)
    check(`${tag} the continuation starts at the row's half height`, Math.abs(first.afterTop - 12) < 0.6, `${first.afterTop}px`)

    // Line 1 reads name, activation id and the status slot; line 2 reads model and repository.
    const lines = await page.evaluate(() => {
      const row = document.querySelector("[data-activation]")
      const box = (node) => node.getBoundingClientRect()
      const role = row.querySelector('[data-testid="specialist-role"]')
      const name = row.querySelector('[data-testid="specialist-name"]')
      const id = row.querySelector('[data-testid="specialist-id"]')
      const activity = row.querySelector('[data-testid="specialist-row-activity"]')
      const elapsed = activity?.querySelector('[data-testid="row-elapsed"]')
      const mark = activity?.querySelector('[data-testid="sidebar-dot"]')
      const meta = row.querySelector('[data-testid="specialist-row-line2"]')
      const repo = meta?.querySelector('[data-testid="pane-row-repo"]')
      // The pane row's own role label: the size, weight and ink the activation id is measured against.
      const paneRole = document.querySelector('[data-key="p:%31"] [data-testid="pane-role"]')
      const paneRoleStyle = getComputedStyle(paneRole)
      return {
        role: role?.textContent?.trim() ?? "",
        roleLeft: role ? box(role).left : null,
        rowText: row.textContent?.replace(/\s+/g, " ").trim() ?? "",
        roleSize: paneRoleStyle.fontSize,
        roleWeight: paneRoleStyle.fontWeight,
        roleColor: paneRoleStyle.color,
        mutedColor: getComputedStyle(row.querySelector('[data-testid="specialist-row-line2"]')).color,
        idSize: getComputedStyle(id).fontSize,
        idWeight: getComputedStyle(id).fontWeight,
        idColor: getComputedStyle(id).color,
        name: name?.textContent?.trim() ?? "",
        nameLeft: box(name).left,
        nameWeight: getComputedStyle(name).fontWeight,
        id: id?.textContent?.trim() ?? "",
        idLeft: box(id).left,
        idFont: getComputedStyle(id).fontFamily,
        idTitle: id.getAttribute("title"),
        nameSize: getComputedStyle(name).fontSize,
        line2: meta?.textContent?.trim() ?? "",
        line2Top: box(meta).top,
        nameBottom: box(name).bottom,
        activityTop: !!activity && activity.parentElement === name.parentElement && activity === name.parentElement.lastElementChild,
        elapsed: elapsed?.textContent?.trim() ?? null,
        markLabel: mark?.getAttribute("aria-label") ?? null,
        activityText: activity?.textContent?.trim() ?? "",
        separator: !!meta?.querySelector('[data-testid="specialist-row-role-dot"]'),
        repoGraphic: !!repo?.querySelector("svg"),
        placeholder: row.textContent?.includes("Issue title unavailable") ?? false,
      }
    })
    // The row no longer names the role (operator, 2026-12-12): the nest is the specialist's, and the word
    // on every row of it was repetition.
    check(`${tag} the row carries no role word`, !/Specialist/.test(lines.rowText), lines.rowText.slice(0, 60))
    check(`${tag} the specialist's name opens the row`, lines.rowText.startsWith(lines.name), `${lines.rowText.slice(0, 30)} / ${lines.name}`)
    // The sidebar's primary label reads at the chat body's own size (operator, 2026-12-15; `text-row`).
    check(`${tag} the name is the chat body's text size (14px)`, lines.nameSize === "14px", lines.nameSize)
    check(`${tag} the activation id follows the name`, lines.idLeft >= lines.nameLeft && /^act:[0-9a-f]{8}$/.test(lines.id), lines.id)
    check(`${tag} the activation id is set in mono`, /mono|Menlo|Consolas/i.test(lines.idFont), lines.idFont)
    // The activation id is subordinate to the name and uses the existing muted metadata ink.
    check(`${tag} the activation id is smaller than the primary label`, parseFloat(lines.idSize) < parseFloat(lines.nameSize), `${lines.idSize} vs ${lines.nameSize}`)
    check(`${tag} the activation id is the role's weight`, lines.idWeight === lines.roleWeight, `${lines.idWeight} vs ${lines.roleWeight}`)
    check(`${tag} the activation id uses muted metadata ink`, lines.idColor === lines.mutedColor, `${lines.idColor} vs ${lines.mutedColor}`)
    check(`${tag} the whole id is in the tooltip`, lines.idTitle === children[0].id, lines.idTitle ?? "null")
    check(`${tag} the specialist name and activation id use regular weight`, lines.nameWeight === "400" && lines.idWeight === "400", `${lines.nameWeight} / ${lines.idWeight}`)
    check(`${tag} the status slot is the trailing identity slot with a compact mark and tooltip`, lines.activityTop && lines.markLabel === "Needs you", `${lines.activityTop} / ${lines.markLabel}`)
    check(`${tag} the status slot carries real elapsed duration, not a status word`, lines.elapsed !== null && /^\d+[smh]/.test(lines.elapsed) && lines.activityText === lines.elapsed, `${lines.elapsed} / ${lines.activityText}`)
    check(`${tag} the metadata separates model and repository with a middle dot and no folder glyph`, lines.separator && !lines.repoGraphic, `${lines.separator} / ${lines.repoGraphic}`)
    check(`${tag} no issue-title placeholder is drawn`, !lines.placeholder)
    check(
      `${tag} the second line carries the model and the repository`,
      lines.line2.includes("claude-sonnet-4-5") && lines.line2.includes("core-sp-executor-core-2829"),
      lines.line2,
    )
    check(`${tag} the second line sits under the first`, lines.line2Top >= lines.nameBottom - 0.5, `${lines.line2Top} vs ${lines.nameBottom}`)

    // The dot column is the pane's own.
    check(`${tag} the child's dot sits in the pane's dot column`, Math.abs(first.dotCenter - paneDot.center) < 0.6, `${(first.dotCenter - paneDot.center).toFixed(1)}px`)

    // The settled fixture child has no row at all (operator ruling): live and blocked only.
    check(`${tag} a settled activation keeps no row`, (await page.locator(`[data-activation="${children[2].id}"]`).count()) === 0)

    // Fold and unfold from the chevron.
    await tap(page, disclosure, `${tag} fold`)
    check(`${tag} the chevron folds the nest`, (await rows.count()) === 0, String(await rows.count()))
    check(`${tag} the count stays while folded`, (await pane.getByTestId("specialists-count").textContent()).trim() === String(live.length))
    await tap(page, disclosure, `${tag} unfold`)
    check(`${tag} the chevron unfolds it again`, (await rows.count()) === live.length, String(await rows.count()))

    // The row menu (operator, 2026-12-12, §5.8): open, copy, the controls the state allows, Stop last.
    const openRowMenu = async (index) => {
      await rows.nth(index).click({ button: "right" })
      await page.waitForSelector('[role="menuitem"]', { timeout: 10_000 })
      return page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent?.trim() ?? ""))
    }
    const closeRowMenu = async () => {
      await page.keyboard.press("Escape")
      await page.waitForTimeout(200)
    }
    const blockedMenu = await openRowMenu(0)
    check(`${tag} the row menu opens on an activation`, blockedMenu[0]?.startsWith("Open activation"), JSON.stringify(blockedMenu))
    check(`${tag} the menu copies the whole activation id`, blockedMenu[1]?.includes(children[0].id), JSON.stringify(blockedMenu))
    check(`${tag} a blocked row offers Reply to the ask`, blockedMenu.some((label) => label.startsWith("Reply to the ask")), JSON.stringify(blockedMenu))
    check(`${tag} the danger item is Stop and it is last`, blockedMenu.at(-1)?.startsWith("Stop activation"), JSON.stringify(blockedMenu))
    await closeRowMenu()
    const runningMenu = await openRowMenu(1)
    check(`${tag} a running row offers Stop alone`, runningMenu.some((label) => label.startsWith("Stop activation")) && !runningMenu.some((label) => label.startsWith("Reply to the ask")), JSON.stringify(runningMenu))
    page.once("dialog", (dialog) => void dialog.accept())
    await page.getByRole("menuitem", { name: /Stop activation/ }).click()
    await page.waitForTimeout(300)
    const menuStop = actions.at(-1)
    check(
      `${tag} the menu's Stop posts the stop verb for that activation`,
      menuStop?.action === "stop" && menuStop?.activationId === children[1].id && menuStop?.reason === "stopped from the viewer",
      JSON.stringify(menuStop),
    )

    // Keyboard: from the dispatcher into the nest, Enter opens read-only, Back returns.
    await pane.focus()
    await page.keyboard.press("ArrowDown")
    const focusedChild = await page.evaluate(() => document.activeElement?.getAttribute("data-activation") ?? null)
    check(`${tag} ArrowDown walks into the nest`, focusedChild === children[0].id, String(focusedChild))
    await page.keyboard.press("Enter")
    await page.waitForSelector('[data-testid="activation-view"]', { timeout: 15_000 })
    // At 390 the sidebar is an overlay over the thread: close it to read the activation, reopen it after.
    if (narrow) {
      await page.keyboard.press("Escape")
      await page.waitForTimeout(300)
    }
    await page.getByTestId("activation-head").waitFor({ state: "visible" })
    const head = await page.getByTestId("activation-head").innerText()
    check(`${tag} Enter opens the activation`, head === "pr-reviewer act:b6f7e7e6", head)
    check(`${tag} the activation uses the shared transcript scroller`, (await page.getByTestId("activation-transcript").locator('[data-slot="message-scroller-viewport"]').count()) === 1)
    await page.getByTestId("activation-view").getByRole("tab", { name: "All events" }).click()
    check(`${tag} raw activation records remain available`, (await page.getByTestId("activation-transcript").getAttribute("data-view")) === "events")
    await page.getByTestId("activation-view").getByRole("tab", { name: "Channel" }).click()
    // Actions (§9.1): the blocked child answers, and the row's own id travels with the verb.
    check(`${tag} the blocked activation shows its actions`, (await page.getByTestId("activation-actions").count()) === 1)
    const ask = await page.getByTestId("activation-ask").innerText().catch(() => "")
    check(`${tag} the ask is shown before it is answered`, ask.startsWith("Which base"), ask.slice(0, 40))
    const send = page.getByTestId("activation-send")
    check(`${tag} Send waits for an answer`, await send.isDisabled())
    await page.getByTestId("activation-answer").fill("origin/main")
    check(`${tag} Send enables once answered`, await send.isEnabled())
    await tap(page, send, `${tag} send answer`)
    await page.waitForTimeout(250)
    const reply = actions.at(-1)
    check(
      `${tag} reply carries the verb, the ask and the text`,
      reply?.action === "reply" && reply?.messageId === "msg:612982c6-5b7" && reply?.body === "origin/main",
      JSON.stringify(reply),
    )
    page.once("dialog", (dialog) => void dialog.accept())
    await tap(page, page.getByTestId("activation-stop"), `${tag} stop`)
    await page.waitForTimeout(250)
    const stop = actions.at(-1)
    check(`${tag} Stop posts the stop verb for this activation`, stop?.action === "stop" && stop?.activationId === children[0].id, JSON.stringify(stop))
    if (shots) await page.screenshot({ path: `${shots}/specialists-${tag}.png`, fullPage: false })
    const back = page.getByRole("button", { name: /Back/ })
    await back.evaluate((element) => element.click())
    await page.waitForTimeout(250)
    check(`${tag} Back returns to the thread`, (await page.getByTestId("activation-view").count()) === 0)
    const presenceLine = page.locator("[data-presence-line]")
    await presenceLine.waitFor({ state: "visible" })
    const presenceLineText = (await presenceLine.innerText()).replace(/\s+/g, " ")
    check(
      `${tag} idle dispatcher exposes the live specialist only, never the blocked escalation`,
      /corefix.*executor.*act:9a61d0c4/.test(presenceLineText) && !/pr-reviewer|needs you|attention/i.test(presenceLineText),
      presenceLineText,
    )
    await tap(page, presenceLine, `${tag} open specialist presence`)
    check(
      `${tag} a blocked specialist escalation never surfaces in the presence list`,
      (await page.locator(`[data-presence-specialist][data-presence-activation-id="${children[0].id}"]`).count()) === 0,
    )
    const presenceRow = page.locator(`[data-presence-specialist][data-presence-activation-id="${children[1].id}"]`)
    await presenceRow.waitFor({ state: "visible" })
    check(`${tag} presence names dispatcher, specialist and short id`, /corefix.*executor.*act:9a61d0c4/.test((await presenceRow.innerText()).replace(/\s+/g, " ")))
    await tap(page, presenceRow, `${tag} preview specialist activity in the popup`)
    const specialistDetail = page.getByTestId("presence-specialist-detail")
    await specialistDetail.waitFor({ state: "visible" })
    const specialistActivity = page.getByTestId("presence-specialist-activity")
    await specialistActivity.waitFor({ state: "visible" })
    const activityText = (await specialistActivity.innerText()).replace(/\s+/g, " ")
    check(`${tag} specialist popup previews its tools instead of opening the chat`, (await page.getByTestId("activation-view").count()) === 0 && /Read.*README\.md/.test(activityText), activityText.slice(0, 160))
    await tap(page, page.getByTestId("presence-specialist-open"), `${tag} open activation explicitly from the preview`)
    await page.getByTestId("activation-head").waitFor({ state: "visible" })
    check(`${tag} the explicit preview action opens the same activation as the sidebar`, (await page.getByTestId("activation-view").getAttribute("data-activation")) === children[1].id)
    await page.getByRole("button", { name: /Back/ }).click()
    await page.waitForTimeout(250)
    check(`${tag} a blocked specialist escalation is not an operator request above the composer`, (await page.getByTestId("operator-requests").count()) === 0)
    if (narrow) {
      const reopen = page.getByRole("button", { name: "Open sidebar" })
      if (await reopen.count()) {
        await tap(page, reopen, `${tag} reopen sidebar`)
        await page.waitForTimeout(250)
      }
    }

    // Nothing spills.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    check(`${tag} no page overflow`, overflow <= 0, String(overflow))
    check(`${tag} no console errors`, errors.length === 0, errors.slice(0, 2).join(" | "))

    await context.close()
    void narrow
    void paneBox
  }
}

await browser.close()
await server.close()

const failed = results.filter((row) => !row.ok)
for (const row of results) if (!row.ok) console.error(`FAIL ${row.name} ${row.detail}`)
console.log(`specialists-check: ${results.length - failed.length}/${results.length} checks pass`)
process.exit(failed.length ? 1 : 0)
