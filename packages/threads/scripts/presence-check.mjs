// Working presence browser check (XTRM-1035, design §5).
//
// Runs the app in-process with a mocked API (the same harness as anchor-check.mjs, its own
// port, stopped at the end) and asserts:
// - when an agent starts a turn and when it settles, every row already in the thread keeps
//   its offsetTop inside the scroll content, the scroller's clientHeight does not change, and
//   the presence line keeps its height (28px at 1440, 32px at 390);
// - the settled turn is appended as the last row; no pending turn is ever in the thread;
// - the line text follows the count (1, 3, attention) and the panel keyboard path works;
// - no console error and no horizontal overflow at 1440 and 390.
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "vite"
import { chromium } from "playwright"

const PORT = 5197
// Screenshots of the open detail, one per width and theme.
const SHOTS = process.env.PRESENCE_SHOTS ?? tmpdir()
const SESSION = "xx"
const T0 = Date.now() - 60 * 60_000

function agent(index, status = "waiting", note = "awaiting input") {
  return {
    id: `%${index}`,
    paneId: `%${index}`,
    panePid: index,
    piPid: index,
    provider: "claude",
    tmuxSession: SESSION,
    windowIndex: index,
    windowId: `@${index}`,
    windowName: `w${index}`,
    paneIndex: 0,
    name: `xtrm-xt-claude-agent${index}`,
    title: "",
    cwd: `/home/u/dev/xtrm/.xtrm/worktrees/agent${index}`,
    sessionFile: `/tmp/agent${index}.jsonl`,
    sessionId: `s${index}`,
    sessionName: `agent${index}`,
    model: "claude-opus-5-5",
    thinkingLevel: null,
    role: "worker",
    modifiedAt: Date.now(), lastWriteAt: Date.now(),
    eventCount: 0,
    status,
    statusNote: note,
    statusDetail: null,
  }
}

function ev(agentIndex, seq, at, kind, extra = {}) {
  return {
    id: `%${agentIndex}:${seq}`,
    agentId: `%${agentIndex}`,
    agentName: `xtrm-xt-claude-agent${agentIndex}`,
    seq,
    at,
    kind,
    role: kind === "user" ? "user" : "assistant",
    summary: `${kind} ${seq}`,
    onBranch: true,
    ...extra,
  }
}
const prompt = (a, seq, at, text) => ev(a, seq, at, "user", { text, summary: text })
const tool = (a, seq, at) =>
  ev(a, seq, at, "assistant", {
    parts: [{ type: "tool-call", toolName: "read", toolCallId: `c${a}-${seq}`, summary: "src/lib/thread.ts" }],
    stopReason: "toolUse",
  })
const reply = (a, seq, at, text) => ev(a, seq, at, "assistant", { parts: [{ type: "text", text }], stopReason: "stop", text })

// History: 24 settled exchanges of agent 1, enough to scroll.
const history = []
for (let index = 0; index < 24; index += 1) {
  const at = T0 + index * 60_000
  history.push(prompt(1, index * 2, at, `Question ${index}`))
  history.push(reply(1, index * 2 + 1, at + 5_000, `Answer ${index}\n\n${"A paragraph of the answer. ".repeat(12)}`))
}

const state = { version: 0, events: history, agents: [agent(1), agent(2), agent(3), agent(4)] }
function set(next) {
  Object.assign(state, next)
  state.version += 1
}

const server = await createServer({
  root: process.cwd(),
  logLevel: "error",
  server: { host: "127.0.0.1", port: PORT, strictPort: true },
})
await server.listen()
const base = `http://127.0.0.1:${PORT}`
const browser = await chromium.launch({ headless: true })
const report = {}

