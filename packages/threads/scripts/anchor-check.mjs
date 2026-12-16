import assert from "node:assert/strict"
import { createServer } from "vite"
import { chromium } from "playwright"

const PORT = 5198
const SESSION = "xx"

function makeFixture() {
  const now = Date.now()
  const events = []
  for (let index = 0; index < 50; index += 1) {
    const at = now - (50 - index) * 10_000
    const text = `Answer ${index}\n\n${Array.from({ length: 4 }, (_, line) => `Answer paragraph ${index}.${line + 1}.`).join("\n\n")}`
    events.push({
      id: `a1:${index * 2}`,
      agentId: "a1",
      agentName: "anchor-agent",
      seq: index * 2,
      at,
      kind: "user",
      role: "user",
      summary: `Question ${index}`,
      text: `Question ${index}`,
      onBranch: true,
      raw: null,
    })
    events.push({
      id: `a1:${index * 2 + 1}`,
      agentId: "a1",
      agentName: "anchor-agent",
      seq: index * 2 + 1,
      at: at + 1_000,
      kind: "assistant",
      role: "assistant",
      summary: `Answer ${index}`,
      text,
      parts: [{ type: "text", text }],
      stopReason: "stop",
      onBranch: true,
      raw: null,
    })
  }
  return events
}

const agent = {
  id: "a1",
  paneId: "%1",
  panePid: 1,
  piPid: 2,
  tmuxSession: SESSION,
  windowIndex: 0,
  windowName: "anchor",
  paneIndex: 0,
  name: "anchor-agent",
  title: "anchor-agent",
  cwd: "/tmp/anchor",
  sessionFile: "/tmp/anchor.jsonl",
  sessionId: "anchor-session",
  sessionName: "anchor-agent",
  model: "fixture",
  thinkingLevel: null,
  role: null,
  provider: "pi",
  modifiedAt: Date.now(), lastWriteAt: Date.now(),
  eventCount: 100,
  status: "idle",
  statusNote: null,
}

let liveAgent = { ...agent }
let liveVersion = 0
function setLive(patch) {
  liveAgent = patch ? { ...agent, ...patch } : { ...agent }
  liveVersion += 1
}
const sessions = () => ({ sessions: [{ name: SESSION, serverId: "test:tmux", agents: [liveAgent] }], capturedAt: Date.now(), error: null })
const baseEvents = makeFixture()
let metaCalls = 0
let fullCalls = 0
let armed = false
// 0: fixture; 1: a row above grows and one row is appended; 2: one more row is appended.
let stage = 0

const server = await createServer({
  root: process.cwd(),
  logLevel: "error",
  server: { host: "127.0.0.1", port: PORT, strictPort: true },
})
await server.listen()
const base = `http://127.0.0.1:${PORT}`

/** Layout has happened when two animation frames have passed; no fixed sleep. */
async function settle(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
const errors = []
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text())
})
page.on("pageerror", (error) => errors.push(String(error)))

await page.route("**/api/**", async (route) => {
  const url = new URL(route.request().url())
  if (url.pathname === "/api/sessions") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(sessions()) })
  }
  // Boot probes: no host stream, empty topology.
  if (url.pathname === "/api/host") return route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
  if (url.pathname === "/api/topology") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ windows: [], roles: [], repos: [], errors: [] }) })
  if (url.pathname !== "/api/thread") {
    return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
  }

  if (url.searchParams.get("meta") === "1") {
    metaCalls += 1
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ session: SESSION, serverId: "test:tmux", version: `v${metaCalls}-${liveVersion}`, agents: [liveAgent], capturedAt: Date.now() }),
    })
  }

  fullCalls += 1
  const events = baseEvents.map((event) => ({ ...event }))
  if (armed && stage >= 1) {
    const firstFinal = events.find((event) => event.kind === "assistant" && event.stopReason === "stop")
    firstFinal.text += `\n\n${Array.from({ length: 60 }, (_, line) => `Poll growth above the reader, line ${line + 1}.`).join("\n\n")}`
    events.push({
      id: "a1:new-append",
      agentId: "a1",
      agentName: "anchor-agent",
      seq: 10_001,
      at: Date.now(),
      kind: "user",
      role: "user",
      summary: "ANCHOR POLL APPEND",
      text: "ANCHOR POLL APPEND",
      onBranch: true,
      raw: null,
    })
  }
  if (armed && stage >= 2) {
    events.push({
      id: "a1:new-bottom",
      agentId: "a1",
      agentName: "anchor-agent",
      seq: 10_002,
      at: Date.now(),
      kind: "user",
      role: "user",
      summary: "ANCHOR BOTTOM APPEND",
      text: "ANCHOR BOTTOM APPEND",
      onBranch: true,
      raw: null,
    })
  }
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      session: SESSION,
      serverId: "test:tmux",
      version: `v${metaCalls}-${liveVersion}`,
      agents: [liveAgent],
      capturedAt: Date.now(),
      events,
      cursor: events.length,
      revision: "fixture-r1",
      hasEarlier: false,
      earlier: null,
      earlierTurns: 0,
    }),
  })
})

