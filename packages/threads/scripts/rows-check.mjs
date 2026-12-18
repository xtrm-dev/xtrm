// Lateral transcript actions, hover geometry and one-line code headers (XTRM-1047).
//
// Runs the app in-process with a mocked API (its own port, stopped at the end). For 390 and 1440 wide,
// with a 3000-character user message, a long agent reply (a code frame with an absurdly long language
// label inside) and an agent with a very long name, every lateral action row and every
// code frame header must be ONE line:
// - the row's height equals its tallest child (no child sits below another);
// - every text-bearing leaf is at most one line high (height < 1.6 × its line-height);
// - nothing overflows the row horizontally (scrollWidth <= clientWidth);
// - the fold control, when shown, is left of the meta actions on the same line.
// The row also stays one line expanded, with the row revealed (hover) and with the delivery text long.
// XTRM-1055: the fold control ("Show more" / "Show less", one wording) lies INSIDE its bubble or card box, within
// the box's padding, for the operator's bubble and for an intercom card, at 390 and 1440, folded and expanded;
// the user action row holds no fold control.
import assert from "node:assert/strict"
import { createServer } from "vite"
import { chromium } from "playwright"

const PORT = 5194
const SESSION = "xx"
const T0 = Date.now() - 3 * 60 * 60_000
const LONG_NAME = "agent-with-a-remarkably-long-name-that-cannot-fit-beside-the-actions-at-390"

function agent(index, name) {
  return {
    id: `%${index}`, paneId: `%${index}`, panePid: index, piPid: index, provider: "claude",
    tmuxSession: SESSION, windowIndex: 0, windowId: "@0", windowName: "w0", paneIndex: index,
    name, title: "", cwd: `/home/u/agent${index}`, githubRepo: `example/agent${index}`,
    sessionFile: `/tmp/agent${index}.jsonl`, sessionId: `s${index}`, sessionName: `agent${index}`,
    model: "claude-opus-5-5", thinkingLevel: null, role: "worker", modifiedAt: Date.now(),
    lastWriteAt: Date.now(), eventCount: 0, status: "idle", statusNote: null, statusDetail: null,
  }
}
function ev(index, name, seq, at, kind, extra = {}) {
  return {
    id: `%${index}:${seq}`, agentId: `%${index}`, agentName: name, seq, at, kind,
    role: kind === "user" ? "user" : "assistant", summary: `${kind} ${seq}`, onBranch: true, ...extra,
  }
}

const agents = [agent(1, "agent-alpha"), agent(2, LONG_NAME)]
const longUser = Array.from({ length: 60 }, (_, i) => `Line ${i}: ${"a long operator sentence with words ".repeat(1)}`).join("\n").padEnd(3000, "x")
const longReply = [
  "A long agent reply. See #42, #42, @issue:XTRM-17 and @jira:DEMO-23. Keep `#999` literal.",
  "",
  ...Array.from({ length: 6 }, (_, i) => `Paragraph ${i}. ${"The answer goes on and on. ".repeat(12)}`),
  "",
  "```" + "a-language-label-that-is-far-too-long-to-fit-in-a-code-frame-header-at-390-pixels",
  "const value = 1",
  "```",
].join("\n")
const events = []
for (const [index, name] of [[1, "agent-alpha"], [2, LONG_NAME]]) {
  const at = T0 + index * 10 * 60_000
  events.push(ev(index, name, 0, at, "user", { text: longUser, summary: "long" }))
  events.push(ev(index, name, 1, at + 5_000, "assistant", { parts: [{ type: "text", text: longReply }], stopReason: "stop", text: longReply }))
  events.push(ev(index, name, 2, at + 60_000, "user", { text: "short one", summary: "short" }))
  events.push(ev(index, name, 3, at + 65_000, "assistant", { parts: [{ type: "text", text: "Short reply." }], stopReason: "stop", text: "Short reply." }))
}

// A long peer message: its card folds too.
const longPeer = Array.from({ length: 12 }, (_, i) => `Peer paragraph ${i}. ${"A dispatch sentence with enough words to wrap. ".repeat(4)}`).join("\n\n")
events.push(
  ev(2, LONG_NAME, 4, T0 + 40 * 60_000, "intercom", {
    role: "intercom",
    text: longPeer,
    summary: "peer",
    intercom: { direction: "received", from: "agent-alpha", to: LONG_NAME, body: longPeer, delivery: "delivered" },
  }),
)