async function open(width, height, theme) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme })
  // The app reads its theme from localStorage (index.html), not from the colour scheme.
  await context.addInitScript((value) => localStorage.setItem("threads-theme", value), theme)
  const page = await context.newPage()
  const errors = []
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  page.on("pageerror", (error) => errors.push(String(error)))
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url())
    const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
    if (url.pathname === "/api/sessions") {
      return json({ sessions: [{ name: SESSION, agents: state.agents, capturedAt: Date.now() }], capturedAt: Date.now() })
    }
    // The app probes the host stream and topology on boot; keep the fixture quiet without a stream.
    if (url.pathname === "/api/host") return json({})
    if (url.pathname === "/api/topology") return json({ windows: [], roles: [], repos: [], errors: [] })
    if (url.pathname !== "/api/thread") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    const meta = { session: SESSION, version: `v${state.version}`, agents: state.agents, capturedAt: Date.now() }
    if (url.searchParams.get("meta") === "1") return json(meta)
    return json({
      ...meta,
      events: state.events,
      cursor: state.events.length,
      revision: `r${state.version}`,
      hasEarlier: false,
      earlier: null,
      earlierTurns: 0,
    })
  })
  await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
  await page.locator('[data-slot="message-scroller-item"]').first().waitFor({ state: "visible" })
  await page.waitForTimeout(600)
  return { context, page, errors }
}

/** Row offsets inside the scroll content, the scroller height and the presence line. */
function measure(page) {
  return page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    const rows = Array.from(document.querySelectorAll('[data-slot="message-scroller-item"]'))
    const line = document.querySelector("[data-presence-line]")
    const box = document.querySelector(".xtrm-composer-box")
    const surface = document.querySelector("[data-composer-dock-surface]")
    const shell = document.querySelector("[data-expand-popover-shell]")
    const dropup = document.querySelector("[data-presence-dropup]")
    const region = document.querySelector("[data-presence-region]")
    const footer = document.querySelector("[data-chat-composer-region]")
    const canvas = document.querySelector("[data-chat-canvas]")
    const rect = (node) => {
      if (!node) return null
      const value = node.getBoundingClientRect()
      return Object.fromEntries(["left", "right", "top", "bottom", "width", "height"].map((key) => [key, Math.round(value[key] * 10) / 10]))
    }
    const lineStyle = line ? getComputedStyle(line) : null
    const shellStyle = shell ? getComputedStyle(shell) : null
    const surfaceStyle = surface ? getComputedStyle(surface) : null
    const boxStyle = box ? getComputedStyle(box) : null
    return {
      rows: rows.map((row) => [row.dataset.messageId, row.offsetTop]),
      clientHeight: viewport.clientHeight,
      lineHeight: line ? line.getBoundingClientRect().height : 0,
      lineText: line ? line.innerText.replace(/\s+/g, " ").trim() : "",
      line: rect(line),
      lineBg: lineStyle?.backgroundColor ?? null,
      lineShadow: lineStyle?.boxShadow ?? null,
      lineRadius: lineStyle?.borderRadius ?? null,
      presenceHeight: rect(region)?.height ?? 0,
      box: rect(box),
      surface: rect(surface),
      shell: rect(shell),
      dropup: rect(dropup),
      dock: rect(document.querySelector("[data-composer-dock]")),
      footerHeight: rect(footer)?.height ?? 0,
      inset: canvas ? getComputedStyle(canvas).getPropertyValue("--chat-composer-inset").trim() : null,
      surfaceStyle: surfaceStyle ? { bg: surfaceStyle.backgroundColor, filter: surfaceStyle.backdropFilter || surfaceStyle.webkitBackdropFilter || "none", shadow: surfaceStyle.boxShadow, radius: surfaceStyle.borderTopLeftRadius } : null,
      shellStyle: shellStyle ? { bg: shellStyle.backgroundColor, shadow: shellStyle.boxShadow, filter: shellStyle.backdropFilter || shellStyle.webkitBackdropFilter || "none", radius: shellStyle.borderTopLeftRadius } : null,
      boxStyle: boxStyle ? { bg: boxStyle.backgroundColor, shadow: boxStyle.boxShadow, radius: boxStyle.borderTopLeftRadius } : null,
      overlay: canvas ? canvas.dataset.chatOverlayActive === "true" : false,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })
}

async function waitText(page, pattern) {
  await page.waitForFunction(
    (source) => new RegExp(source).test(document.querySelector("[data-presence-line]")?.innerText ?? ""),
    pattern.source,
    { timeout: 8_000 },
  )
  await page.waitForTimeout(300)
}

