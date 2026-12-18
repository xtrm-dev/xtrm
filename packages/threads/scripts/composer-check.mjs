// Composer browser check (XTRM-1054, XTRM-1056).
//
// Runs the app in-process with a mocked API (its own port, stopped at the end) and, for 1440 and 390
// wide, dark and light (the theme is set through localStorage, which is what the viewer reads),
// asserts the Claude-Desktop-shaped composer:
// - an empty composer reserves ONE text row: 56px high at 16/24, and still grows with content up to a cap,
//   after which the text scrolls inside its column, clear of the send button and the box's bottom inset;
// - the To selector sits in a row BELOW the box, outside it, right-aligned;
// - the box carries no border and no ring in any palette, preset, theme or state (XTRM-1087): a fill
//   step from the canvas where the palette has one, and a slight drop shadow that focus deepens;
// - send is a 32px hit area around a 16px glyph, centred on the text line and anchored to the last
//   line when the box grows, its right inset equal to the text's left inset;
// - the under-row shows the target's model and bare effort at 14px, 12px apart, its right edge on the
//   send button's right edge, updates with the target, and omits what the runtime does not report;
// - the box's gaps are equal: box top to the text line equals the text line to the box bottom, and the
//   send button is centred with equal top, bottom and right gaps (XTRM-1087);
// - the PAINTED ink is centred too, not just the line box: the placeholder's and a typed line's ink band
//   (cap to descender) sits within 1px of the box centre and within 1px of the send glyph's band, which
//   is what the operator sees (XTRM-1087, optical centring);
// - a context ring sits beside the model name with its fraction and its accessible name, and no ring
//   is drawn when the agent reports no usage (XTRM-1087);
// - every palette and preset, dark and light, draws neither border nor ring, and still separates the box;
// - no console error.
import assert from "node:assert/strict"
import { createServer } from "vite"
import { chromium } from "playwright"

const PORT = 5293
const SESSION = "xx"
const T0 = Date.now() - 60 * 60_000

function agent(index, name, provider, model, thinkingLevel, context = null) {
  return {
    id: `%${index}`, paneId: `%${index}`, panePid: index, piPid: index, provider,
    tmuxSession: SESSION, windowIndex: 0, windowId: "@0", windowName: "w0", paneIndex: index,
    name, title: "", cwd: `/home/u/${name}`,
    sessionFile: `/tmp/${name}.jsonl`, sessionId: `s${index}`, sessionName: name,
    model, thinkingLevel, role: "worker", modifiedAt: Date.now(),
    lastWriteAt: Date.now(), eventCount: 0, status: "idle", statusNote: null, statusDetail: null,
    context,
  }
}

// One Pi target that reports an effort and a context fraction, one Claude target that reports neither:
// the row must show both shapes, and only the Pi target draws a ring.
const PI = agent(1, "agent-pi", "pi", "anthropic/claude-sonnet-4-5", "high", { used: 92_000, window: 200_000 })
const CLAUDE = agent(2, "agent-claude", "claude", "claude-opus-4-5", null, null)
const agents = [PI, CLAUDE]
const events = [
  { id: "%1:0", agentId: "%1", agentName: PI.name, seq: 0, at: T0, kind: "user", role: "user", summary: "hi", onBranch: true, text: "hi" },
  { id: "%1:1", agentId: "%1", agentName: PI.name, seq: 1, at: T0 + 5_000, kind: "assistant", role: "assistant", summary: "hello", onBranch: true, text: "hello", parts: [{ type: "text", text: "hello" }], stopReason: "stop" },
]

// The painted ink band of one element, measured on the rendered pixels: the element is rasterised, the
// image is decoded through a canvas, and rows that differ from the region's modal colour by more than 90
// (sum of channel differences) count as ink. Text is scanned in the box's left columns and the send glyph
// inside the button's inner area, so the rounded corners never register. This is the measurement the
// operator makes with their eye; geometry cannot see it, because a font's descender sits below the line
// box's centre (XTRM-1087).
async function inkBand(page, selector, mode) {
  const shot = await page.locator(selector).first().screenshot({ animations: "disabled" })
  return page.evaluate(
    async ({ b64, mode }) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const canvas = document.createElement("canvas")
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext("2d", { willReadFrequently: true })
      ctx.drawImage(img, 0, 0)
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const at = (x, y) => {
        const index = (y * width + x) * 4
        return [data[index], data[index + 1], data[index + 2]]
      }
      const counts = new Map()
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const key = at(x, y).join(",")
          counts.set(key, (counts.get(key) ?? 0) + 1)
        }
      }
      const bg = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0].split(",").map(Number)
      // The 24px floor clears the 20px composer surface radius at narrow widths (390px: 3% is only ~11px),
      // where the rounded corner exposes the canvas and would otherwise register as ink in the focused state.
      const columnFrom = mode === "text" ? Math.max(24, Math.round(width * 0.03)) : 6
      const columnTo = mode === "text" ? Math.round(width * 0.62) : width - 6
      const rowFrom = mode === "text" ? 0 : 4
      const rowTo = mode === "text" ? height : height - 4
      let top = null
      let bottom = null
      for (let y = rowFrom; y < rowTo; y += 1) {
        for (let x = columnFrom; x < columnTo; x += 1) {
          const [r, g, bl] = at(x, y)
          if (Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(bl - bg[2]) > 90) {
            if (top === null) top = y
            bottom = y
            break
          }
        }
      }
      const ratio = window.devicePixelRatio || 1
      const height1x = height / ratio
      return {
        top: Math.round((top / ratio) * 10) / 10,
        bottom: Math.round((bottom / ratio) * 10) / 10,
        height: Math.round(height1x * 10) / 10,
        topGap: Math.round((top / ratio) * 10) / 10,
        bottomGap: Math.round((height1x - bottom / ratio) * 10) / 10,
      }
    },
    { b64: shot.toString("base64"), mode },
  )
}