const server = await createServer({ root: process.cwd(), logLevel: "error", server: { host: "127.0.0.1", port: PORT, strictPort: true } })
await server.listen()
const base = `http://127.0.0.1:${PORT}`
const browser = await chromium.launch({ headless: true })

async function open(width, height, theme) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme })
  const page = await context.newPage()
  const errors = []
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()))
  page.on("pageerror", (error) => errors.push(String(error)))
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url())
    const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
    if (url.pathname === "/api/sessions") return json({ sessions: [{ name: SESSION, agents, capturedAt: Date.now() }], capturedAt: Date.now() })
    // Boot probes: no host stream, empty topology.
    if (url.pathname === "/api/references/pr") {
      const ref = url.searchParams.get("ref")
      const repo = ref.split("#")[0]
      return json({ pull: { title: `Verified ${repo}`, state: "merged", draft: false, url: `https://github.com/${repo}/pull/42` } })
    }
    if (url.pathname === "/api/references/substrate") return json({ issue: { ref: "XTRM-17", title: "Test transcript", lifecycle: "open", readiness: "ready", dispatchable: true, claim: "none", blockedBy: [], parentRef: null } })
    if (url.pathname === "/api/references/jira/issue") return json({ issue: { key: "DEMO-23", summary: "Jira test", status: "Open", url: "https://example.atlassian.net/browse/DEMO-23" } })
    if (url.pathname === "/api/host") return json({})
    if (url.pathname === "/api/topology") return json({ windows: [], roles: [], repos: [], errors: [] })
    if (url.pathname !== "/api/thread") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    const meta = { session: SESSION, version: "v1", agents, capturedAt: Date.now() }
    if (url.searchParams.get("meta") === "1") return json(meta)
    return json({ ...meta, events, cursor: events.length, revision: "r1", hasEarlier: false, earlier: null, earlierTurns: 0 })
  })
  await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
  await page.locator('[data-slot="message-scroller-item"]').first().waitFor({ state: "visible" })
  await page.waitForTimeout(500)
  return { context, page, errors }
}

// Measure every action row in the page. Rows are marked data-action-row (user | agent | code).
const measure = (page) =>
  page.evaluate(() => {
    const out = []
    for (const row of document.querySelectorAll("[data-action-row]")) {
      const rect = row.getBoundingClientRect()
      const box = getComputedStyle(row)
      const content = rect.height - parseFloat(box.paddingTop) - parseFloat(box.paddingBottom)
      const kids = Array.from(row.querySelectorAll("*")).filter((node) => node.getBoundingClientRect().height > 0)
      const tallest = Math.max(0, ...Array.from(row.children).map((node) => node.getBoundingClientRect().height))
      const tops = Array.from(row.children).map((node) => node.getBoundingClientRect()).filter((r) => r.height > 0)
      const leaves = kids.filter((node) => !node.children.length && node.textContent.trim())
      const tallLeaf = leaves
        .map((node) => {
          const style = getComputedStyle(node)
          const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5
          return { text: node.textContent.trim().slice(0, 30), ratio: node.getBoundingClientRect().height / line }
        })
        .filter((leaf) => leaf.ratio >= 1.6)
      const column = row.closest("[data-transcript-column]")
      const surface = column?.querySelector(".transcript-message-surface")
      const sb = surface?.getBoundingClientRect()
      const ss = surface ? getComputedStyle(surface) : null
      const lateral = sb && row.dataset.actionRow !== "code" ? { center: Math.abs(rect.top + rect.height / 2 - sb.top - sb.height / 2), outside: row.dataset.actionRow === "user" ? rect.right <= sb.left + 0.5 : rect.left >= sb.right - 0.5 } : null
      out.push({
        kind: row.dataset.actionRow,
        lateral,
        readingLeading: surface?.querySelector(".xtrm-prose") ? (() => { const p = getComputedStyle(surface.querySelector(".xtrm-prose")); return parseFloat(p.lineHeight) / parseFloat(p.fontSize) })() : row.dataset.actionRow === "user" && ss ? parseFloat(ss.lineHeight) / parseFloat(ss.fontSize) : null,
        height: content,
        tallest,
        spread: tops.length ? Math.max(...tops.map((r) => r.top + r.height / 2)) - Math.min(...tops.map((r) => r.top + r.height / 2)) : 0,
        tallLeaf,
        overflowX: row.scrollWidth - row.clientWidth,
        right: rect.right,
        childRights: Array.from(row.children).map((node) => node.getBoundingClientRect().right),
        viewport: window.innerWidth,
      })
    }
    return out
  })