function assertStable(before, after, label) {
  for (const [id, top] of before.rows) {
    const now = after.rows.find(([other]) => other === id)
    assert.ok(now, `${label}: row ${id} left the thread`)
    assert.ok(Math.abs(now[1] - top) < 1, `${label}: row ${id} moved ${now[1] - top}px inside the scroll content`)
  }
  // Overlay mode keeps the scroller viewport fixed while the measured footer inset changes; the
  // in-flow mobile fallback legitimately gives the footer its own layout height.
  if (before.overlay || after.overlay) assert.equal(after.clientHeight, before.clientHeight, `${label}: the overlay scroller height changed`)
}

function shadowAlpha(shadow) {
  const alphas = [...(shadow ?? "").matchAll(/rgba?\(([^)]+)\)/g)].map((match) => {
    const parts = match[1].split(/[\s,/]+/).filter(Boolean)
    return parts.length >= 4 ? Number(parts[3]) : 1
  })
  return alphas.length ? Math.max(...alphas) : 0
}

function assertDockJoined(geometry, label) {
  assert.ok(geometry.surface && geometry.box && geometry.dock, `${label}: dock geometry renders`)
  assert.ok(Math.abs(geometry.surface.left - geometry.box.left) <= 1 && Math.abs(geometry.surface.right - geometry.box.right) <= 1, `${label}: the dock surface and composer box share horizontal edges`)
  assert.ok(Math.abs(geometry.surface.bottom - geometry.box.bottom) <= 1, `${label}: the dock surface ends at the composer box bottom`)
  assert.ok(Math.abs(geometry.box.top - (geometry.line ? geometry.line.bottom : geometry.box.top)) <= 1, `${label}: the composer sits on the presence row with no gap`)
  assert.equal(geometry.boxStyle?.radius, "0px", `${label}: the inner composer box carries no outer radius`)
  assert.equal(geometry.boxStyle?.bg, "rgba(0, 0, 0, 0)", `${label}: the inner composer box paints no fill`)
  assert.ok(shadowAlpha(geometry.boxStyle?.shadow) === 0, `${label}: the inner composer box paints no shadow`)
}

function assertPanelAttached(geometry, label) {
  assert.ok(geometry.shell && geometry.surface, `${label}: the attached panel and dock surface exist`)
  assert.ok(Math.abs(geometry.shell.left - geometry.dock.left) <= 1 && Math.abs(geometry.shell.right - geometry.dock.right) <= 1, `${label}: the panel matches the dock width`)
  assert.ok(Math.abs(geometry.surface.top - geometry.shell.top) <= 1, `${label}: the dock surface extends to the panel top`)
  assert.ok(Math.abs(geometry.surface.bottom - geometry.box.bottom) <= 1, `${label}: the dock surface is continuous into the composer`)
  assert.equal(geometry.shellStyle?.bg, "rgba(0, 0, 0, 0)", `${label}: the panel shell paints no fill`)
  assert.equal(geometry.shellStyle?.radius, "0px", `${label}: the panel shell carries no independent outer radius`)
  assert.ok(shadowAlpha(geometry.shellStyle?.shadow) === 0, `${label}: the panel shell paints no second shadow`)
  assert.ok(shadowAlpha(geometry.surfaceStyle?.shadow) > 0, `${label}: the shared dock surface owns the elevation`)
  assert.equal(geometry.surfaceStyle?.radius, "10px", `${label}: only the outer dock surface is rounded`)
}

async function waitOptionFocus(page) {
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "option", null, { timeout: 3_000 })
}

const now = () => Date.now()
const resetState = () => set({ events: history, agents: [agent(1), agent(2), agent(3), agent(4)] })