try {
  await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
  await page.locator('[data-slot="message-scroller-item"]').first().waitFor({ state: "visible" })
  await page.evaluate(() => document.fonts.ready)
  await settle(page)

  const before = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    viewport.scrollTop = Math.round(viewport.scrollHeight * 0.5)
    const viewportTop = viewport.getBoundingClientRect().top
    const items = Array.from(document.querySelectorAll('[data-slot="message-scroller-item"]'))
    const anchor = items.find((item) => item.getBoundingClientRect().top >= viewportTop)
    if (!anchor) throw new Error("no anchor row at the middle of the fixture")
    window.__anchorId = anchor.dataset.messageId
    return {
      id: anchor.dataset.messageId,
      top: anchor.getBoundingClientRect().top - viewportTop,
      scrollTop: viewport.scrollTop,
      scrollHeight: viewport.scrollHeight,
    }
  })

  armed = true
  stage = 1
  await page.getByText("ANCHOR POLL APPEND").waitFor({ state: "visible", timeout: 8_000 })
  await page.waitForFunction(
    (id) => {
      const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
      return Array.from(document.querySelectorAll('[data-slot="message-scroller-item"]')).some(
        (item) => item.dataset.messageId === id && item.getBoundingClientRect().top >= viewport.getBoundingClientRect().top,
      )
    },
    before.id,
    { timeout: 8_000 },
  )
  await settle(page)

  const after = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    const viewportTop = viewport.getBoundingClientRect().top
    const items = Array.from(document.querySelectorAll('[data-slot="message-scroller-item"]'))
    const anchor = items.find((item) => item.dataset.messageId === window.__anchorId)
    const added = items.find((item) => item.textContent.includes("ANCHOR POLL APPEND"))
    return {
      top: anchor ? anchor.getBoundingClientRect().top - viewportTop : null,
      scrollTop: viewport.scrollTop,
      scrollHeight: viewport.scrollHeight,
      addedTop: added ? added.getBoundingClientRect().top - viewportTop : null,
      viewportHeight: viewport.clientHeight,
    }
  })

  const drift = after.top === null ? Infinity : after.top - before.top
  assert.ok(Math.abs(drift) < 2, `anchor drifted ${drift}px after a poll changed rows above (expected < 2px)`)
  assert.ok(after.addedTop === null || after.addedTop > after.viewportHeight, "an appended poll event was scrolled into view")

  const bottomBefore = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    viewport.scrollTop = viewport.scrollHeight
    return { scrollTop: viewport.scrollTop, scrollHeight: viewport.scrollHeight, clientHeight: viewport.clientHeight }
  })
  stage = 2
  await page.getByText("ANCHOR BOTTOM APPEND").waitFor({ state: "visible", timeout: 8_000 })
  await page.waitForFunction(
    () => {
      const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
      return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2
    },
    undefined,
    { timeout: 8_000 },
  )
  await settle(page)
  const bottomAfter = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    return {
      distance: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
      scrollTop: viewport.scrollTop,
      scrollHeight: viewport.scrollHeight,
    }
  })

  assert.ok(bottomAfter.distance <= 2, `reader fell ${bottomAfter.distance}px behind the bottom after an append`)

  // Smooth scroll-to-end must stay pinned while the content grows mid-flight.
  await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight - 400)
  })
  await settle(page)
  await page.getByRole("button", { name: "Scroll to end" }).click()
  await page.evaluate(() => {
    const content = document.querySelector('[data-slot="message-scroller-content"]')
    const spacer = document.createElement("div")
    spacer.id = "anchor-smooth-growth"
    spacer.style.height = "1200px"
    content.append(spacer)
  })
  await page.waitForFunction(
    () => {
      const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
      return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2
    },
    undefined,
    { timeout: 4_000 },
  )
  const smoothAfter = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    return {
      distance: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
      scrollTop: viewport.scrollTop,
      scrollHeight: viewport.scrollHeight,
    }
  })
  assert.ok(
    smoothAfter.distance <= 2,
    `smooth scroll lost its pin while content grew (${smoothAfter.distance}px from the bottom)`,
  )
  await page.evaluate(() => document.getElementById("anchor-smooth-growth")?.remove())
  await settle(page)

  // A viewport-only resize (composer growth, window resize) at the bottom must re-pin.
  await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    viewport.scrollTop = viewport.scrollHeight
  })
  await settle(page)
  await page.setViewportSize({ width: 1440, height: 600 })
  await page.waitForFunction(
    () => {
      const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
      return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2
    },
    undefined,
    { timeout: 4_000 },
  )
  const resizedAfter = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    return {
      distance: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
      scrollTop: viewport.scrollTop,
      scrollHeight: viewport.scrollHeight,
      clientHeight: viewport.clientHeight,
    }
  })
  assert.ok(
    resizedAfter.distance <= 2,
    `a viewport-only resize left the reader ${resizedAfter.distance}px above the bottom`,
  )
  await page.setViewportSize({ width: 1440, height: 1000 })
  await settle(page)

  // Phase 02: the measured footer reserves the actual overlay, not a guessed composer height.
  const composer = page.locator("[data-composer-input]")
  const geometry = () => page.evaluate(() => {
    const canvas = document.querySelector("[data-chat-canvas]")
    const footer = canvas.querySelector("[data-chat-composer-region]")
    const viewport = canvas.querySelector('[data-slot="message-scroller-viewport"]')
    const content = canvas.querySelector('[data-slot="message-scroller-content"]')
    const rows = [...content.querySelectorAll(':scope > [data-message-id]')]
    const last = rows.at(-1)?.getBoundingClientRect()
    const endButton = canvas.querySelector('[data-slot="message-scroller-button"]')
    const fr = footer.getBoundingClientRect()
    const vr = viewport.getBoundingClientRect()
    const rect = (node) => {
      if (!node) return null
      const value = node.getBoundingClientRect()
      return { left: value.left, right: value.right, top: value.top, bottom: value.bottom, width: value.width, height: value.height }
    }
    const line = canvas.querySelector("[data-presence-line]")
    const surface = canvas.querySelector("[data-composer-dock-surface]")
    const shell = document.querySelector("[data-expand-popover-shell]")
    return {
      active: canvas.dataset.chatOverlayActive === "true",
      inset: parseFloat(getComputedStyle(canvas).getPropertyValue("--chat-composer-inset")),
      footer: fr.height,
      overlap: vr.bottom - fr.top,
      distance: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
      lastVisible: !last || last.bottom <= fr.top + 1,
      buttonClear: endButton.getBoundingClientRect().bottom <= fr.top + 1,
      padding: parseFloat(getComputedStyle(content).paddingBottom),
      presence: rect(line)?.height ?? 0,
      request: rect(canvas.querySelector("[data-operator-request-card]"))?.height ?? 0,
      requestTop: rect(canvas.querySelector("[data-operator-requests]"))?.top ?? null,
      endButton: rect(endButton),
      endActive: endButton ? endButton.dataset.active === "true" : null,
      line: rect(line),
      box: rect(canvas.querySelector(".xtrm-composer-box")),
      input: rect(canvas.querySelector("[data-composer-input]")),
      panelOpen: Boolean(shell),
      shell: rect(shell),
      surface: rect(surface),
    }
  })
  const atEndWithOverlay = () => page.waitForFunction(() => {
    const c = document.querySelector("[data-chat-canvas]")
    const v = c?.querySelector('[data-slot="message-scroller-viewport"]')
    return c?.dataset.chatOverlayActive === "true" && v && v.scrollHeight - v.clientHeight - v.scrollTop <= 2
  })
  await atEndWithOverlay()
  const overlayBefore = await geometry()
  assert.ok(Math.abs(overlayBefore.inset - overlayBefore.footer) <= 1, "overlay inset matches the complete footer")
  assert.ok(overlayBefore.overlap >= overlayBefore.footer - 1 && overlayBefore.lastVisible, "timeline flows under the footer; the last row remains visible")
  const glass = await page.evaluate(() => {
    const box = document.querySelector("[data-composer-dock-surface]")
    const style = getComputedStyle(box)
    return {
      supported: CSS.supports("backdrop-filter", "blur(12px)") || CSS.supports("-webkit-backdrop-filter", "blur(12px)"),
      reduced: matchMedia("(prefers-reduced-transparency: reduce)").matches,
      filter: style.backdropFilter || style.webkitBackdropFilter || "none",
      canvasFilter: getComputedStyle(document.querySelector("[data-chat-canvas]")).backdropFilter || "none",
    }
  })
  assert.equal(glass.canvasFilter, "none", "the canvas is not blurred")
  if (glass.supported && !glass.reduced) assert.match(glass.filter, /blur\(/, "only the composer surface receives backdrop blur")
  else assert.equal(glass.filter, "none", "unsupported/reduced-transparency mode is opaque")
  await composer.fill("Draft line one\nDraft line two\nDraft line three\nDraft line four")
  await page.waitForFunction((initial) => parseFloat(getComputedStyle(document.querySelector("[data-chat-canvas]")).getPropertyValue("--chat-composer-inset")) > initial + 20, overlayBefore.inset)
  await atEndWithOverlay()
  const overlayGrown = await geometry()
  assert.ok(overlayGrown.lastVisible && Math.abs(overlayGrown.inset - overlayGrown.footer) <= 1, "growing composer follows the end and reserves its measured height")
  await page.evaluate(() => {
    const v = document.querySelector('[data-slot="message-scroller-viewport"]')
    v.scrollTop = Math.round(v.scrollHeight * 0.4)
  })
  await settle(page)
  const readerAnchor = await page.evaluate(() => {
    const v = document.querySelector('[data-slot="message-scroller-viewport"]')
    const top = v.getBoundingClientRect().top
    const row = [...v.querySelectorAll('[data-message-id]')].find((r) => r.getBoundingClientRect().bottom > top)
    return { id: row.dataset.messageId, top: row.getBoundingClientRect().top - top }
  })
  await composer.fill("")
  await page.waitForFunction((initial) => Math.abs(parseFloat(getComputedStyle(document.querySelector("[data-chat-canvas]")).getPropertyValue("--chat-composer-inset")) - initial) <= 1, overlayBefore.inset)
  await settle(page)
  const anchorDelta = await page.evaluate(({ id, top }) => {
    const v = document.querySelector('[data-slot="message-scroller-viewport"]')
    const row = [...v.querySelectorAll('[data-message-id]')].find((r) => r.dataset.messageId === id)
    return row.getBoundingClientRect().top - v.getBoundingClientRect().top - top
  }, readerAnchor)
  assert.ok(Math.abs(anchorDelta) < 2, `composer resize moved a reader anchor by ${anchorDelta}px`)
  assert.ok((await geometry()).buttonClear, "scroll-to-end button stays above the overlay")
  await page.setViewportSize({ width: 1440, height: 500 })
  await page.waitForFunction(() => document.querySelector("[data-chat-canvas]")?.dataset.chatOverlayActive === "false")
  const compact = await geometry()
  assert.equal(compact.inset, 0, "short viewport falls back to in-flow composer")
  assert.ok(compact.overlap <= 1, "in-flow footer does not cover the viewport")
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => document.querySelector("[data-chat-canvas]")?.dataset.chatOverlayActive === "false")
  assert.ok((await geometry()).overlap <= 1, "narrow viewport keeps the in-flow composer")
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.waitForFunction(() => document.querySelector("[data-chat-canvas]")?.dataset.chatOverlayActive === "true")
  await settle(page)

  // Phase 05: composer dock transitions preserve measured footer, end-follow and reader anchors.
  const waitPresence = (present) =>
    page.waitForFunction(
      (want) => Boolean(document.querySelector("[data-presence-line]")) === want,
      present,
      { timeout: 15_000 },
    )
  const waitRequests = (count) =>
    page.waitForFunction(
      (want) => document.querySelectorAll("[data-operator-request-card]").length === want,
      count,
      { timeout: 15_000 },
    )
  const waitInset = async () => {
    await page.waitForFunction(
      () => {
        const c = document.querySelector("[data-chat-canvas]")
        const f = c?.querySelector("[data-chat-composer-region]")
        if (!c || !f) return false
        return (
          Math.abs(
            parseFloat(getComputedStyle(c).getPropertyValue("--chat-composer-inset")) -
              f.getBoundingClientRect().height,
          ) <= 1
        )
      },
      undefined,
      { timeout: 15_000 },
    )
    await settle(page)
  }
  const waitDockEnd = async () => {
    await page.waitForFunction(
      () => {
        const c = document.querySelector("[data-chat-canvas]")
        const f = c?.querySelector("[data-chat-composer-region]")
        const v = c?.querySelector('[data-slot="message-scroller-viewport"]')
        if (!c || !f || !v || c.dataset.chatOverlayActive !== "true") return false
        const inset = parseFloat(getComputedStyle(c).getPropertyValue("--chat-composer-inset"))
        return Math.abs(inset - f.getBoundingClientRect().height) <= 1 && v.scrollHeight - v.clientHeight - v.scrollTop <= 2
      },
      undefined,
      { timeout: 15_000 },
    )
    await settle(page)
    return geometry()
  }
  const scrollEnd = async () => {
    await page.evaluate(() => {
      const v = document.querySelector('[data-slot="message-scroller-viewport"]')
      v.scrollTop = v.scrollHeight
    })
    await settle(page)
  }
  const readerRef = () =>
    page.evaluate(() => {
      const v = document.querySelector('[data-slot="message-scroller-viewport"]')
      const top = v.getBoundingClientRect().top
      const row = [...v.querySelectorAll("[data-message-id]")].find((r) => r.getBoundingClientRect().bottom > top)
      return { id: row.dataset.messageId, top: row.getBoundingClientRect().top - top }
    })
  const readerDelta = (ref) =>
    page.evaluate(({ id, top }) => {
      const v = document.querySelector('[data-slot="message-scroller-viewport"]')
      const row = [...v.querySelectorAll("[data-message-id]")].find((r) => r.dataset.messageId === id)
      return row.getBoundingClientRect().top - v.getBoundingClientRect().top - top
    }, ref)
  const assertReader = async (ref, label) => {
    const delta = await readerDelta(ref)
    assert.ok(Math.abs(delta) < 2, `${label}: reader anchor drifted ${delta}px (expected < 2px)`)
  }
  const assertClearButton = async (label) => {
    await page.waitForFunction(
      () => {
        const c = document.querySelector("[data-chat-canvas]")
        const b = c?.querySelector('[data-slot="message-scroller-button"]')
        const f = c?.querySelector("[data-chat-composer-region]")
        if (!b || !f) return false
        return b.dataset.active === "true" && b.getBoundingClientRect().bottom <= f.getBoundingClientRect().top + 1
      },
      undefined,
      { timeout: 8_000 },
    )
  }
  const assertComposerStationary = (before, after, label) => {
    for (const key of ["left", "right", "top", "bottom", "width", "height"]) {
      assert.ok(
        Math.abs(before.box[key] - after.box[key]) <= 1,
        `${label}: composer box ${key} moved ${after.box[key] - before.box[key]}px`,
      )
    }
    for (const key of ["left", "right", "top", "bottom", "width", "height"]) {
      assert.ok(
        Math.abs(before.input[key] - after.input[key]) <= 1,
        `${label}: composer input ${key} moved ${after.input[key] - before.input[key]}px`,
      )
    }
  }
  const permission = {
    status: "attention",
    statusNote: "permission: Bash",
    statusDetail: "Bash command\nrm -rf build",
  }

  // idle -> presence -> idle, at the end and from a mid-thread reader anchor.
  setLive(null)
  await waitRequests(0)
  await waitPresence(false)
  await scrollEnd()
  const idleDock = await waitDockEnd()
  assert.equal(idleDock.presence, 0, "idle dock: presence height is zero")
  assert.equal(idleDock.request, 0, "idle dock: no request is rendered")
  assert.ok(Math.abs(idleDock.inset - idleDock.footer) <= 1, "idle dock: inset matches the footer")

  setLive({ status: "working", statusNote: "running tools" })
  await waitPresence(true)
  const withPresence = await waitDockEnd()
  assert.equal(withPresence.active, true, "presence at end: overlay is active")
  assert.ok(withPresence.presence >= 28, `presence at end: trigger height ${withPresence.presence}px`)
  assert.equal(withPresence.panelOpen, false, "presence at end: panel is closed")
  assert.ok(
    Math.abs(withPresence.footer - idleDock.footer - withPresence.presence) <= 1,
    `presence at end: footer grew by ${withPresence.footer - idleDock.footer}px for a ${withPresence.presence}px trigger`,
  )
  assert.ok(withPresence.lastVisible, "presence at end: last message stays visible")
  assert.ok(!withPresence.endActive || withPresence.buttonClear, "presence at end: the scroll-to-end button is hidden or above the footer")
  assert.ok(withPresence.distance <= 2, `presence at end: reader is ${withPresence.distance}px from the bottom`)

  setLive(null)
  await waitPresence(false)
  const idleAfterPresence = await waitDockEnd()
  assert.equal(idleAfterPresence.presence, 0, "idle after presence: presence collapses to zero")
  assert.ok(Math.abs(idleAfterPresence.footer - idleDock.footer) <= 1, "idle after presence: footer returns to its idle height")
  assert.ok(idleAfterPresence.lastVisible && (!idleAfterPresence.endActive || idleAfterPresence.buttonClear), "idle after presence: end controls remain visible")

  await page.evaluate(() => {
    const v = document.querySelector('[data-slot="message-scroller-viewport"]')
    v.scrollTop = Math.round(v.scrollHeight * 0.4)
  })
  await settle(page)
  await assertClearButton("presence mid-thread")
  const presenceRef = await readerRef()
  setLive({ status: "working" })
  await waitPresence(true)
  await waitInset()
  await assertReader(presenceRef, "idle -> presence mid-thread")
  setLive(null)
  await waitPresence(false)
  await waitInset()
  await assertReader(presenceRef, "presence -> idle mid-thread")

  // idle -> request -> idle, at the end and from a mid-thread reader anchor.
  await scrollEnd()
  const idleBeforeRequest = await waitDockEnd()
  setLive(permission)
  await waitRequests(1)
  await waitPresence(true)
  const withRequest = await waitDockEnd()
  assert.ok(withRequest.request > 0, `request appears: card height ${withRequest.request}px`)
  assert.ok(withRequest.presence >= 28, `request appears: presence row stays ${withRequest.presence}px`)
  assert.ok(
    withRequest.footer > idleBeforeRequest.footer + withRequest.presence,
    "request appears: measured footer includes the request",
  )
  assert.ok(Math.abs(withRequest.inset - withRequest.footer) <= 1, "request appears: inset matches the footer")
  assert.ok(withRequest.lastVisible, "request appears: last message stays visible")
  assert.ok(!withRequest.endActive || withRequest.buttonClear, "request appears: scroll-to-end button is hidden or clears the footer")
  assert.ok(withRequest.distance <= 2, `request appears: reader is ${withRequest.distance}px from the bottom`)

  setLive(null)
  await waitRequests(0)
  await waitPresence(false)
  const idleAfterRequest = await waitDockEnd()
  assert.equal(idleAfterRequest.request, 0, "idle after request: request card is gone")
  assert.equal(idleAfterRequest.presence, 0, "idle after request: presence collapses")
  assert.ok(Math.abs(idleAfterRequest.footer - idleBeforeRequest.footer) <= 1, "idle after request: footer returns to idle")

  await page.evaluate(() => {
    const v = document.querySelector('[data-slot="message-scroller-viewport"]')
    v.scrollTop = Math.round(v.scrollHeight * 0.4)
  })
  await settle(page)
  await assertClearButton("request mid-thread")
  const requestRef = await readerRef()
  setLive(permission)
  await waitRequests(1)
  await waitInset()
  await assertReader(requestRef, "idle -> request mid-thread")
  setLive(null)
  await waitRequests(0)
  await waitInset()
  await assertReader(requestRef, "request -> idle mid-thread")

  // presence -> presence + request.
  await scrollEnd()
  setLive({ status: "working" })
  await waitPresence(true)
  const presenceOnly = await waitDockEnd()
  await page.evaluate(() => {
    const v = document.querySelector('[data-slot="message-scroller-viewport"]')
    v.scrollTop = Math.round(v.scrollHeight * 0.4)
  })
  await settle(page)
  await assertClearButton("presence + request mid-thread")
  const bothRef = await readerRef()
  setLive(permission)
  await waitRequests(1)
  await waitInset()
  await assertReader(bothRef, "presence -> presence + request mid-thread")
  await scrollEnd()
  const presenceAndRequest = await waitDockEnd()
  assert.ok(presenceAndRequest.request > 0 && presenceAndRequest.presence >= 28, "presence + request: both rows render")
  assert.ok(
    Math.abs(presenceAndRequest.footer - presenceOnly.footer - presenceAndRequest.request) <= 1,
    `presence + request: footer grew by ${presenceAndRequest.footer - presenceOnly.footer}px for a ${presenceAndRequest.request}px request`,
  )
  assert.ok(Math.abs(presenceAndRequest.inset - presenceAndRequest.footer) <= 1, "presence + request: inset matches footer")
  assert.ok(presenceAndRequest.lastVisible && (!presenceAndRequest.endActive || presenceAndRequest.buttonClear), "presence + request: end controls clears the dock")
  assert.ok(presenceAndRequest.distance <= 2, "presence + request: reader stays at the end")
  setLive({ status: "working" })
  await waitRequests(0)
  const presenceAgain = await waitDockEnd()
  assert.ok(Math.abs(presenceAgain.footer - presenceOnly.footer) <= 1, "presence + request -> presence: footer returns")

  // collapsed -> expanded -> collapsed leaves the measured footer and composer in place.
  const collapsedBefore = await geometry()
  await page.locator("[data-presence-line]").click()
  await page.locator("[data-presence-dropup]").waitFor({ state: "visible" })
  await page.waitForTimeout(300)
  await settle(page)
  const expanded = await geometry()
  assert.equal(expanded.panelOpen, true, "expanded dock: portal panel renders")
  assert.ok(expanded.shell && expanded.surface, "expanded dock: shell and surface exist")
  assert.ok(expanded.shell.height > 0, "expanded dock: panel has height")
  assert.ok(Math.abs(expanded.shell.top - expanded.surface.top) <= 1, "expanded dock: surface extends to the panel top")
  assert.ok(Math.abs(expanded.surface.left - expanded.shell.left) <= 1 && Math.abs(expanded.surface.right - expanded.shell.right) <= 1, "expanded dock: surface shares panel edges")
  assert.ok(Math.abs(expanded.surface.bottom - expanded.box.bottom) <= 1, "expanded dock: surface continues into the composer")
  assert.ok(
    Math.abs(expanded.footer - collapsedBefore.footer) <= 1 && Math.abs(expanded.inset - collapsedBefore.inset) <= 1,
    "expanded dock: opening the portalled panel leaves the measured footer unchanged",
  )
  assertComposerStationary(collapsedBefore, expanded, "expanded dock")
  assert.ok(expanded.distance <= 2 && expanded.lastVisible && (!expanded.endActive || expanded.buttonClear), "expanded dock: end follow and scroll button stay intact")

  await page.keyboard.press("Escape")
  await page.waitForFunction(() => !document.querySelector("[data-expand-popover-shell]"), undefined, { timeout: 5_000 })
  await settle(page)
  const collapsedAgain = await geometry()
  assert.equal(collapsedAgain.panelOpen, false, "collapsed again: panel unmounts")
  assert.ok(
    Math.abs(collapsedAgain.footer - collapsedBefore.footer) <= 1 && Math.abs(collapsedAgain.inset - collapsedBefore.inset) <= 1,
    "collapsed again: measured footer returns to its unchanged height",
  )
  assertComposerStationary(collapsedBefore, collapsedAgain, "collapsed dock")

  await page.evaluate(() => {
    const v = document.querySelector('[data-slot="message-scroller-viewport"]')
    v.scrollTop = Math.round(v.scrollHeight * 0.4)
  })
  await settle(page)
  const panelRef = await readerRef()
  await page.locator("[data-presence-line]").click()
  await page.locator("[data-presence-dropup]").waitFor({ state: "visible" })
  await page.waitForTimeout(300)
  await settle(page)
  await assertReader(panelRef, "collapsed -> expanded mid-thread")
  await page.keyboard.press("Escape")
  await page.waitForFunction(() => !document.querySelector("[data-expand-popover-shell]"), undefined, { timeout: 5_000 })
  await settle(page)
  await assertReader(panelRef, "expanded -> collapsed mid-thread")

  // composer growth while the panel is open.
  await scrollEnd()
  const growthBase = await waitDockEnd()
  await page.locator("[data-presence-line]").click()
  await page.locator("[data-presence-dropup]").waitFor({ state: "visible" })
  await page.waitForTimeout(300)
  await settle(page)
  const beforeGrowth = await geometry()
  await page.locator("[data-composer-input]").fill("Draft line one\nDraft line two\nDraft line three\nDraft line four")
  await page.waitForFunction(
    (initial) =>
      parseFloat(getComputedStyle(document.querySelector("[data-chat-canvas]")).getPropertyValue("--chat-composer-inset")) >
      initial + 20,
    beforeGrowth.inset,
    { timeout: 8_000 },
  )
  const grown = await waitDockEnd()
  assert.equal(grown.panelOpen, true, "composer growth open: panel stays open")
  assert.ok(grown.footer > beforeGrowth.footer + 20, "composer growth open: footer grows with the composer")
  assert.ok(Math.abs(grown.inset - grown.footer) <= 1, "composer growth open: inset matches the footer")
  assert.ok(grown.shell && grown.surface && Math.abs(grown.shell.top - grown.surface.top) <= 1, "composer growth open: panel stays attached to the trigger")
  assert.ok(grown.lastVisible && (!grown.endActive || grown.buttonClear), "composer growth open: end controls stay clear")
  await page.keyboard.press("Escape")
  await page.waitForFunction(() => !document.querySelector("[data-expand-popover-shell]"), undefined, { timeout: 5_000 })
  await settle(page)
  const grownClosed = await geometry()
  assert.equal(grownClosed.panelOpen, false, "composer growth closed: panel closes")
  assert.ok(
    Math.abs(grownClosed.footer - grown.footer) <= 1 && Math.abs(grownClosed.inset - grown.inset) <= 1,
    "composer growth closed: closing the panel leaves the grown measured footer unchanged",
  )
  await page.locator("[data-composer-input]").fill("")
  await page.waitForFunction(
    (initial) =>
      Math.abs(
        parseFloat(getComputedStyle(document.querySelector("[data-chat-canvas]")).getPropertyValue("--chat-composer-inset")) -
          initial,
      ) <= 1,
    growthBase.inset,
    { timeout: 8_000 },
  )
  await waitDockEnd()

  // request growth while the panel is open.
  setLive(permission)
  await waitRequests(1)
  const shortRequest = await waitDockEnd()
  await page.locator("[data-presence-line]").click()
  await page.locator("[data-presence-dropup]").waitFor({ state: "visible" })
  await page.waitForTimeout(300)
  await settle(page)
  const requestPanel = await geometry()
  assert.equal(requestPanel.panelOpen, true, "request panel open: panel renders")
  assert.ok(
    Math.abs(requestPanel.footer - shortRequest.footer) <= 1 && Math.abs(requestPanel.inset - shortRequest.inset) <= 1,
    "request panel open: opening the panel leaves the measured footer unchanged",
  )
  setLive({
    ...permission,
    statusDetail: `Bash command\n${Array.from({ length: 30 }, (_, index) => `rm -rf build/path-${index + 1}-a-very-long-captured-command-line-name`).join("\n")}`,
  })
  await page.waitForFunction(
    (minimum) => (document.querySelector("[data-operator-request-card]")?.getBoundingClientRect().height ?? 0) > minimum,
    requestPanel.request + 20,
    { timeout: 15_000 },
  )
  const requestGrown = await waitDockEnd()
  assert.equal(requestGrown.panelOpen, true, "request growth open: panel stays open")
  assert.ok(requestGrown.request > requestPanel.request + 20, "request growth open: request card grows")
  assert.ok(requestGrown.footer > requestPanel.footer + 20, "request growth open: measured footer grows with the request")
  assert.ok(Math.abs(requestGrown.inset - requestGrown.footer) <= 1, "request growth open: inset matches footer")
  assert.ok(requestGrown.shell && requestGrown.surface && Math.abs(requestGrown.shell.top - requestGrown.surface.top) <= 1, "request growth open: panel remains attached")
  assert.ok(requestGrown.lastVisible && (!requestGrown.endActive || requestGrown.buttonClear), "request growth open: end controls stay clear")
  assert.ok(requestGrown.distance <= 2, "request growth open: reader stays at the end")
  await page.keyboard.press("Escape")
  await page.waitForFunction(() => !document.querySelector("[data-expand-popover-shell]"), undefined, { timeout: 5_000 })
  await settle(page)
  const requestGrownClosed = await geometry()
  assert.equal(requestGrownClosed.panelOpen, false, "request growth closed: panel closes")
  assert.ok(
    Math.abs(requestGrownClosed.footer - requestGrown.footer) <= 1 &&
      Math.abs(requestGrownClosed.inset - requestGrown.inset) <= 1,
    "request growth closed: closing the panel leaves the grown measured footer unchanged",
  )

  setLive(null)
  await waitRequests(0)
  await waitPresence(false)
  const idleFinal = await waitDockEnd()
  assert.equal(idleFinal.presence, 0, "final idle: presence collapses")
  assert.equal(idleFinal.request, 0, "final idle: request disappears")
  assert.ok(Math.abs(idleFinal.footer - idleDock.footer) <= 1, "final idle: measured footer returns to the idle height")

  // A remembered row that never appears must expire instead of searching forever.
  const channelKey = JSON.stringify(["s:xx", null, null, "channel", null, "test:tmux"])
  await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    viewport.scrollTop = Math.max(0, viewport.scrollHeight * 0.5)
  })
  await settle(page)
  await page.getByRole("tab", { name: "All events" }).click()
  await settle(page)
  await page.evaluate(async (key) => {
    const stick = await import("/src/lib/stick.ts")
    stick.remember(key, { atEnd: false, anchorId: "missing-row", anchorTop: 0 })
  }, channelKey)
  await page.getByRole("tab", { name: "Channel" }).click()
  await page.waitForFunction(
    () => document.querySelector('[data-slot="message-scroller-viewport"]')?.dataset.restoring === "true",
    undefined,
    { timeout: 4_000 },
  )
  await page.waitForFunction(
    () => document.querySelector('[data-slot="message-scroller-viewport"]')?.dataset.restoring !== "true",
    undefined,
    { timeout: 5_000 },
  )
  const restoreExpired = await page.evaluate(
    () => document.querySelector('[data-slot="message-scroller-viewport"]')?.dataset.restoring !== "true",
  )
  assert.equal(restoreExpired, true, "a missing remembered row kept searching past the deadline")

  // A reader gesture cancels a pending restore immediately.
  await page.getByRole("tab", { name: "All events" }).click()
  await settle(page)
  await page.evaluate(async (key) => {
    const stick = await import("/src/lib/stick.ts")
    stick.remember(key, { atEnd: false, anchorId: "missing-row", anchorTop: 0 })
  }, channelKey)
  await page.getByRole("tab", { name: "Channel" }).click()
  await page.waitForFunction(
    () => document.querySelector('[data-slot="message-scroller-viewport"]')?.dataset.restoring === "true",
    undefined,
    { timeout: 4_000 },
  )
  await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }))
  })
  await page.waitForFunction(
    () => document.querySelector('[data-slot="message-scroller-viewport"]')?.dataset.restoring !== "true",
    undefined,
    { timeout: 1_000 },
  )
  const restoreCancelled = await page.evaluate(
    () => document.querySelector('[data-slot="message-scroller-viewport"]')?.dataset.restoring !== "true",
  )
  assert.equal(restoreCancelled, true, "a wheel gesture did not cancel the pending restore")
  // XTRM-1042: a lane width change while the reader is scrolled up keeps the anchored row in place,
  // and the thread lane, the composer and the lane variable agree.
  const widthBefore = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    viewport.scrollTop = Math.round(viewport.scrollHeight * 0.4)
    return new Promise((resolve) =>
      setTimeout(() => {
        const viewportTop = viewport.getBoundingClientRect().top
        const items = Array.from(document.querySelectorAll('[data-slot="message-scroller-item"]'))
        const anchor = items.find((item) => item.getBoundingClientRect().top >= viewportTop)
        window.__widthAnchorId = anchor.dataset.messageId
        const content = document.querySelector('[data-slot="message-scroller-content"]')
        const composer = document.querySelector("textarea").closest(".xtrm-lane")
        resolve({
          top: anchor.getBoundingClientRect().top - viewportTop,
          lane: getComputedStyle(document.documentElement).getPropertyValue("--chat-lane").trim(),
          contentInner: content.getBoundingClientRect().width - 96,
          composer: composer.getBoundingClientRect().width,
        })
      }, 400),
    )
  })
  assert.equal(widthBefore.lane, "46rem", "default lane is Comfortable 46rem")
  assert.ok(Math.abs(widthBefore.contentInner - 736) < 1 && Math.abs(widthBefore.composer - 736) < 1, `Comfortable lane ${widthBefore.contentInner}px and composer ${widthBefore.composer}px are not both 46rem`)
  await page.getByRole("button", { name: /^Settings: / }).click()
  await page.getByRole("radiogroup", { name: "Chat width" }).getByRole("radio", { name: "Wide" }).click()
  await page.waitForTimeout(700)
  const widthAfter = await page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    const viewportTop = viewport.getBoundingClientRect().top
    const anchor = Array.from(document.querySelectorAll('[data-slot="message-scroller-item"]')).find(
      (item) => item.dataset.messageId === window.__widthAnchorId,
    )
    const content = document.querySelector('[data-slot="message-scroller-content"]')
    const composer = document.querySelector("textarea").closest(".xtrm-lane")
    return {
      top: anchor ? anchor.getBoundingClientRect().top - viewportTop : null,
      lane: getComputedStyle(document.documentElement).getPropertyValue("--chat-lane").trim(),
      contentInner: content.getBoundingClientRect().width - 96,
      composer: composer.getBoundingClientRect().width,
      stored: localStorage.getItem("threads-chat-width"),
    }
  })
  const widthDrift = widthAfter.top === null ? Infinity : widthAfter.top - widthBefore.top
  assert.ok(Math.abs(widthDrift) < 2, `anchor drifted ${widthDrift}px after a width change (expected < 2px)`)
  assert.equal(widthAfter.lane, "72rem")
  assert.equal(widthAfter.stored, "wide")
  // Wide (72rem) clamps to the column at 1440px; the 10px difference is the thread's scrollbar gutter.
  assert.ok(widthAfter.contentInner > widthBefore.contentInner + 200, "Wide did not widen the lane")
  assert.ok(Math.abs(widthAfter.contentInner - widthAfter.composer) <= 16, `lane ${widthAfter.contentInner}px and composer ${widthAfter.composer}px differ`)
  await page.keyboard.press("Escape")

  assert.equal(errors.length, 0, `console errors: ${errors.join(" | ")}`)

  console.log(
    JSON.stringify(
      {
        anchor: before.id,
        drift,
        appendedInView: after.addedTop !== null && after.addedTop <= after.viewportHeight,
        bottomDistance: bottomAfter.distance,
        smoothDistance: smoothAfter.distance,
        resizedDistance: resizedAfter.distance,
        before,
        after,
        bottomBefore,
        bottomAfter,
        smoothAfter,
        resizedAfter,
        widthBefore,
        widthAfter,
      },
      null,
      2,
    ),
  )
} finally {
  await browser.close()
  await server.close()
}