const read = (page) =>
  page.evaluate(() => {
    const box = document.querySelector(".xtrm-composer-box")
    const input = document.querySelector("[data-composer-input]")
    const under = document.querySelector("[data-composer-under-row]")
    const hint = under?.querySelector("span")
    const group = document.querySelector("[data-composer-target-meta]")
    const model = document.querySelector("[data-composer-target-model]")
    const effort = document.querySelector("[data-composer-target-effort]")
    const selector = under?.querySelector("button[aria-expanded]")
    const controls = document.querySelector("[data-composer-controls]")
    const attach = document.querySelector("[data-composer-attach-slot]")
    const send = controls?.querySelector("button")
    const canvas = box?.closest("[data-chat-canvas]") ?? box?.closest(".bg-canvas")
    const rect = (node) => (node ? node.getBoundingClientRect() : null)
    const boxRect = rect(box)
    const underRect = rect(under)
    const groupRect = rect(group)
    const sendRect = rect(send)
    const glyphRect = rect(send?.querySelector("svg"))
    const inputRect = rect(input)
    const style = getComputedStyle(box)
    const surface = document.querySelector("[data-composer-dock-surface]")
    const surfaceStyle = getComputedStyle(surface)
    const boxStyle = getComputedStyle(box)
    const shadows = [...document.querySelectorAll("[data-composer-dock], [data-composer-dock] *")]
      .filter((node) => {
        const shadow = getComputedStyle(node).boxShadow
        return shadow && shadow !== "none" && !/rgba?\([^)]*\/ 0\)/.test(shadow)
      })
      .map((node) => node.getAttribute("data-composer-dock-surface") !== null ? "surface" : node.className || node.tagName)
    return {
      surfaceCount: document.querySelectorAll("[data-composer-dock-surface]").length,
      surface: surface ? Math.round(surface.getBoundingClientRect().height * 10) / 10 : null,
      surfaceTop: surface ? Math.round(surface.getBoundingClientRect().top * 10) / 10 : null,
      surfaceLeft: surface ? Math.round(surface.getBoundingClientRect().left * 10) / 10 : null,
      surfaceRight: surface ? Math.round(surface.getBoundingClientRect().right * 10) / 10 : null,
      shadows,
      boxFill: boxStyle.backgroundColor,
      boxShadow: boxStyle.boxShadow,
      boxBorderWidth: [boxStyle.borderTopWidth, boxStyle.borderRightWidth, boxStyle.borderBottomWidth, boxStyle.borderLeftWidth]
        .map((value) => parseFloat(value) || 0)
        .reduce((sum, value) => sum + value, 0),
      surfaceRadius: surface ? surfaceStyle.borderTopLeftRadius : null,
      box: Math.round(boxRect.height * 10) / 10,
      boxLeft: Math.round(boxRect.left * 10) / 10,
      boxRight: Math.round(boxRect.right * 10) / 10,
      boxBottom: Math.round(boxRect.bottom * 10) / 10,
      input: Math.round(input.getBoundingClientRect().height * 10) / 10,
      line: parseFloat(getComputedStyle(input).lineHeight),
      underTop: Math.round(underRect.top * 10) / 10,
      underInsideBox: box.contains(under),
      groupRight: groupRect ? Math.round(groupRect.right * 10) / 10 : null,
      groupLeft: groupRect ? Math.round(groupRect.left * 10) / 10 : null,
      selectorText: selector?.innerText.replace(/\s+/g, " ").trim() ?? null,
      selectorSize: selector ? getComputedStyle(selector).fontSize : null,
      hintSize: hint ? getComputedStyle(hint).fontSize : null,
      order: group ? [...group.children].filter((node) => !node.hasAttribute("data-composer-menu")).map((node) => node.hasAttribute("data-composer-context") ? "model" : node.hasAttribute("data-composer-target-effort") ? "effort" : node.matches("button[aria-expanded]") ? "target" : node.tagName) : [],
      targetRight: selector ? Math.round(selector.getBoundingClientRect().right * 10) / 10 : null,
      modelTruncated: model ? model.scrollWidth > model.clientWidth + 1 : null,
      promptSize: getComputedStyle(input).fontSize,
      model: model?.innerText.trim() ?? null,
      modelSize: model ? getComputedStyle(model).fontSize : null,
      effort: effort?.innerText.trim() ?? null,
      effortSize: effort ? getComputedStyle(effort).fontSize : null,
      gap: model && effort ? Math.round((effort.getBoundingClientRect().left - model.getBoundingClientRect().right) * 10) / 10 : null,
      controlsInsideBox: controls ? box.contains(controls) : false,
      attachEmpty: attach ? attach.children.length === 0 && !attach.textContent.trim() : false,
      sendInsideBox: sendRect ? sendRect.bottom <= boxRect.bottom + 0.5 && sendRect.right <= boxRect.right + 0.5 : false,
      sendW: Math.round(sendRect.width * 10) / 10,
      sendH: Math.round(sendRect.height * 10) / 10,
      glyphRight: glyphRect ? Math.round(glyphRect.right * 10) / 10 : null,
      glyph: glyphRect ? Math.round(glyphRect.width * 10) / 10 : null,
      sendRightInset: Math.round((boxRect.right - sendRect.right) * 10) / 10,
      // The textarea spans the box and owns its own padding, so the text starts at its paddingLeft.
      textLeftInset: Math.round((inputRect.left - boxRect.left + parseFloat(getComputedStyle(input).paddingLeft)) * 10) / 10,
      sendCentre: Math.round((sendRect.top + sendRect.height / 2 - boxRect.top) * 10) / 10,
      // The textarea owns the box padding, so the first text line starts paddingTop below its top.
      lineCentre: Math.round((inputRect.top + parseFloat(getComputedStyle(input).paddingTop) + parseFloat(getComputedStyle(input).lineHeight) / 2 - boxRect.top) * 10) / 10,
      sendBottomGap: Math.round((boxRect.bottom - sendRect.bottom) * 10) / 10,
      inputBottomGap: Math.round((boxRect.bottom - inputRect.bottom) * 10) / 10,
      inputToSend: Math.round((sendRect.left - inputRect.right) * 10) / 10,
      inputScrolls: input.scrollHeight > input.clientHeight + 1,
      underRight: groupRect ? Math.round(groupRect.right * 10) / 10 : null,
      hintLeft: hint ? Math.round(hint.getBoundingClientRect().left * 10) / 10 : null,
      fill: surfaceStyle.backgroundColor,
      overlay: canvas ? canvas.dataset.chatOverlayActive === "true" : false,
      canvas: canvas ? getComputedStyle(canvas).backgroundColor : null,
      shadow: surfaceStyle.boxShadow,
      filter: surfaceStyle.backdropFilter || surfaceStyle.webkitBackdropFilter || "none",
      // XTRM-1087: the dock surface carries no border and no ring; only a drop shadow may follow it.
      borderWidth: [surfaceStyle.borderTopWidth, surfaceStyle.borderRightWidth, surfaceStyle.borderBottomWidth, surfaceStyle.borderLeftWidth]
        .map((value) => parseFloat(value) || 0)
        .reduce((sum, value) => sum + value, 0),
      hasInset: surfaceStyle.boxShadow.includes("inset"),
      shadowAlphas: [...style.boxShadow.matchAll(/rgba?\(([^)]+)\)/g)].map((match) => {
        const parts = match[1].split(/[\s,/]+/).filter(Boolean)
        return parts.length >= 4 ? Number(parts[3]) : 1
      }),
      // The two gaps SUCCESS(1) names: box top to the text line, and the text line to the box bottom.
      textTopGap: Math.round((inputRect.top + parseFloat(getComputedStyle(input).paddingTop) - boxRect.top) * 10) / 10,
      textBottomGap:
        Math.round(
          (boxRect.bottom - (inputRect.top + parseFloat(getComputedStyle(input).paddingTop) + parseFloat(getComputedStyle(input).lineHeight))) * 10,
        ) / 10,
      sendTopGap: Math.round((sendRect.top - boxRect.top) * 10) / 10,
      // The two controls' names (XTRM-1153, #523 review): the aria-label for the screen reader, the title
      // for the pointer, matching the pattern the Stop control already used.
      sendLabel: send?.getAttribute("aria-label") ?? null,
      sendTitle: send?.getAttribute("title") ?? null,
      // The context ring beside the model name.
      ring: (() => {
        const node = document.querySelector("[data-context-ring]")
        if (!node) return null
        const ringRect = node.getBoundingClientRect()
        return {
          label: node.getAttribute("aria-label"),
          title: node.getAttribute("title"),
          percent: Number(node.getAttribute("data-context-percent")),
          width: Math.round(ringRect.width * 10) / 10,
          height: Math.round(ringRect.height * 10) / 10,
          colour: getComputedStyle(node).color,
          left: Math.round(ringRect.left * 10) / 10,
          modelLeft: model ? Math.round(model.getBoundingClientRect().left * 10) / 10 : null,
        }
      })(),
      focused: document.activeElement?.hasAttribute("data-composer-input") ?? false,
    }
  })