try {
  for (const [width, height, lineHeight] of [
    [1440, 900, 28],
    [390, 844, 32],
  ]) {
    for (const theme of ["dark", "light"]) {
      resetState()
      const { context, page, errors } = await open(width, height, theme)
      const label = `${width}/${theme}`
      const idle = await measure(page)
      assert.equal(idle.lineHeight, 0, `${label}: empty presence has zero height`)
      assert.equal(idle.presenceHeight, 0, `${label}: the empty presence region reserves no height`)
      assert.equal(idle.lineText, "", `${label}: the line is empty at N=0`)

      // Agent 2 starts: its prompt is appended, its running turn goes to presence only.
      const startAt = now()
      set({
        events: [...history, prompt(2, 0, startAt, "Start the presence work"), tool(2, 1, startAt + 500)],
        agents: [agent(1), agent(2, "working", "running tools"), agent(3), agent(4)],
      })
      await waitText(page, /agent2/)
      const started = await measure(page)
      assertStable(idle, started, `${label} start`)
      assert.equal(started.lineHeight, lineHeight, `${label}: active collapsed presence keeps its height`)
      assert.equal(started.lineBg, "rgba(0, 0, 0, 0)", `${label}: the presence row itself paints no resting background`)
      if (started.overlay) {
        assert.ok(Math.abs(started.surface.top - started.line.top) <= 1, `${label}: the collapsed presence row rides the shared dock glass surface`)
        assert.equal(started.surfaceStyle?.filter, theme === "dark" ? "blur(16px) saturate(1.08)" : "blur(12px) saturate(1.14)", `${label}: the collapsed presence row receives the dock backdrop blur`)
      } else {
        assert.ok(Math.abs(started.surface.top - started.line.bottom) <= 1, `${label}: in-flow collapsed presence stays above the filled surface`)
      }
      assert.ok(Math.abs(started.footerHeight - idle.footerHeight - lineHeight) <= 1, `${label}: measured footer grows by the trigger height`)
      assertDockJoined(started, `${label} collapsed`)
      assert.ok(!started.rows.some(([id]) => id.startsWith("turn:%2")), `${label}: a running turn is in the thread`)
      assert.equal(started.rows.at(-1)[0], "user:%2:0", `${label}: the prompt is the appended row`)
      if (width === 1440) assert.match(started.lineText, /agent2 is working ?· Read src\/lib\/thread\.ts ?· \d+s/)

      // Desktop: one agent opens directly into activity. The shell shares the trigger's
      // bounds, the composer does not move, and the blur belongs only to the shell.
      if (width === 1440) {
        const line = page.locator("[data-presence-line]")
        const anchor = await line.boundingBox()
        const composer = await page.locator("[data-composer-input]").boundingBox()
        await line.hover()
        assert.equal(
          await page.locator("[data-presence-line] .presence-mark").first().evaluate((el) => getComputedStyle(el).getPropertyValue("--presence-mark-ring").trim()),
          "transparent",
          "hover drops the canvas cut-out ring",
        )
        await line.click()
        const dropup = page.locator("[data-presence-dropup]")
        const openBefore = await measure(page)
        await dropup.getByText("Activity", { exact: false }).first().waitFor()
        await page.waitForTimeout(250)
        assert.equal(await dropup.getByRole("option").count(), 0, "single agent opens activity directly")
        const opened = await measure(page)
        const shell = page.locator("[data-expand-popover-shell]").filter({ has: dropup })
        const bounds = await shell.boundingBox()
        assert.ok(Math.abs(bounds.x - anchor.x) < 2 && Math.abs(bounds.width - anchor.width) < 2, "drop-up matches line width")
        assert.ok(Math.abs(bounds.y + bounds.height - anchor.y - anchor.height) < 2, "drop-up shares bottom edge")
        assert.deepEqual(await page.locator("[data-composer-input]").boundingBox(), composer, "composer stays stationary")
        assert.equal(opened.footerHeight, openBefore.footerHeight, "opening presence leaves the measured footer height unchanged")
        assert.equal(opened.inset, openBefore.inset, "opening presence leaves the measured footer inset unchanged")
        assert.equal(opened.line.top, openBefore.line.top, "opening presence does not move the presence trigger")
        assertPanelAttached(opened, `${label} open`)
        assert.equal(opened.surfaceStyle?.filter, theme === "dark" ? "blur(16px) saturate(1.08)" : "blur(12px) saturate(1.14)", "the shared dock surface samples the transcript with the theme blur")
        assert.equal(
          await page.locator("[data-expand-popover-header] .presence-mark").first().evaluate((el) => getComputedStyle(el).getPropertyValue("--presence-mark-ring").trim()),
          "transparent",
          "the open surface drops the canvas cut-out ring",
        )
        assert.equal(await page.locator('[data-slot="message-scroller-viewport"]').evaluate((el) => getComputedStyle(el).filter), "none")
        assert.equal(await dropup.getByText("Directory", { exact: true }).count(), 0, "metadata starts folded")
        await dropup.getByRole("button", { name: "Agent details" }).click()
        await dropup.getByText("Directory", { exact: true }).waitFor()
        await dropup.getByRole("button", { name: "Agent details" }).click()
        assertStable(started, await measure(page), `${label} open`)
      }

      // Agent 2 settles: its turn is appended last; nothing above moves.
      set({
        events: [...state.events, reply(2, 2, now(), "Presence is built.")],
        agents: [agent(1), agent(2), agent(3), agent(4)],
      })
      await page.waitForFunction(() => {
        const rows = document.querySelectorAll('[data-slot="message-scroller-item"]')
        return rows[rows.length - 1]?.dataset.messageId?.startsWith("turn:%2")
      })
      await page.waitForTimeout(300)
      if (width === 1440) {
        await page.getByRole("button", { name: "Show reply", exact: true }).waitFor()
        await page.locator("[data-presence-line]").click()
        await page.locator("[data-presence-dropup]").waitFor({ state: "hidden" })
        await page.waitForTimeout(200)
        assert.equal(
          await page.evaluate(() => document.activeElement?.hasAttribute("data-composer-input")),
          true,
          `${label}: closing the settled detail restores focus to the composer`,
        )
      }
      const settled = await measure(page)
      assertStable(started, settled, `${label} settle`)
      assert.equal(settled.lineHeight, 0, `${label}: the empty presence collapses after the settle`)
      assert.equal(settled.lineText, "", `${label}: the line is empty after the settle`)
      assert.equal(settled.lineBg === null || settled.lineBg === "rgba(0, 0, 0, 0)", true, `${label}: no invisible presence surface remains`)

      // Three running agents, then one needs attention.
      const at = now()
      set({
        events: [...state.events, prompt(2, 3, at, "next"), tool(2, 4, at), prompt(3, 0, at, "go"), tool(3, 1, at), prompt(4, 0, at, "go"), tool(4, 1, at)],
        agents: [agent(1), agent(2, "working"), agent(3, "working"), agent(4, "working")],
      })
      await waitText(page, width === 1440 ? /agent2, agent3 and agent4 are working/ : /3 working/)
      const three = await measure(page)
      assert.equal(three.lineHeight, lineHeight, `${label}: line height at N=3`)
      set({
        agents: [agent(1), agent(2, "working"), { ...agent(3, "attention", "permission: Bash"), statusDetail: "Bash command\nrm -rf build" }, agent(4, "working")],
      })
      await waitText(page, /agent3 needs you/)
      const asking = await measure(page)
      assert.equal(asking.lineHeight, lineHeight, `${label}: line height with attention`)

      // Keyboard: line -> panel (attention first) -> detail -> back -> Escape returns focus.
      const beforeKeyboard = await measure(page)
      await page.locator("[data-presence-line]").focus()
      await page.keyboard.press("Enter")
      await page.locator('[role="option"]').first().waitFor()
      await waitOptionFocus(page)
      if (width === 1440) {
        assert.equal(await page.locator("[data-presence-dropup]").getByRole("option").count(), 3)
        assert.match((await measure(page)).lineText, /3 active agents/)
      }
      if (width < 640) {
        await page.waitForTimeout(250)
        const mobileOpen = await measure(page)
        assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0, `${label}: a roomy mobile viewport uses the attached panel, not the bottom sheet`)
        assertPanelAttached(mobileOpen, `${label} attached`)
        assert.equal(mobileOpen.footerHeight, beforeKeyboard.footerHeight, `${label}: the attached mobile panel leaves the measured footer height unchanged`)
        assert.equal(mobileOpen.inset, beforeKeyboard.inset, `${label}: the attached mobile panel leaves the measured inset unchanged`)
        assert.equal(mobileOpen.line.top, beforeKeyboard.line.top, `${label}: the attached mobile panel does not move the composer`)
      }
      const first = await page.evaluate(() => document.activeElement?.getAttribute("title"))
      assert.equal(first, "xtrm-xt-claude-agent3", `${label}: attention sorts first and takes focus`)
      await page.keyboard.press("ArrowDown")
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("title")), "xtrm-xt-claude-agent2")
      await page.keyboard.press("ArrowUp")
      await page.keyboard.press("Enter")
      await page.getByText("answer it in the agent's pane").waitFor()
      const pending = page.locator('section[aria-label="Pending request"]')
      await pending.locator("pre", { hasText: "rm -rf build" }).waitFor()
      assert.equal(await pending.locator("button", { hasText: /^(Allow|Approve|Deny|Interrupt)$/ }).count(), 0, "no keys to the agent")
      report[`${label}-shot`] = join(SHOTS, `presence-${width}-${theme}.png`)
      await page.screenshot({ path: report[`${label}-shot`] })
      await page.keyboard.press("ArrowLeft")
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("title")), "xtrm-xt-claude-agent3")
      await page.keyboard.press("Escape")
      await page.waitForTimeout(200)
      assert.equal(
        await page.evaluate(() => document.activeElement?.hasAttribute("data-presence-line")),
        true,
        `${label}: Escape returns focus to the line`,
      )

      // Escape works from an action button too, and closing keeps the composer target.
      await page.locator("[data-presence-line]").focus()
      await page.keyboard.press("Enter")
      await page.locator('[role="option"]').first().waitFor()
      await waitOptionFocus(page)
      await page.keyboard.press("Enter")
      await page.waitForTimeout(200)
      await page.getByRole("button", { name: "Message", exact: true }).click()
      await page.waitForFunction(() =>
        document.querySelector("[data-composer-input]")?.getAttribute("placeholder")?.includes("agent3"),
      )
      await page.locator("[data-presence-line]").click()
      await page.locator('[role="option"]').first().waitFor()
      await waitOptionFocus(page)
      await page.keyboard.press("Enter")
      await page.getByRole("button", { name: "Open pane", exact: true }).focus()
      if (width < 640) {
        assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0, `${label}: the roomy mobile panel stays non-modal`)
      }
      await page.keyboard.press("Escape")
      await page.waitForTimeout(300)
      assert.equal(await page.locator('[role="option"], [role="dialog"][aria-modal="true"]').count(), 0, `${label}: Escape from a button closes`)
      assert.match(
        (await page.locator("[data-composer-input]").getAttribute("placeholder")) ?? "",
        /agent3/,
        `${label}: closing the panel kept the composer target`,
      )

      // Native questions have their own read-only projection, not permission buttons.
      set({ agents: [agent(1), agent(2, "working"), { ...agent(3, "attention", "question"), statusDetail: "Which base?", operatorRequest: { kind: "question", id: "toolu_fixture", questions: [{ header: "Base", question: "Which base?", multiSelect: false, options: [{ label: "main", description: "Default branch" }, { label: "stack", description: "Current stack" }] }] } }, agent(4, "working")] })
      await page.getByTestId("operator-requests").getByTestId("question-preview").waitFor()
      assert.equal(await page.getByTestId("operator-requests").locator("[data-permission-action]").count(), 0, "question never offers permission buttons")
      assert.match(await page.getByTestId("question-preview").innerText(), /Default branch/)
      assert.match(await page.getByTestId("question-preview").innerText(), /Single choice/)
      const requestLook = await page.locator('[data-operator-request-card]').evaluate((card) => {
        const style = getComputedStyle(card)
        const body = card.querySelector(".operator-request-body")
        const bodyStyle = getComputedStyle(body)
        const shadowAlpha = (shadow) => {
          const values = [...(shadow ?? "").matchAll(/rgba?\(([^)]+)\)/g)].map((match) => {
            const parts = match[1].split(/[\s,/]+/).filter(Boolean)
            return parts.length >= 4 ? Number(parts[3]) : 1
          })
          return values.length ? Math.max(...values) : 0
        }
        const shadows = [...document.querySelectorAll("[data-composer-dock], [data-composer-dock] *")]
          .map((node) => getComputedStyle(node).boxShadow)
          .filter((shadow) => shadow && shadow !== "none" && !/rgba?\([^)]*\/ 0\)/.test(shadow) && shadowAlpha(shadow) > 0)
        return {
          radius: [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomLeftRadius, style.borderBottomRightRadius],
          border: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
            .map((value) => parseFloat(value) || 0)
            .reduce((sum, value) => sum + value, 0),
          shadow: style.boxShadow,
          backdrop: style.backdropFilter || style.webkitBackdropFilter || "none",
          bodyRadius: bodyStyle.borderTopLeftRadius,
          bodyBg: bodyStyle.backgroundColor,
          shadows: shadows.length,
        }
      })
      assert.deepEqual(requestLook.radius, ["0px", "0px", "0px", "0px"], `${label}: the attached request outer surface has no card radius`)
      assert.equal(requestLook.border, 0, `${label}: the attached request outer surface has no border (${requestLook.border}px)`)
      assert.equal(shadowAlpha(requestLook.shadow), 0, `${label}: the attached request outer surface carries no separate shadow (${requestLook.shadow})`)
      assert.equal(requestLook.backdrop, "none", `${label}: the attached request adds no second backdrop filter`)
      assert.notEqual(requestLook.bodyRadius, "0px", `${label}: the request body keeps its internal radius`)
      assert.ok(!/\/ 0\)$/.test(requestLook.bodyBg) && requestLook.bodyBg !== "rgba(0, 0, 0, 0)", `${label}: the request body stays opaque (${requestLook.bodyBg})`)
      assert.equal(requestLook.shadows, 1, `${label}: the dock renders a single outer shadow (${requestLook.shadows})`)
      const final = await measure(page)
      assert.ok(final.overflow <= 0, `${label}: horizontal overflow ${final.overflow}px`)
      assert.deepEqual(errors, [], `${label}: console errors`)
      report[label] = { lineHeight: final.lineHeight, rows: settled.rows.length, clientHeight: final.clientHeight }
      await context.close()
    }
  }
  // Short mobile viewport: insufficient room above the trigger falls back to the bottom sheet,
  // and never renders the attached panel at the same time.
  resetState()
  {
    const short = await open(390, 300, "dark")
    const startAt = now()
    set({
      events: [...history, prompt(2, 0, startAt, "Start the presence work"), tool(2, 1, startAt + 500)],
      agents: [agent(1), agent(2, "working", "running tools"), agent(3), agent(4)],
    })
    await waitText(short.page, /agent2/)
    await short.page.locator("[data-presence-line]").click()
    await short.page.locator('[role="dialog"][aria-modal="true"]').waitFor()
    await short.page.waitForTimeout(300)
    const sheet = await measure(short.page)
    assert.equal(await short.page.locator('[role="dialog"][aria-modal="true"]').count(), 1, "short mobile fallback: the bottom sheet renders")
    assert.equal(await short.page.locator('[data-expand-popover-shell]').count(), 0, "short mobile fallback: the attached panel does not render")
    assert.ok(sheet.overflow <= 0, `short mobile fallback: horizontal overflow ${sheet.overflow}px`)
    const sheetBox = await short.page.locator('[role="dialog"][aria-modal="true"]').boundingBox()
    assert.ok(sheetBox.y >= 0 && sheetBox.y + sheetBox.height <= 300 + 1, "short mobile fallback: the sheet stays within the viewport")
    const wrapped = await short.page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')
      const buttons = Array.from(dialog.querySelectorAll("button")).filter((node) => node.offsetParent !== null)
      buttons.at(-1)?.focus()
      return buttons.length
    })
    assert.ok(wrapped > 1, "short mobile fallback: the sheet has focusable controls")
    await short.page.keyboard.press("Tab")
    assert.equal(
      await short.page.evaluate(() => document.querySelector('[role="dialog"][aria-modal="true"]').contains(document.activeElement)),
      true,
      "short mobile fallback: the sheet traps Tab",
    )
    await short.page.keyboard.press("Escape")
    await short.page.waitForTimeout(250)
    assert.equal(await short.page.locator('[role="dialog"][aria-modal="true"]').count(), 0, "short mobile fallback: Escape closes the sheet")
    assert.deepEqual(short.errors, [], "short mobile fallback: console errors")
    await short.context.close()
  }
  console.log(JSON.stringify({ ok: true, ...report }, null, 2))
} finally {
  await browser.close()
  await server.close()
}