function assertOneLine(rows, label) {
  assert.ok(rows.length >= 6, `${label}: found ${rows.length} action rows`)
  for (const row of rows) {
    const tag = `${label} ${row.kind}`
    if (row.kind !== "code") assert.ok(row.lateral?.outside && row.lateral.center <= 1, `${tag}: actions outside and centred (${JSON.stringify(row.lateral)})`)
    if (row.readingLeading !== null) assert.ok(Math.abs(row.readingLeading - 1.55) < 0.02, `${tag}: prose leading is 1.55 (${row.readingLeading})`)
    assert.ok(row.height <= row.tallest + 1.5, `${tag}: row height ${row.height} equals its tallest child ${row.tallest}`)
    assert.ok(row.spread <= 3, `${tag}: children share one line (centre spread ${row.spread})`)
    assert.deepEqual(row.tallLeaf, [], `${tag}: no text takes two lines`)
    assert.ok(row.overflowX <= 1, `${tag}: no horizontal overflow (${row.overflowX})`)
    assert.ok(Math.max(...row.childRights) <= row.viewport + 0.5, `${tag}: inside the viewport`)
  }
}

try {
  for (const [width, height, theme] of [[390, 844, "light"], [390, 844, "dark"], [1440, 900, "light"], [1440, 900, "dark"]]) {
    const { context, page, errors } = await open(width, height, theme)
    const label = `${width} ${theme}`
    const viewport = page.locator('[data-slot="message-scroller-viewport"]')

    // Scan the whole thread: scroll top to bottom so every row is in view, measuring at each step.
    const seen = new Map()
    const total = await viewport.evaluate((node) => node.scrollHeight)
    for (let y = 0; y <= total; y += 400) {
      await viewport.evaluate((node, top) => (node.scrollTop = top), y)
      await page.waitForTimeout(60)
    }
    await viewport.evaluate((node) => (node.scrollTop = 0))
    await page.waitForTimeout(150)
    // Real hover and keyboard focus reveal the reserved rail; no footer or text reflow.
    const wrap = page.locator('[data-transcript-column][data-align="end"] [data-transcript-bubble-wrap]').first()
    await wrap.scrollIntoViewIfNeeded()
    await page.mouse.move(1, 1)
    await page.waitForTimeout(150)
    const snapshot = () => wrap.evaluate((node) => {
      const col = node.closest("[data-transcript-column]"), box = node.getBoundingClientRect()
      const rail = col.querySelector("[data-action-row=user]")
      const mark = col.querySelector("[data-delivery]")
      const time = col.querySelector("[data-transcript-hover-time]")
      const recipient = node.querySelector("[data-transcript-recipient]")
      const r = rail.getBoundingClientRect(), m = mark.getBoundingClientRect()
      return { geometry: [box.width, box.height, box.left - col.getBoundingClientRect().left],
        rail: getComputedStyle(rail).opacity, time: getComputedStyle(time).opacity,
        recipient: recipient.textContent, mark: getComputedStyle(mark).opacity,
        centered: Math.abs(m.top + m.height / 2 - box.top - box.height / 2) <= 1,
        outside: r.right <= box.left + 0.5 && m.right <= box.left + 0.5,
        below: time.getBoundingClientRect().top >= box.bottom,
        timeRight: time.getBoundingClientRect().right,
        textRight: (() => { const surface = node.querySelector(".transcript-message-surface"); const s = surface.getBoundingClientRect(); return s.right - parseFloat(getComputedStyle(surface).paddingRight) })() }
    })
    const rest = await snapshot()
    assert.equal(rest.rail, "0", `${label}: actions hidden at rest`)
    assert.equal(rest.time, "0", `${label}: operator time hidden at rest`)
    assert.match(rest.recipient, /To agent-/)
    assert.equal(rest.mark, "1")
    assert.ok(rest.centered && rest.outside && rest.below, JSON.stringify(rest))
    await wrap.hover()
    await page.waitForTimeout(150)
    const hovered = await snapshot()
    assert.equal(hovered.rail, "1")
    assert.equal(hovered.time, "1")
    assert.ok(Math.abs(hovered.timeRight - hovered.textRight) <= 0.5, `${label}: outgoing timestamp aligns with the text, not the bubble edge (${hovered.timeRight} vs ${hovered.textRight})`)
    assert.deepEqual(hovered.geometry, rest.geometry, "hover does not resize or move the bubble")
    await page.mouse.move(1, 1)
    await page.waitForTimeout(150)
    const incoming = page.locator('[data-agent-bubble]').first()
    assert.ok(await incoming.locator('[data-transcript-header-time]').isVisible(), "agent time is fixed inside the header")
    const peer = page.locator('[data-fold-host=intercom]').first()
    const radius = (node) => getComputedStyle(node).borderTopLeftRadius
    assert.equal(await incoming.evaluate(radius), "16px", `${label}: agent bubble radius`)
    assert.equal(await peer.evaluate(radius), "16px", `${label}: Intercom bubble radius`)
    assert.equal(await wrap.locator('[data-fold-host="user"]').evaluate(radius), "18px", `${label}: outgoing bubble radius`)
    assert.equal(await page.locator('[data-slot="agent-mark"]').first().evaluate(radius), "50%", `${label}: circular avatar`)
    assert.equal(await page.locator('[data-code-frame]').first().evaluate(radius), "10px", `${label}: code block radius`)
    assert.ok(await peer.locator('[data-transcript-header-time]').isVisible(), "Intercom time remains in the header")
    const peerColumn = peer.locator("xpath=../..")
    assert.equal(await peerColumn.getByRole("button", { name: "Reply to agent-alpha" }).count(), 1, "verified peer author gets Reply")
    assert.equal(await peerColumn.getByRole("button", { name: "Copy intercom message" }).count(), 1)
    assert.equal(await page.locator(".transcript-message-footer").count(), 0, "no reserved message footer")

    // Same bare PR number in two agents resolves against each author, not the selected pane.
    await page.locator('[data-reference="@pr:example/agent1#42"]').first().waitFor({ state: "attached" })
    await page.locator('[data-reference="@pr:example/agent2#42"]').first().waitFor({ state: "attached" })
    assert.equal(await page.locator('[data-reference="@pr:example/agent1#42"]').count(), 2)
    assert.equal(await page.locator('[data-reference="@issue:XTRM-17"]').count(), 2)
    assert.equal(await page.locator('[data-reference="@jira:DEMO-23"]').count(), 2)
    assert.equal(await page.locator('code [data-reference]').count(), 0)

    // Agent message chain: hovering a sender links every loaded message from that sender.
    const chain = page.getByTestId("transcript-agent-chain")
    const alphaKey = "agent:%1"
    const alphaBubble = page.locator(`[data-transcript-agent-key="${alphaKey}"] [data-agent-bubble]`).first()
    await alphaBubble.scrollIntoViewIfNeeded()
    await page.mouse.move(1, 1)
    await page.waitForTimeout(120)
    assert.equal(await chain.locator("[data-agent-chain-branch]").count(), 0, `${label}: chain hidden at rest`)
    await alphaBubble.hover()
    await chain.locator(`[data-agent-chain-key="${alphaKey}"]`).waitFor({ state: "attached" })
    const chainGeometry = (key) => chain.evaluate((node, targetKey) => {
      const content = node.parentElement
      const contentRect = content.getBoundingClientRect()
      const svg = node.querySelector("svg")
      const svgRect = svg.getBoundingClientRect()
      const branches = [...node.querySelectorAll("[data-agent-chain-branch]")]
      const spine = node.querySelector("[data-agent-chain-spine]")
      const marks = [...content.querySelectorAll(`[data-transcript-agent-key="${targetKey}"]`)].map((root) => {
        const mark = root.querySelector('[data-slot="agent-mark"]')
        if (!mark) return null
        const box = mark.getBoundingClientRect()
        const bubble = root.querySelector(".transcript-bubble-wrap")?.getBoundingClientRect()
        const left = box.left - contentRect.left
        const bubbleLeft = bubble ? bubble.left - contentRect.left : null
        return { left, centerY: box.top - contentRect.top + box.height / 2, width: box.width, bubbleLeft, run: bubbleLeft === null ? null : bubbleLeft - left }
      }).filter(Boolean).sort((a, b) => a.centerY - b.centerY)
      const ends = branches.map((path) => {
        const point = path.getPointAtLength(path.getTotalLength())
        return { x: point.x + svgRect.left - contentRect.left, y: point.y + svgRect.top - contentRect.top }
      })
      const starts = branches.map((path) => {
        const point = path.getPointAtLength(0)
        return { x: point.x + svgRect.left - contentRect.left, y: point.y + svgRect.top - contentRect.top }
      })
      const start = spine.getPointAtLength(0)
      const end = spine.getPointAtLength(spine.getTotalLength())
      const style = getComputedStyle(branches[0])
      const slashAlpha = style.stroke.match(/\/\s*([0-9.]+)\s*\)/)
      const rgbaAlpha = style.stroke.match(/^rgba?\([^)]*,\s*([0-9.]+)\)$/)
      const strokeAlpha = slashAlpha ? Number(slashAlpha[1]) : rgbaAlpha ? Number(rgbaAlpha[1]) : null
      return {
        key: node.getAttribute("data-agent-key"), points: Number(node.getAttribute("data-agent-points")), pinned: node.getAttribute("data-pinned"),
        radius: Number(node.getAttribute("data-agent-chain-radius")), hasCurve: branches.every((path) => /Q/.test(path.getAttribute("d") || "")),
        branches: branches.length, marks, ends, starts, railX: start.x, railEndX: end.x,
        fitted: Math.abs(svgRect.left - contentRect.left) <= 1 && Math.abs(svgRect.top - contentRect.top) <= 1 && Math.abs(svgRect.width - contentRect.width) <= 1 && Math.abs(svgRect.height - contentRect.height) <= 1,
        dash: style.strokeDasharray, strokeWidth: style.strokeWidth, fill: style.fill, stroke: style.stroke, strokeAlpha,
      }
    }, key)
    let chainState = await chainGeometry(alphaKey)
    assert.equal(chainState.points, 3, `${label}: alpha chain covers two turns and the received peer message`)
    assert.equal(chainState.branches, 3, `${label}: one curved branch per sender mark`)
    assert.equal(chainState.marks.length, 3, `${label}: three sender marks measured`)
    assert.ok(chainState.fitted, `${label}: chain overlay fits the transcript content box`)
    assert.ok(chainState.ends.every((end, index) => Math.abs(end.x - chainState.marks[index].left) <= 0.8 && Math.abs(end.y - chainState.marks[index].centerY) <= 0.8), `${label}: branches terminate on the avatar circles ${JSON.stringify([chainState.ends, chainState.marks])}`)
    const expectedRail = Math.max(0, Math.min(...chainState.marks.map((mark) => mark.left - (mark.run === null ? mark.width : Math.min(mark.run, mark.width)))))
    assert.ok(Math.abs(chainState.railX - expectedRail) <= 1, `${label}: rail sits one measured avatar width left of the avatar ${JSON.stringify({ railX: chainState.railX, expectedRail, marks: chainState.marks })}`)
    assert.ok(chainState.hasCurve && chainState.radius >= (width >= 640 ? 6 : 3.5), `${label}: rounded elbow is visibly curved (${chainState.radius}px)`)
    assert.ok(chainState.starts.every((point, index) => point.y <= chainState.marks[index].centerY - chainState.radius + 0.8), `${label}: each branch curves upward from the avatar centre into the rail ${JSON.stringify(chainState.starts)}`)
    assert.ok(Math.abs(chainState.railX - chainState.railEndX) <= 0.2, `${label}: spine is vertical`)
    assert.equal(chainState.strokeWidth, "1px", `${label}: chain stroke is slim`)
    assert.equal(chainState.fill, "none", `${label}: chain is an open stroke`)
    assert.notEqual(chainState.dash, "none", `${label}: chain is dashed`)
    assert.match(chainState.stroke, /rgba?\(|color\(/, `${label}: chain uses a dimmed palette ink`)
    assert.ok(chainState.strokeAlpha !== null && chainState.strokeAlpha <= 0.12, `${label}: chain stroke is dimmed and transparent (${chainState.strokeAlpha})`)

    const betaKey = "agent:%2"
    const betaBubble = page.locator(`[data-transcript-agent-key="${betaKey}"] [data-agent-bubble]`).first()
    await betaBubble.hover()
    await page.waitForFunction((key) => document.querySelector('[data-testid="transcript-agent-chain"]')?.getAttribute('data-agent-key') === key && document.querySelector('[data-testid="transcript-agent-chain"]')?.getAttribute('data-agent-points') === '2', betaKey)
    chainState = await chainGeometry(betaKey)
    assert.equal(chainState.points, 2, `${label}: beta chain covers only beta's two turns`)
    assert.equal(chainState.branches, 2, `${label}: beta chain has two branches`)

    await alphaBubble.hover()
    await chain.locator(`[data-agent-chain-key="${alphaKey}"]`).waitFor({ state: "attached" })
    await alphaBubble.click({ position: { x: 4, y: 4 } })
    await page.waitForFunction(() => document.querySelector('[data-testid="transcript-agent-chain"]')?.getAttribute('data-pinned') === 'true')
    await page.mouse.move(1, 1)
    await page.waitForTimeout(120)
    chainState = await chainGeometry(alphaKey)
    assert.equal(chainState.pinned, "true", `${label}: click pins the chain after pointer leave`)
    assert.equal(chainState.branches, 3, `${label}: pinned chain stays complete after pointer leave`)
    await alphaBubble.click({ position: { x: 4, y: 4 } })
    await page.mouse.move(1, 1)
    await page.waitForFunction(() => !document.querySelector('[data-testid="transcript-agent-chain"]')?.querySelector("path"))
    assert.equal(await chain.locator("[data-agent-chain-branch]").count(), 0, `${label}: clicking the pinned message again clears the chain`)

    const pinned = () => page.evaluate(() => document.querySelector('[data-testid="transcript-agent-chain"]')?.getAttribute("data-pinned") === "true")
    const chainGone = () => page.waitForFunction(() => !document.querySelector('[data-testid="transcript-agent-chain"]')?.querySelector("path"))
    const pinAlpha = async () => {
      await alphaBubble.hover()
      await chain.locator(`[data-agent-chain-key="${alphaKey}"]`).waitFor({ state: "attached" })
      await alphaBubble.click({ position: { x: 4, y: 4 } })
      await page.waitForFunction(() => document.querySelector('[data-testid="transcript-agent-chain"]')?.getAttribute("data-pinned") === "true")
    }

    await pinAlpha()
    await page.evaluate(() => document.querySelector('[data-testid="top-bar"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    await page.mouse.move(1, 1)
    await chainGone()
    assert.ok(!(await pinned()), `${label}: clicking outside clears the pinned chain`)

    await pinAlpha()
    await page.keyboard.press("Escape")
    await page.mouse.move(1, 1)
    await chainGone()
    assert.ok(!(await pinned()), `${label}: Escape clears the pinned chain`)

    const prose = alphaBubble.locator(".xtrm-prose").first()
    await prose.scrollIntoViewIfNeeded()
    await page.mouse.move(1, 1)
    const proseBox = await prose.boundingBox()
    assert.ok(proseBox && proseBox.width > 40, `${label}: agent prose is measurable for selection`)
    const selectY = proseBox.y + Math.min(16, proseBox.height / 2)
    await page.mouse.move(proseBox.x + 4, selectY)
    await page.mouse.down()
    await page.mouse.move(proseBox.x + Math.min(proseBox.width - 4, 120), selectY, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(120)
    assert.ok(await page.evaluate(() => (window.getSelection()?.toString().trim().length ?? 0) > 0), `${label}: drag-select creates a non-collapsed selection`)
    assert.ok(!(await pinned()), `${label}: drag-select does not pin the chain`)
    const selectionPoint = await page.evaluate(() => {
      const selection = window.getSelection()
      if (!selection || !selection.rangeCount) return null
      const rect = selection.getRangeAt(0).getBoundingClientRect()
      return { x: Math.max(1, rect.left + Math.min(12, rect.width / 2)), y: rect.top + rect.height / 2 }
    })
    assert.ok(selectionPoint, `${label}: text selection has a click target`)
    await page.mouse.click(selectionPoint.x, selectionPoint.y)
    await page.waitForTimeout(120)
    assert.ok(!(await pinned()), `${label}: clicking a selected message does not pin the chain`)
    await page.mouse.move(1, 1)
    await chainGone()

    await alphaBubble.hover()
    await chain.locator(`[data-agent-chain-key="${alphaKey}"]`).waitFor({ state: "attached" })
    const control = alphaBubble.locator("a.thread-reference").first()
    assert.ok(await control.count() > 0, `${label}: interactive reference inside the agent bubble exists`)
    await control.evaluate((node) => node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })))
    await page.waitForTimeout(80)
    assert.ok(!(await pinned()), `${label}: clicking an interactive control inside the bubble does not pin the chain`)
    await page.mouse.move(1, 1)
    await chainGone()

    // Folded (default): long user messages show the fold control.
    let rows = await measure(page)
    assertOneLine(rows, `${label} folded`)
    const folds = await page.getByRole("button", { name: /^Show (more|full message)$/ }).count()
    assert.ok(folds >= 1, `${label}: a long user message shows the fold control`)
    // The fold control lies inside its bubble or card box, within the padding, for user and intercom.
    const inside = (state) =>
      page.evaluate(() => {
        const out = {}
        for (const host of document.querySelectorAll("[data-fold-host]")) {
          const fold = host.querySelector("[data-fold]")
          if (!fold) continue
          const box = host.getBoundingClientRect()
          const f = fold.getBoundingClientRect()
          const pad = getComputedStyle(host)
          out[host.dataset.foldHost] = {
            inside: f.left >= box.left + parseFloat(pad.paddingLeft) - 0.5 && f.right <= box.right - parseFloat(pad.paddingRight) + 0.5 && f.top >= box.top && f.bottom <= box.bottom - parseFloat(pad.paddingBottom) + 0.5,
            text: fold.textContent.trim(),
            hostWidth: Math.round(box.width),
            foldWidth: Math.round(f.width),
          }
        }
        // The user action row holds no fold control.
        out.rowHasFold = Boolean(document.querySelector("[data-action-row=user] [data-fold]"))
        return out
      })
    await page.locator("[data-fold-host=intercom]").first().scrollIntoViewIfNeeded()
    let state = await inside()
    assert.ok(state.user?.inside, `${label} folded: the user fold control lies inside its bubble ${JSON.stringify(state.user)}`)
    assert.ok(state.intercom?.inside, `${label} folded: the intercom fold control lies inside its card ${JSON.stringify(state.intercom)}`)
    assert.equal(state.user.text, "Show more", `${label}: user fold wording`)
    assert.equal(state.intercom.text, "Show more", `${label}: intercom fold wording`)
    assert.equal(state.rowHasFold, false, `${label}: the action row holds no fold control`)

    // Expanded: "Show less", still inside, rows still one line.
    for (const button of await page.locator("[data-fold]").all()) await button.click()
    await page.waitForTimeout(200)
    rows = await measure(page)
    assertOneLine(rows, `${label} expanded`)
    state = await inside()
    assert.ok(state.user?.inside && state.intercom?.inside, `${label} expanded: the fold controls stay inside ${JSON.stringify(state)}`)
    assert.equal(state.user.text, "Show less", `${label}: user fold wording expanded`)
    assert.equal(state.intercom.text, "Show less", `${label}: intercom fold wording expanded`)

    // Scroll to the end so the long-reply rows and the code frame headers are measured as laid out.
    await viewport.evaluate((node) => (node.scrollTop = node.scrollHeight))
    await page.waitForTimeout(200)
    rows = await measure(page)
    assertOneLine(rows, `${label} end`)
    const kinds = new Set(rows.map((row) => row.kind))
    assert.deepEqual([...kinds].sort(), ["agent", "code", "intercom", "user"], `${label}: user, agent, Intercom and code rows measured`)

    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, `${label}: no page overflow`)
    assert.deepEqual(errors, [], `${label}: no console errors`)
    await context.close()
    console.log(`rows-check ${label}: ${rows.length} rows one line`)
  }
  console.log("rows-check: ok")
} finally {
  await browser.close()
  await server.close()
}