/** The largest alpha in a computed box-shadow, or 0 when there is none. */
function shadowAlpha(shadow) {
  const alphas = [...shadow.matchAll(/rgba?\(([^)]+)\)/g)].map((match) => {
    const parts = match[1].split(/[\s,/]+/).filter(Boolean)
    return parts.length >= 4 ? Number(parts[3]) : 1
  })
  return alphas.length ? Math.max(...alphas) : 0
}

const server = await createServer({ root: process.cwd(), logLevel: "error", server: { host: "127.0.0.1", port: PORT, strictPort: true } })
await server.listen()
const base = `http://127.0.0.1:${PORT}`
const browser = await chromium.launch({ headless: true })
const shots = []

try {
  for (const width of [1440, 390]) {
    for (const theme of ["dark", "light"]) {
      const label = `${width} ${theme}`
      const context = await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 900 } })
      // The viewer's theme comes from localStorage, not from prefers-color-scheme: colorScheme alone
      // left every "light" pass rendering the dark Threads values.
      await context.addInitScript((value) => localStorage.setItem("threads-theme", value), theme)
      const page = await context.newPage()
      const errors = []
      page.on("console", (message) => message.type() === "error" && errors.push(message.text()))
      page.on("pageerror", (error) => errors.push(String(error)))
      await page.route("**/api/**", async (route) => {
        const url = new URL(route.request().url())
        const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
        if (url.pathname === "/api/sessions") return json({ sessions: [{ name: SESSION, agents, capturedAt: Date.now() }], capturedAt: Date.now() })
        // Boot probes: no host stream, empty topology.
        if (url.pathname === "/api/host") return json({})
        if (url.pathname === "/api/topology") return json({ windows: [], roles: [], repos: [], errors: [] })
        if (url.pathname !== "/api/thread") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
        const meta = { session: SESSION, version: "v1", agents, capturedAt: Date.now() }
        if (url.searchParams.get("meta") === "1") return json(meta)
        return json({ ...meta, events, cursor: events.length, revision: "r1", hasEarlier: false, earlier: null, earlierTurns: 0 })
      })
      await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
      await page.locator("[data-composer-input]").waitFor({ state: "visible" })
      await page.waitForTimeout(300)

      // 1. One empty row, and the box still grows with content.
      const empty = await read(page)
      // Operator, 2026-11-26: one text row, 56px high: 16/24 text in a 4px-padded column, 12px row inset.
      assert.ok(Math.abs(empty.box - 56) <= 1, `${label}: the empty box is 56px high (${empty.box}px)`)
      assert.equal(empty.line, 24, `${label}: the prompt line is 24px high (line ${empty.line}px)`)
      assert.equal(empty.surfaceCount, 1, `${label}: exactly one dock surface is rendered`)
      assert.equal(empty.surface, empty.box, `${label}: the dock surface is the composer box's height (${empty.surface} vs ${empty.box})`)
      assert.ok(Math.abs(empty.surfaceTop - empty.boxBottom + empty.box) <= 1, `${label}: the standalone dock surface sits on the composer box`)
      assert.ok(Math.abs(empty.surfaceLeft - empty.boxLeft) <= 1 && Math.abs(empty.surfaceRight - empty.boxRight) <= 1, `${label}: the dock surface shares the composer lane edges`)
      assert.deepEqual(empty.shadows, ["surface"], `${label}: exactly one outer shadow is rendered (${empty.shadows.join(",")})`)
      assert.equal(empty.boxFill, "rgba(0, 0, 0, 0)", `${label}: the inner composer box paints no fill (${empty.boxFill})`)
      assert.equal(empty.boxShadow, "none", `${label}: the inner composer box paints no shadow (${empty.boxShadow})`)
      assert.equal(empty.boxBorderWidth, 0, `${label}: the inner composer box has no border (${empty.boxBorderWidth}px)`)
      assert.equal(empty.promptSize, "16px", `${label}: the prompt text is 16px (${empty.promptSize})`)
      assert.ok(Math.abs(empty.sendBottomGap - 12) <= 1, `${label}: one line: send sits 12px above the box's bottom (gap ${empty.sendBottomGap}px)`)
      // SUCCESS(1): the ink is centred, and the box's own insets stay symmetric. The LINE box is off centre by
      // design — 0.75px more padding below — because the painted band (cap to descender) is not centred in a
      // centred line box; the ink assertions below are the binding ones (XTRM-1087, optical centring).
      assert.ok(
        Math.abs(empty.textTopGap - empty.textBottomGap) <= 1.5,
        `${label}: the text line is optically offset by at most 0.75px (top ${empty.textTopGap}px vs bottom ${empty.textBottomGap}px)`,
      )
      assert.ok(
        Math.abs(empty.sendTopGap - empty.sendBottomGap) <= 1,
        `${label}: the send button is centred in the box (${empty.sendTopGap}px above vs ${empty.sendBottomGap}px below)`,
      )
      assert.ok(
        Math.abs(empty.sendRightInset - empty.textLeftInset) <= 1,
        `${label}: the send's right gap equals the text's left gap (${empty.sendRightInset} vs ${empty.textLeftInset})`,
      )
      // The painted ink, which is what the operator sees: the placeholder's band and the send glyph's band
      // must each be centred within 1px, and the text must sit on the glyph's optical line (XTRM-1087).
      const inkPlaceholder = await inkBand(page, ".xtrm-composer-box", "text")
      const inkSend = await inkBand(page, "[data-composer-controls] button", "send")
      const placeholderCentre = Math.round(((inkPlaceholder.top + inkPlaceholder.bottom) / 2) * 10) / 10
      const sendCentre = Math.round(((inkSend.top + inkSend.bottom) / 2) * 10) / 10
      assert.ok(
        Math.abs(inkPlaceholder.topGap - inkPlaceholder.bottomGap) <= 1,
        `${label}: the placeholder's ink is centred (top ${inkPlaceholder.topGap}px vs bottom ${inkPlaceholder.bottomGap}px)`,
      )
      assert.ok(
        Math.abs(inkSend.topGap - inkSend.bottomGap) <= 1,
        `${label}: the send glyph's ink is centred (top ${inkSend.topGap}px vs bottom ${inkSend.bottomGap}px)`,
      )
      assert.ok(
        Math.abs(placeholderCentre - (inkPlaceholder.height - inkSend.height) / 2 - sendCentre) <= 1.5,
        `${label}: the text and the glyph share an optical line (text ${placeholderCentre} vs glyph ${sendCentre + (inkPlaceholder.height - inkSend.height) / 2})`,
      )
      await page.locator("[data-composer-input]").fill("Message one two")
      await page.waitForTimeout(150)
      const inkTyped = await inkBand(page, ".xtrm-composer-box", "text")
      assert.ok(
        Math.abs(inkTyped.topGap - inkTyped.bottomGap) <= 1,
        `${label}: a typed line's ink is centred (top ${inkTyped.topGap}px vs bottom ${inkTyped.bottomGap}px)`,
      )
      assert.ok(
        Math.abs(inkTyped.top - inkPlaceholder.top) <= 1,
        `${label}: the placeholder and a typed line sit on the same line (${inkPlaceholder.top} vs ${inkTyped.top})`,
      )
      await page.locator("[data-composer-input]").fill("")
      await page.waitForTimeout(120)
      assert.equal(empty.underInsideBox, false, `${label}: the under-row sits outside the box`)
      assert.ok(empty.underTop >= empty.boxBottom, `${label}: the under-row is below the box (${empty.underTop} < ${empty.boxBottom})`)
      await page.locator("[data-composer-input]").fill("one\ntwo\nthree")
      await page.waitForTimeout(150)
      const grown = await read(page)
      assert.ok(grown.box > empty.box + empty.line, `${label}: the box grows with content (${empty.box} -> ${grown.box})`)
      // Anchored to the last line when it grows: the same 12px gap below the button in both states.
      assert.ok(Math.abs(grown.sendBottomGap - 12) <= 1, `${label}: send stays anchored to the last line as the box grows (gap ${grown.sendBottomGap}px)`)
      // Past the height cap the text scrolls inside its own column: it never reaches the box's bottom inset or
      // runs under the send button (operator, 2026-11-26).
      await page.locator("[data-composer-input]").fill(Array.from({ length: 30 }, (_, i) => `line ${i + 1} with enough words to read as a real message`).join("\n"))
      await page.waitForTimeout(150)
      const full = await read(page)
      assert.equal(full.inputScrolls, true, `${label}: a long message scrolls inside the text column`)
      assert.ok(full.inputBottomGap >= 11.5, `${label}: the text column ends at the 12px bottom inset (gap ${full.inputBottomGap}px)`)
      assert.ok(full.inputToSend >= 7.5, `${label}: the text column ends 8px before the send button (${full.inputToSend}px)`)
      assert.ok(Math.abs(full.sendBottomGap - 12) <= 1, `${label}: send keeps its 12px gap at the height cap (gap ${full.sendBottomGap}px)`)
      assert.ok(full.box <= 13 * 16 + 24 + 1, `${label}: the box stops growing at the cap (${full.box}px)`)
      await page.locator("[data-composer-input]").fill("")
      await page.waitForTimeout(150)

      // 2. No visible border at rest: a fill step, or a hairline at most barely visible. Nothing may
      //    hold focus here, or the reading is the focus ring (that was the "hairline 0.18" false alarm).
      await page.evaluate(() => document.querySelector("[data-composer-input]")?.blur())
      await page.waitForTimeout(200)
      const rest = await read(page)
      const restAlpha = shadowAlpha(rest.shadow)
      const step = rest.fill !== rest.canvas
      const want = theme === "dark"
        ? { canvas: "rgb(24, 24, 24)", fill: "rgb(51, 51, 51)" }
        : { canvas: "rgb(244, 244, 245)", fill: "rgb(255, 255, 255)" }
      assert.equal(rest.canvas, want.canvas, `${label}: the ${theme} Threads canvas is applied (${rest.canvas})`)
      if (rest.overlay) {
        assert.match(rest.fill, /\/ 0\.85\)$/, `${label}: the overlay composer uses the 85% glass fill (${rest.fill})`)
      } else {
        assert.equal(rest.fill, want.fill, `${label}: the ${theme} composer fill is applied (${rest.fill})`)
      }
      assert.equal(step, true, `${label}: the fill is a step up from the canvas`)
      // XTRM-1087: the box never draws a border or an inset ring, at rest or focused.
      assert.equal(rest.borderWidth, 0, `${label}: the dock draws no border (${rest.borderWidth}px)`)
      assert.equal(rest.boxBorderWidth, 0, `${label}: the inner composer box draws no border (${rest.boxBorderWidth}px)`)
      assert.equal(rest.hasInset, false, `${label}: the rest state has no inset ring (${rest.shadow})`)
      assert.ok(restAlpha > 0, `${label}: a drop shadow sits behind the dock (alpha ${restAlpha})`)
      assert.deepEqual(rest.shadows, ["surface"], `${label}: exactly one outer shadow is rendered at rest (${rest.shadows.join(",")})`)
      assert.equal(rest.surfaceRadius, "20px", `${label}: the dock uses the composer surface radius (${rest.surfaceRadius})`)
      assert.equal(rest.boxShadow, "none", `${label}: the inner composer box has no shadow at rest (${rest.boxShadow})`)

      // 3. Focus changes the plane, not the outline: no border, no ring, and a visible difference.
      await page.locator("[data-composer-input]").click()
      await page.waitForTimeout(300)
      const focused = await read(page)
      assert.equal(focused.focused, true, `${label}: the input takes focus`)
      if (focused.overlay) {
        assert.match(focused.fill, /\/ 0\.92\)$/, `${label}: the focused overlay composer uses the 92% fill (${focused.fill})`)
      }
      assert.equal(focused.borderWidth, 0, `${label}: focus draws no border (${focused.borderWidth}px)`)
      assert.equal(focused.hasInset, false, `${label}: focus draws no ring (${focused.shadow})`)
      assert.ok(
        focused.fill !== rest.fill || shadowAlpha(focused.shadow) > restAlpha,
        `${label}: focus still changes the box (fill ${rest.fill} -> ${focused.fill}, shadow ${restAlpha} -> ${shadowAlpha(focused.shadow)})`,
      )
      assert.ok(shadowAlpha(focused.shadow) >= restAlpha, `${label}: focus increases the dock elevation (${restAlpha} -> ${shadowAlpha(focused.shadow)})`)
      assert.deepEqual(focused.shadows, ["surface"], `${label}: focus keeps exactly one outer shadow (${focused.shadows.join(",")})`)
      assert.equal(focused.boxShadow, "none", `${label}: focus never adds a shadow to the inner box (${focused.boxShadow})`)

      // 4. Send sits in the text row, inside the box.
      assert.equal(focused.controlsInsideBox, true, `${label}: the controls sit inside the box`)
      assert.equal(focused.sendInsideBox, true, `${label}: send sits inside the box's bottom-right`)

      // 4b. Send geometry (XTRM-1056): a 32px hit area around a 16px glyph, centred on the text line,
      //     with its right inset equal to the text's left inset.
      assert.equal(focused.sendW, 32, `${label}: the send hit area is 32px wide (${focused.sendW})`)
      assert.equal(focused.sendH, 32, `${label}: the send hit area is 32px high (${focused.sendH})`)
      assert.equal(focused.glyph, 16, `${label}: the send glyph is 16px (${focused.glyph})`)
      assert.equal(focused.sendLabel, "Send", `${label}: the send button keeps its aria-label (${focused.sendLabel})`)
      assert.equal(focused.sendTitle, "Send (Enter)", `${label}: the send button names its key in the title (${focused.sendTitle})`)
      assert.ok(Math.abs(focused.sendCentre - focused.lineCentre) <= 1, `${label}: send is centred on the text line (${focused.sendCentre} vs ${focused.lineCentre})`)
      assert.ok(Math.abs(focused.sendRightInset - focused.textLeftInset) <= 1, `${label}: send's right inset equals the text's left inset (${focused.sendRightInset} vs ${focused.textLeftInset})`)

      // 5. The under-row: right-aligned, model + context, bare effort, then the target at 14px (chat text size),
      // 12px apart. The target selector ends the row at the send button's right edge.
      const to = page.locator("[data-composer-under-row] button[aria-expanded]")
      const pick = async (name) => {
        await to.click()
        await page.locator("[data-composer-menu] button", { hasText: name }).click()
        await page.waitForTimeout(150)
      }
      await pick(PI.name)
      const pi = await read(page)
      assert.ok(pi.selectorText?.includes(PI.name), `${label}: the selector names the target (${pi.selectorText})`)
      assert.equal(pi.model, "anthropic/claude-sonnet-4-5", `${label}: the model shows`)
      assert.equal(pi.effort, "high", `${label}: the effort shows as the bare level`)
      assert.deepEqual(pi.order, ["model", "effort", "target"], `${label}: model/context and effort lead, target ends the row`)
      assert.ok(Math.abs(pi.targetRight - pi.underRight) <= 1, `${label}: the target selector ends at the row's right edge`)
      assert.equal(pi.modelTruncated, false, `${label}: the model name is not cut (${pi.model})`)
      assert.ok(Math.abs(parseFloat(pi.selectorSize) - 14) < 0.1, `${label}: the selector uses the chat text size (${pi.selectorSize})`)
      assert.ok(Math.abs(parseFloat(pi.modelSize) - 14) < 0.1, `${label}: the model uses the chat text size (${pi.modelSize})`)
      assert.ok(Math.abs(parseFloat(pi.effortSize) - 14) < 0.1, `${label}: the effort uses the chat text size (${pi.effortSize})`)
      // 6. The target chevron ends at the send glyph's right edge (20px inset), not the hit box edge (12px).
      assert.ok(Math.abs(pi.underRight - pi.glyphRight) <= 1, `${label}: the target chevron ends at the send glyph's right edge (${pi.underRight} vs ${pi.glyphRight})`)
      // The hint sits on the row's left edge, so it takes the same 12px inset the box gives its text.
      if (width >= 700) {
        assert.ok(Math.abs(pi.hintLeft - (pi.boxLeft + 12)) <= 1, `${label}: the hint starts on the box's text inset (${pi.hintLeft} vs ${Math.round((pi.boxLeft + 12) * 10) / 10})`)
        assert.ok(Math.abs(parseFloat(pi.hintSize) - 14) < 0.1, `${label}: the hint uses the chat text size (${pi.hintSize})`)
      }
      // On a narrow viewport the row's own width nearly fills the lane, so the right edge is the test.
      if (width >= 700) {
        assert.ok(pi.groupLeft > pi.boxLeft + (pi.boxRight - pi.boxLeft) / 2, `${label}: the row starts in the right half (${pi.groupLeft})`)
      }
      assert.ok(pi.gap !== null && pi.gap >= 11 && pi.gap <= 13, `${label}: items sit 12px apart (${pi.gap}px)`)

      // 5b. The context ring (XTRM-1087): 92k of a 200k window is 46%, drawn beside the model name with
      //     the fraction in its accessible name and tooltip.
      assert.ok(pi.ring, `${label}: the target with usage draws a context ring`)
      assert.equal(pi.ring.percent, 46, `${label}: the ring reports 46% of the window (${pi.ring.percent})`)
      assert.equal(pi.ring.label, "46% of 200k tokens", `${label}: the ring's accessible name carries the fraction (${pi.ring.label})`)
      assert.equal(pi.ring.title, pi.ring.label, `${label}: the ring's tooltip matches its accessible name`)
      assert.equal(pi.ring.width, 14, `${label}: the ring sits on the icon ladder at 14px (${pi.ring.width})`)
      assert.equal(pi.ring.height, 14, `${label}: the ring is round (${pi.ring.height})`)
      assert.ok(pi.ring.modelLeft - pi.ring.left >= 5, `${label}: the ring sits before the model name (${pi.ring.modelLeft - pi.ring.left}px gap)`)
      assert.ok(pi.ring.colour !== "rgba(0, 0, 0, 0)", `${label}: the ring takes its tone from a token (${pi.ring.colour})`)

      await pick(CLAUDE.name)
      const claude = await read(page)
      assert.equal(claude.model, "claude-opus-4-5", `${label}: a Claude target shows its model`)
      assert.equal(claude.effort, null, `${label}: a target without an effort in the transcript shows the model alone`)
      // No usage in the transcript means no ring, never a zeroed one.
      assert.equal(claude.ring, null, `${label}: a target with no usage draws no ring`)
      await pick(PI.name)

      // 7. The @-menu keeps the arrow-key highlight: keyup re-reads the mention and must not reset it
      // to the first row (operator, 2026-11-26).
      const input = page.locator("[data-composer-input]")
      await input.fill("")
      await input.pressSequentially("@")
      // React commits the highlight on the next frame, so the gate waits for the index instead of reading
      // it once: a bare read raced the commit and reported the previous row (XTRM-1087).
      const active = () =>
        page.evaluate(() => [...document.querySelectorAll("[data-composer-menu] button")].findIndex((row) => row.classList.contains("bg-pressed")))
      const expectActive = async (want, message) => {
        await page
          .waitForFunction(
            (value) =>
              [...document.querySelectorAll("[data-composer-menu] button")].findIndex((row) => row.classList.contains("bg-pressed")) === value,
            want,
            { timeout: 3_000 },
          )
          .catch(() => {})
        assert.equal(await active(), want, message)
      }
      await expectActive(0, `${label}: @ opens the menu on the first agent`)
      await input.press("ArrowDown")
      await expectActive(1, `${label}: ArrowDown moves to the second agent and stays there`)
      await input.press("ArrowUp")
      await expectActive(0, `${label}: ArrowUp moves back to the first agent`)
      await input.press("ArrowUp")
      await expectActive(agents.length - 1, `${label}: ArrowUp on the first agent wraps to the last`)
      await input.press("Escape")
      await input.fill("")

      assert.deepEqual(errors, [], `${label}: no console error`)
      shots.push(`${label}: box ${empty.box}px, prompt ${pi.promptSize}, send ${pi.sendW}x${pi.sendH} glyph ${pi.glyph}, send centre ${pi.sendCentre} vs line ${pi.lineCentre}, under-row right ${pi.underRight} vs send right ${Math.round((pi.boxRight - pi.sendRightInset) * 10) / 10}, fill ${rest.fill} on ${rest.canvas}, border ${rest.borderWidth}px, inset ${rest.hasInset}, shadow ${restAlpha} -> ${shadowAlpha(focused.shadow)}, ring ${pi.ring?.label}`)
      await context.close()
    }
  }

// Every palette, preset and a custom mix, dark and light (XTRM-1087 SUCCESS 2 and 3): the box draws no
// border and no ring in any of them, at rest or focused, and it still separates from its canvas.
const COMBOS = [
  { key: "threads", preset: "threads", colours: { sidebar: "threads", chat: "threads", text: "standard" } },
  { key: "threads-soft", preset: "threads-soft", colours: { sidebar: "threads", chat: "threads", text: "soft" } },
  { key: "console", preset: "console", colours: { sidebar: "console", chat: "console", text: "standard" } },
  { key: "console-soft", preset: "console-soft", colours: { sidebar: "console", chat: "console", text: "soft" } },
  { key: "desktop", preset: "desktop", colours: { sidebar: "desktop", chat: "desktop", text: "soft" } },
  { key: "mix console/threads/soft", preset: "", colours: { sidebar: "console", chat: "threads", text: "soft" } },
]

for (const combo of COMBOS) {
  for (const theme of ["dark", "light"]) {
    const label = `palette ${combo.key} ${theme}`
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await context.addInitScript(
      (value) => {
        localStorage.setItem("threads-theme", value.theme)
        localStorage.setItem("threads-colours", JSON.stringify(value.colours))
        if (value.preset) localStorage.setItem("threads-palette", value.preset)
        else localStorage.removeItem("threads-palette")
      },
      { theme, colours: combo.colours, preset: combo.preset },
    )
    const page = await context.newPage()
    const errors = []
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()))
    page.on("pageerror", (error) => errors.push(String(error)))
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url())
      const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
      if (url.pathname === "/api/sessions") return json({ sessions: [{ name: SESSION, agents, capturedAt: Date.now() }], capturedAt: Date.now() })
      // Boot probes: no host stream, empty topology.
      if (url.pathname === "/api/host") return json({})
      if (url.pathname === "/api/topology") return json({ windows: [], roles: [], repos: [], errors: [] })
      if (url.pathname !== "/api/thread") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
      const meta = { session: SESSION, version: "v1", agents, capturedAt: Date.now() }
      if (url.searchParams.get("meta") === "1") return json(meta)
      return json({ ...meta, events, cursor: events.length, revision: "r1", hasEarlier: false, earlier: null, earlierTurns: 0 })
    })
    await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
    await page.locator("[data-composer-input]").waitFor({ state: "visible" })
    await page.waitForTimeout(250)

    await page.evaluate(() => document.querySelector("[data-composer-input]")?.blur())
    await page.waitForTimeout(200)
    const rest = await read(page)
    assert.equal(rest.borderWidth, 0, `${label}: the box draws no border (${rest.borderWidth}px)`)
    assert.equal(rest.hasInset, false, `${label}: no inset ring at rest (${rest.shadow})`)
    assert.ok(shadowAlpha(rest.shadow) > 0, `${label}: a drop shadow sets the box above its canvas (alpha ${shadowAlpha(rest.shadow)})`)
    assert.ok(
      rest.fill !== rest.canvas || shadowAlpha(rest.shadow) >= 0.1,
      `${label}: the box still separates from its canvas (fill ${rest.fill} on ${rest.canvas}, shadow ${shadowAlpha(rest.shadow)})`,
    )
    // The ring is a palette-independent component: it must render with a tone in every one of them.
    assert.equal(rest.surfaceCount, 1, `${label}: one dock surface renders`)
    assert.deepEqual(rest.shadows, ["surface"], `${label}: exactly one outer shadow is rendered (${rest.shadows.join(",")})`)
    assert.ok(rest.ring, `${label}: the context ring renders`)
    assert.equal(rest.ring.label, "46% of 200k tokens", `${label}: the ring keeps its accessible name (${rest.ring.label})`)
    assert.notEqual(rest.ring.colour, "rgba(0, 0, 0, 0)", `${label}: the ring resolves a colour token (${rest.ring.colour})`)

    await page.locator("[data-composer-input]").click()
    await page.waitForTimeout(250)
    const focused = await read(page)
    assert.equal(focused.borderWidth, 0, `${label}: focus draws no border (${focused.borderWidth}px)`)
    assert.equal(focused.hasInset, false, `${label}: focus draws no ring (${focused.shadow})`)
    assert.ok(
      focused.fill !== rest.fill || shadowAlpha(focused.shadow) > shadowAlpha(rest.shadow),
      `${label}: focus changes the plane (fill ${rest.fill} -> ${focused.fill}, shadow ${shadowAlpha(rest.shadow)} -> ${shadowAlpha(focused.shadow)})`,
    )
    assert.deepEqual(errors, [], `${label}: no console error`)
    shots.push(`${label}: fill ${rest.fill} on ${rest.canvas}, border ${rest.borderWidth}px, inset ${rest.hasInset}, shadow ${shadowAlpha(rest.shadow)} -> ${shadowAlpha(focused.shadow)}, fill focus ${focused.fill}, ring ${rest.ring.label} ${rest.ring.colour}`)
    await context.close()
  }
}
} finally {
  await browser.close()
  await server.close()
}

console.log(`composer-check: ok\n${shots.join("\n")}`)
