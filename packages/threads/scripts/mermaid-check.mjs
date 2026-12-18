// Drawn-diagram browser check (operator, 2026-12-04: a ```mermaid fence in a reply is a diagram,
// not source).
//
// Runs the app in-process with a mocked API (its own port, stopped at the end) and asserts, at 1440
// and 390 wide, dark and light:
// - a ```mermaid fence in an assistant reply draws: `[data-diagram="drawn"] svg` appears, with the
//   fence's own labels, inside the code frame's one-line meta row;
// - every colour the drawing *paints* is a value of the document's own token set — the diagram
//   introduces no colour of its own and no gradient (DESIGN.md §2 principle 1). A theme switch
//   redraws it against the new tokens;
// - a fence mermaid cannot parse keeps its source on screen with a quiet note, and never draws an
//   empty box;
// - the block does not widen the page: at 390 the frame scrolls inside itself like a table (§5.4);
// - no console error.
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "vite"
import { chromium } from "playwright"

const PORT = Number(process.env.THREADS_MERMAID_GATE_PORT ?? 5395)
const SHOTS = process.env.MERMAID_SHOTS ?? tmpdir()
const SESSION = "xx"
const T0 = Date.now() - 3 * 60 * 60_000

const GOOD = [
  "flowchart LR",
  "  A[operator] --> B{a fence}",
  "  B -->|mermaid| C[drawn]",
  "  B -->|broken| D[source]",
].join("\n")

// An unclosed bracket: mermaid rejects it with a parse error (`Expecting 'SQE' ...`) instead of
// drawing something, which is what a fallback case needs. A fence mermaid can parse is not one.
const BROKEN = ["flowchart LR", "  A[alpha -> B[beta"].join("\n")

// A journey and a sequence draw through different renderers than a flowchart, and each has colours
// of its own that the base theme cannot reach: journey actor circles are stamped by its own config,
// sequence actor boxes by a hardcoded fill. A gate that only draws a flowchart never sees either, so
// all three are in the reply. (operator, 2026-12-04)
const JOURNEY = [
  "journey",
  "  title A reply with a diagram",
  "  section Read",
  "    sees fence: 5: operator",
  "    sees drawing: 5: operator",
  "  section Change",
  "    redraw: 4: threads",
].join("\n")

const SEQUENCE = [
  "sequenceDiagram",
  "  participant OP as operator",
  "  participant TH as threads",
  "  OP->>TH: a reply with a fence",
  "  TH-->>OP: drawn",
].join("\n")

// An author's own fill is the report this gate exists for (operator, 2026-12-04): a reply that writes
// `classDef bad fill:#fde8e8` paints a pale box under mermaid's theme, and the label used to keep the
// theme's pale ink, so the words vanished on the one shape that carried the meaning. A light fill in a
// dark transcript and a dark fill in a light one are the two directions of the same defect.
const AUTHOR_LIGHT = [
  "flowchart LR",
  "  A[checkout] --> B[failing gate]",
  "  classDef bad fill:#fde8e8,stroke:#b91c1c",
  "  class B bad",
].join("\n")

const AUTHOR_DARK = [
  "flowchart LR",
  "  A[checkout] --> B[passing gate]",
  "  classDef good fill:#12331f,stroke:#0f766e",
  "  class B good",
].join("\n")

// A drawing wider than the lane. DESIGN.md §5.4 says a wide block scrolls inside its own box rather
// than widening the page; a diagram that is merely clipped at the frame edge silently hides half its
// meaning, and it was clipped for one round because the drawn box had no `overflow-x`.
const WIDE = [
  "flowchart LR",
  ...Array.from({ length: 14 }, (_, i) => `  n${i}[step ${i}] --> n${i + 1}[step ${i + 1}]`),
].join("\n")

// A reply can steer the renderer with a `%%{init}%%` directive, and mermaid merges a directive into
// its config for that one render. Without an explicit `secure` list a reply's `themeCSS` really does
// replace the scope stylesheet — measured, a directive painting `#ff00ff` recoloured all four node
// boxes — so the console's own styling was only advisory. The fence below asks for exactly that, in a
// colour no token can be; `MAGENTA` is then asserted absent from every drawing.
const MAGENTA = "rgb(255, 0, 255)"
const DIRECTIVE = [
  '%%{init: {"themeCSS": ".node rect { fill: #ff00ff; stroke: #ff00ff }", "theme": "forest"}}%%',
  ...GOOD.split("\n"),
].join("\n")

const REPLY = [
  "Here it is.",
  "",
  "```mermaid",
  GOOD,
  "```",
  "",
  "```mermaid",
  JOURNEY,
  "```",
  "",
  "```mermaid",
  SEQUENCE,
  "```",
  "",
  "```mermaid",
  AUTHOR_LIGHT,
  "```",
  "",
  "```mermaid",
  AUTHOR_DARK,
  "```",
  "",
  "```mermaid",
  WIDE,
  "```",
  "",
  "```mermaid",
  DIRECTIVE,
  "```",
  "",
  "And a broken one.",
  "",
  "```mermaid",
  BROKEN,
  "```",
  "",
].join("\n")

function agent(index) {
  return {
    id: `%${index}`, paneId: `%${index}`, panePid: index, piPid: index, provider: "claude",
    tmuxSession: SESSION, windowIndex: 0, windowId: "@0", windowName: "w0", paneIndex: index,
    name: `agent-${["", "alpha"][index]}`, title: "", cwd: `/home/u/agent${index}`,
    sessionFile: `/tmp/agent${index}.jsonl`, sessionId: `s${index}`, sessionName: `agent${index}`,
    model: "claude-opus-5-5", thinkingLevel: null, role: "worker", modifiedAt: Date.now(),
    lastWriteAt: Date.now(), eventCount: 0, status: "idle", statusNote: null, statusDetail: null,
  }
}
function ev(index, seq, at, kind, extra = {}) {
  return {
    id: `%${index}:${seq}`, agentId: `%${index}`, agentName: agent(index).name, seq, at, kind,
    role: kind === "user" ? "user" : "assistant", summary: `${kind} ${seq}`, onBranch: true, ...extra,
  }
}

const events = [
  ev(1, 0, T0, "user", { text: "Show me the fence", summary: "Show me the fence" }),
  ev(1, 1, T0 + 5_000, "assistant", { text: REPLY, parts: [{ type: "text", text: REPLY }], stopReason: "stop" }),
]
const agents = [agent(1)]

const server = await createServer({ root: process.cwd(), logLevel: "error", server: { host: "127.0.0.1", port: PORT, strictPort: true } })
await server.listen()
const base = `http://127.0.0.1:${PORT}`
const browser = await chromium.launch({ headless: true })

async function open(width, height, theme) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme })
  await context.addInitScript((value) => {
    if (!sessionStorage.getItem("seeded")) {
      localStorage.setItem("threads-theme", value)
      sessionStorage.setItem("seeded", "1")
    }
  }, theme)
  const page = await context.newPage()
  const errors = []
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()))
  page.on("pageerror", (error) => errors.push(String(error)))
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url())
    const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
    if (url.pathname === "/api/sessions") return json({ sessions: [{ name: SESSION, agents, capturedAt: Date.now() }], capturedAt: Date.now() })
    // The shell asks these two on boot; an unanswered route shows up as a console 404, which this gate
    // treats as a failure, so they are answered with their empty shapes.
    if (url.pathname === "/api/host") return json({ protocol: 0 })
    if (url.pathname === "/api/topology") return json({ windows: [], roles: [], repos: [], errors: [] })
    if (url.pathname !== "/api/thread") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    const meta = { session: SESSION, version: "v1", agents, capturedAt: Date.now() }
    if (url.searchParams.get("meta") === "1") return json(meta)
    return json({ ...meta, events, cursor: events.length, revision: "r1", hasEarlier: false, earlier: null, earlierTurns: 0 })
  })
  await page.goto(`${base}/?s=${SESSION}`, { waitUntil: "domcontentloaded" })
  await page.locator('[data-slot="message-scroller-item"]').first().waitFor({ state: "visible" })
  return { context, page, errors }
}

/**
 * The colours the drawing actually paints, as the browser resolved them: computed `fill`, `stroke`,
 * `stop-color` and `color` for every element inside the drawn SVG. Reading computed styles (rather
 * than the source) is the honest test: mermaid's own stylesheet carries rules for diagram types that
 * are not on screen (`#000` for a katex label), and only a rule that matches paints anything.
 */
const paintedColours = (page) =>
  page.evaluate(() => {
    const svg = document.querySelector('[data-diagram="drawn"] svg')
    if (!svg) return null
    const seen = new Set()
    for (const node of [svg, ...svg.querySelectorAll("*")]) {
      const style = getComputedStyle(node)
      const properties = node.tagName === "stop" ? ["stop-color"] : ["fill", "stroke", "color"]
      for (const property of properties) {
        const value = style.getPropertyValue(property)
        if (value && value !== "none") seen.add(value.trim())
      }
    }
    return [...seen]
  })

/**
 * Every painted colour in every drawn frame, plus the name each frame carries. One diagram type is
 * not the whole renderer: a journey and a sequence paint through their own stylesheets, and a stray
 * colour there is invisible to a test that reads only the first frame.
 */
const allPaintedColours = (page) =>
  page.evaluate(() => {
    const frames = [...document.querySelectorAll(".xtrm-diagram")]
    const out = []
    for (const frame of frames) {
      const svg = frame.querySelector('[data-diagram="drawn"] svg')
      if (!svg) continue
      const seen = new Set()
      for (const node of [svg, ...svg.querySelectorAll("*")]) {
        const style = getComputedStyle(node)
        const properties = node.tagName === "stop" ? ["stop-color"] : ["fill", "stroke", "color"]
        for (const property of properties) {
          const value = style.getPropertyValue(property)
          if (value && value !== "none") seen.add(value.trim())
        }
      }
      out.push({ id: svg.id, colours: [...seen] })
    }
    return out
  })

/**
 * Every label's contrast against the fill actually painted behind it. This is the assertion an
 * author-supplied fill needs: the theme can only colour the labels mermaid owns, so a reply that
 * writes `classDef bad fill:#fde8e8` decides the ground and leaves the label to us (operator,
 * 2026-12-04: "the light ones text is still invisible"). Reading real computed styles in the real
 * document is the only honest test — a rule that could repaint a label is not a label that reads.
 *
 * The ground is the nearest ancestor that paints a shape, which is how mermaid nests a label: a
 * cluster label's own parent carries no fill, its grandparent is the cluster path. A label sitting
 * directly on the frame falls back to the frame's own background.
 */
const labelContrasts = (page) =>
  page.evaluate(() => {
    const luminance = (value) => {
      const text = String(value || "").trim().toLowerCase()
      if (text === "" || text === "none" || text === "transparent" || text === "currentcolor") return null
      const rgb = /^rgba?\(([^)]+)\)$/.exec(text)
      const hex = /^#([0-9a-f]{3,8})$/.exec(text)
      let parts = null
      if (rgb) {
        const channels = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number)
        if (channels.length > 3 && channels[3] < 0.5) return null
        parts = channels.slice(0, 3)
      } else if (hex) {
        const digits = hex[1]
        const full = digits.length <= 4 ? digits.split("").map((c) => c + c).join("") : digits
        parts = [full.slice(0, 2), full.slice(2, 4), full.slice(4, 6)].map((pair) => parseInt(pair, 16))
      }
      if (!parts || parts.some((part) => !Number.isFinite(part))) return null
      const [r, g, b] = parts.map((part) => {
        const channel = part / 255
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const out = []
    for (const frame of document.querySelectorAll(".xtrm-diagram")) {
      const svg = frame.querySelector('[data-diagram="drawn"] svg')
      if (!svg) continue
      const frameGround = luminance(getComputedStyle(frame).backgroundColor)
      for (const label of svg.querySelectorAll("text, span, div")) {
        if (label.closest("defs")) continue
        if (label.querySelector("text, span, div")) continue
        const text = (label.textContent ?? "").trim()
        if (!text) continue
        if (!label.checkVisibility || !label.checkVisibility({ checkVisibilityCSS: true })) continue
        const isText = label.tagName.toLowerCase() === "text"
        const paint = isText ? label.querySelector("tspan") ?? label : label
        const style = getComputedStyle(paint)
        const ink = luminance(isText ? style.fill : style.color)
        if (ink === null) continue
        // A label group carries an empty placeholder `<rect>` of its own (mermaid emits
        // `<g class="label"><rect></rect><foreignObject>…`). Counting it as the ground reads its
        // default black fill and reports a pale label as perfectly legible, which is precisely the
        // bug this assertion exists to catch, so a shape must actually paint an area to count.
        const paints = (shape) => {
          if (shape.tagName.toLowerCase() === "path") return (shape.getAttribute("d") ?? "").trim().length > 0
          const box = shape.getBoundingClientRect()
          return box.width > 0.5 && box.height > 0.5
        }
        let behind = null
        for (let node = label.parentElement; node && node !== svg; node = node.parentElement) {
          const shapes = node.querySelectorAll(":scope > rect, :scope > polygon, :scope > circle, :scope > ellipse, :scope > path")
          const shape = [...shapes].find(paints)
          if (shape) {
            behind = luminance(getComputedStyle(shape).fill)
            break
          }
        }
        const ground = behind ?? frameGround
        if (ground === null) continue
        const ratio = (Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05)
        if (ratio < 4.5) out.push({ id: svg.id, text: text.slice(0, 24), ratio: Math.round(ratio * 100) / 100 })
      }
    }
    return out
  })

/** The flat-fill rule: a drawn diagram carries no gradient (DESIGN.md §2 principle 1, Restraint). */
const gradients = (page) =>
  page.evaluate(() => document.querySelectorAll('[data-diagram="drawn"] linearGradient, [data-diagram="drawn"] radialGradient').length)

/** The document's diagram tokens, as mermaid reads them. */
const themeTokens = (page) =>
  page.evaluate(() => {
    const style = getComputedStyle(document.documentElement)
    // `--x-read` is here because an SVG inherits `color` from the prose it sits in, and `color` is one
    // of the three properties the paint test reads: under `data-text="soft"` the reader's ink is
    // `--x-read`, not `--x-ink`. The rest are the names `src/lib/mermaid.ts` hands to mermaid.
    const names = ["--x-surface", "--x-raised", "--x-deep", "--x-code", "--x-control", "--x-ink", "--x-read", "--x-ink-muted", "--x-ink-faint", "--x-border-strong", "--x-border-muted", "--x-note", "--x-danger", "--x-accent"]
    return Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()]))
  })

/**
 * Parse any CSS colour the browser can emit into `[r, g, b, a]`. The token set mixes hex and
 * `rgb(255 255 255 / 0.18)`, and mermaid prints hex; comparing components is the only stable test.
 */
function parseColour(value) {
  const text = value.trim().toLowerCase()
  if (text === "none" || text === "transparent") return [0, 0, 0, 0]
  const hex = /^#([0-9a-f]{3,8})$/.exec(text)
  if (hex) {
    const digits = hex[1]
    const expand = digits.length <= 4 ? digits.split("").map((c) => c + c).join("") : digits
    const r = parseInt(expand.slice(0, 2), 16)
    const g = parseInt(expand.slice(2, 4), 16)
    const b = parseInt(expand.slice(4, 6), 16)
    const a = expand.length === 8 ? parseInt(expand.slice(6, 8), 16) / 255 : 1
    return [r, g, b, a]
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(text)
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    const [r, g, b] = parts
    const a = parts.length > 3 ? parts[3] : 1
    return [r, g, b, a]
  }
  return null
}

const sameRgb = (left, right) => left[0] === right[0] && left[1] === right[1] && left[2] === right[2]

/**
 * The paints that are not a document token. Split out of the assertion so a caller can *classify*
 * frames by it: a frame with no strays is one the theme painted, a frame with strays is one whose
 * reply supplied its own colour. Position in the fixture is a proxy for that, and a proxy misaligns
 * the moment a fence is added.
 */
function straysOf(paints, tokens) {
  const allowed = Object.entries(tokens).map(([name, value]) => [name, parseColour(value)])
  const stray = []
  for (const paint of paints ?? []) {
    const parsed = parseColour(paint)
    if (!parsed) { stray.push(`${paint} (unparsed)`); continue }
    // A token at partial alpha is still that token: the frame fades a label background with
    // `rgba(21, 21, 21, 0.5)`, the colour of `--x-surface`.
    if (parsed[3] === 0) continue
    if (allowed.some(([, token]) => sameRgb(token, parsed))) continue
    stray.push(paint)
  }
  return stray
}

function assertTokenPaints(paints, tokens, label) {
  assert.ok(paints && paints.length > 0, `${label}: the drawing paints something`)
  assert.deepEqual(straysOf(paints, tokens), [], `${label}: every painted colour is a document token (${Object.keys(tokens).length} tokens)`)
}

try {
  for (const [width, height, label] of [[1440, 900, "1440"], [390, 844, "390"]]) {
    for (const theme of ["dark", "light"]) {
      const { context, page, errors } = await open(width, height, theme)
      const tag = `${label} ${theme}`

      // 1. The fence draws, and the broken one settles into its fallback.
      await page.locator('[data-diagram="drawn"] svg').first().waitFor({ state: "visible", timeout: 20_000 })
      await page.waitForFunction(
        () => document.querySelectorAll('[data-diagram="failed"]').length === 1,
        undefined,
        { timeout: 20_000 },
      )
      // Five fences parse (flowchart, journey, sequence, an author light fill, an author dark fill)
      // and one does not. A diagram is drawn only when it is near the viewport, so each frame is
      // scrolled into view first: that is the feature working, not the test working around it.
      await page.evaluate(async () => {
        const frames = [...document.querySelectorAll(".xtrm-diagram")]
        for (const frame of frames) {
          frame.scrollIntoView({ block: "center" })
          await new Promise((resolve) => setTimeout(resolve, 120))
        }
      })
      await page.waitForFunction(
        () => document.querySelectorAll('[data-diagram="drawn"]').length === 7,
        undefined,
        { timeout: 60_000 },
      )
      assert.equal(await page.locator('[data-diagram="drawn"]').count(), 7, `${tag}: every parsable fence draws`)
      assert.equal(await page.locator('[data-diagram="failed"]').count(), 1, `${tag}: the broken fence is marked`)
      assert.equal(await page.locator(".xtrm-diagram").first().evaluate((node) => getComputedStyle(node).borderTopLeftRadius), "10px", `${tag}: diagram frames share the code-frame radius`)

      const labels = await page.locator('[data-diagram="drawn"] svg').first().textContent()
      for (const word of ["operator", "a fence", "mermaid", "drawn", "source"]) {
        assert.ok(labels?.includes(word), `${tag}: the diagram draws its labels (${word})`)
      }

      // 2. Every painted colour is a document token — in the frames the theme paints. The two author
      // fills are exempt and must be: `classDef bad fill:#fde8e8` is the reply's own meaning, and
      // overriding it would erase the distinction the diagram was drawn to make. What the console
      // owes a reader in that case is a legible label, which 2b asserts.
      const tokens = await themeTokens(page)
      const frames = await allPaintedColours(page)
      assert.equal(frames.length, 7, `${tag}: seven frames are painted`)
      // 2c. A reply cannot re-style the console. The DIRECTIVE fence carries
      // `%%{init: {"themeCSS": ".node rect { fill: #ff00ff }", "theme": "forest"}}%%`; both keys are
      // in the render's `secure` list, so they are dropped before the render. This is the assertion
      // that makes that list load-bearing: with the list removed, all four node boxes came out
      // `rgb(255, 0, 255)`, and a drawing in the reply's colours is a design-language breach the
      // token test above cannot see (magenta is not a token, but neither is it in a themed frame's
      // paints when the frame is exempt from the token rule).
      const leaked = await page.evaluate((magenta) => {
        const hits = []
        for (const svg of document.querySelectorAll('[data-diagram="drawn"] svg')) {
          for (const node of [svg, ...svg.querySelectorAll("*")]) {
            const style = getComputedStyle(node)
            for (const property of ["fill", "stroke", "stop-color"]) {
              if (style.getPropertyValue(property) === magenta) hits.push(`${svg.id}:${node.tagName}.${property}`)
            }
          }
        }
        return hits
      }, MAGENTA)
      assert.deepEqual(leaked, [], `${tag}: a reply's directive cannot re-colour the drawing`)

      // Which frames are the theme's is decided by measuring, not by counting positions: a frame is
      // the theme's when none of its colours is outside the token set. Position was a proxy that a
      // fixture edit could silently misalign; the author fills are the only frames that must differ,
      // so their count is the assertion.
      const classified = frames.map((frame) => ({ ...frame, strays: straysOf(frame.colours, tokens) }))
      const authorFrames = classified.filter((frame) => frame.strays.length > 0)
      const themeFrames = classified.filter((frame) => frame.strays.length === 0)
      assert.equal(authorFrames.length, 2, `${tag}: exactly the two author fills paint their own colour`)
      for (const frame of themeFrames) {
        assert.ok(frame.colours.length > 0, `${tag} ${frame.id}: the theme paints a shape`)
      }
      for (const frame of authorFrames) {
        assert.ok(frame.colours.length > 0, `${tag} ${frame.id}: the author's own fill paints a shape`)
      }
      assert.equal(await gradients(page), 0, `${tag}: a flat drawing carries no gradient`)

      // 2b. Every label reads on the ground actually painted behind it, including an author's own
      // fill: the theme can only colour the labels mermaid owns, so this is the one assertion that
      // covers a reply which decides a shape's colour itself.
      assert.deepEqual(await labelContrasts(page), [], `${tag}: every label reads on its own ground`)

      // 3. The frame row is the code frame's row: one line, named.
      const row = await page.evaluate(() => {
        const own = document.querySelector(".xtrm-diagram")?.querySelector('[data-action-row="code"]')
        if (!own) return null
        const rect = own.getBoundingClientRect()
        return { height: rect.height, text: own.textContent?.trim() ?? "", overflow: own.scrollWidth - own.clientWidth }
      })
      assert.ok(row, `${tag}: the diagram frame carries a meta row`)
      assert.ok(row.height <= 30, `${tag}: the meta row is one line (${row.height}px)`)
      assert.ok(row.text.startsWith("mermaid"), `${tag}: the meta row names the fence (${row.text})`)
      assert.ok(row.overflow <= 1, `${tag}: the meta row does not overflow (${row.overflow})`)

      // 4. The broken fence shows its source and says why.
      const fallback = page.locator('[data-diagram="failed"]').first()
      const note = await fallback.textContent()
      assert.ok(note?.startsWith("Shown as source"), `${tag}: the failed frame explains itself: ${note}`)
      const source = await page.evaluate(() => {
        const frame = document.querySelector('[data-diagram="failed"]')?.closest(".xtrm-diagram")
        return frame?.querySelector("pre code")?.textContent ?? ""
      })
      assert.ok(source.includes("flowchart LR"), `${tag}: the failed fence keeps its source`)
      // Every frame shows something: a drawing, or the source it could not draw.
      const emptyFrames = await page.evaluate(() =>
        [...document.querySelectorAll(".xtrm-diagram")]
          .filter((frame) => !frame.querySelector("svg") && !frame.querySelector("pre code"))
          .map((frame) => frame.textContent?.slice(0, 40) ?? ""),
      )
      assert.deepEqual(emptyFrames, [], `${tag}: no diagram frame is an empty box`)

      // 5. Nothing widens the page; a wide diagram scrolls inside its own frame (§5.4).
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      assert.ok(overflow <= 1, `${tag}: no horizontal overflow (${overflow})`)
      // A wide drawing must SCROLL, not clip. `scrollWidth >= clientWidth` is true of any element
      // and proved nothing: the drawn box had `overflow-x: visible` under a wrapper with
      // `overflow: hidden`, so a 2,836 px diagram was silently cut at the frame edge at both widths.
      // What distinguishes scrolling from clipping is the computed `overflow-x` on the box that
      // actually overflows, plus a scrollWidth that exceeds it.
      const box = await page.evaluate(() => {
        const frames = [...document.querySelectorAll('[data-diagram="drawn"]')]
        if (frames.length === 0) return null
        // The WIDE fixture, not whichever fence came first: the widest box is the one that has to
        // scroll. Selecting by position would assert on the small flowchart and pass while the wide
        // drawing clipped.
        const frame = frames.reduce((widest, node) => (node.scrollWidth > widest.scrollWidth ? node : widest), frames[0])
        const rect = frame.getBoundingClientRect()
        return {
          id: frame.querySelector("svg")?.id ?? "",
          client: rect.width,
          viewport: window.innerWidth,
          scrollWidth: frame.scrollWidth,
          overflowX: getComputedStyle(frame).overflowX,
        }
      })
      assert.ok(box && box.client <= box.viewport + 1, `${tag}: the frame fits the lane (${box?.client} of ${box?.viewport})`)
      assert.ok(
        box?.scrollWidth > box.client + 1,
        `${tag}: the fixture carries a drawing wider than the lane (${box?.scrollWidth} of ${box?.client})`,
      )
      assert.ok(
        box?.overflowX === "auto" || box?.overflowX === "scroll",
        `${tag}: a wide drawing scrolls inside its frame rather than clipping (overflow-x: ${box?.overflowX})`,
      )
      // And the last node must be reachable: a clipped drawing scrolls to it, a clipped one cannot.
      const reach = await page.evaluate(() => {
        const frames = [...document.querySelectorAll('[data-diagram="drawn"]')]
        if (frames.length === 0) return null
        const frame = frames.reduce((widest, node) => (node.scrollWidth > widest.scrollWidth ? node : widest), frames[0])
        frame.scrollLeft = frame.scrollWidth
        const left = frame.scrollLeft
        frame.scrollLeft = 0
        return { left, max: frame.scrollWidth - frame.clientWidth }
      })
      assert.ok(reach && reach.left > 0, `${tag}: the drawing scrolls to its far edge (${reach?.left} of ${reach?.max})`)

      await page.screenshot({ path: join(SHOTS, `mermaid-${label}-${theme}.png`) })

      // 6. A theme switch redraws it against the new tokens. Each draw carries a fresh id, so a new
      // id inside the same frame is the proof that the old drawing was replaced, not merely recoloured
      // by the cascade.
      const before = await paintedColours(page)
      const beforeIds = await page.evaluate(() => [...document.querySelectorAll('[data-diagram="drawn"] svg')].map((s) => s.id))
      await page.evaluate(() => {
        document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"
      })
      await page.waitForFunction(
        (were) => {
          const ids = [...document.querySelectorAll('[data-diagram="drawn"] svg')].map((s) => s.id)
          return ids.length === 7 && ids.every((id) => id !== "" && !were.includes(id))
        },
        beforeIds,
        { timeout: 30_000 },
      )
      // The old drawing stayed on screen until the new one was ready: no window in which the source
      // reappeared (the frame never falls back to the `pre` between draws).
      assert.equal(await page.locator('[data-diagram="drawn"] svg').count(), 7, `${tag}: every drawing survives a redraw (none falls back to source)`)
      const after = await paintedColours(page)
      const swapped = await themeTokens(page)
      assert.notDeepEqual(after, before, `${tag}: a theme change repaints the drawing`)
      assertTokenPaints(after, swapped, `${tag} after the switch`)
      assert.ok(
        after.some((paint) => parseColour(paint) && sameRgb(parseColour(paint), parseColour(swapped["--x-border-strong"]))),
        `${tag}: the redrawn edges use the new border token (${swapped["--x-border-strong"]})`,
      )

      // 7. A diagram label is content: none of it drops below the floor the transcript sets for small
      // text (11px). Mermaid's own defaults put a gantt axis and git labels at 10px.
      const floors = await page.evaluate(() => {
        const out = []
        for (const svg of document.querySelectorAll('[data-diagram="drawn"] svg')) {
          const sizes = [...svg.querySelectorAll("text, tspan, div, span")]
            .filter((node) => (node.textContent ?? "").trim().length > 0)
            .map((node) => parseFloat(getComputedStyle(node).fontSize))
            .filter((size) => Number.isFinite(size) && size > 0)
          if (sizes.length) out.push({ id: svg.id, floor: Math.min(...sizes) })
        }
        return out
      })
      assert.equal(floors.length, 7, `${tag}: every drawing has text`)
      for (const entry of floors) {
        assert.ok(entry.floor >= 11, `${tag}: no label below 11px in ${entry.id} (${entry.floor})`)
      }

      // 8. The other palettes are not a second code path: the same frame in Desktop and Console
      // resolves the same tokens, so a palette switch repaints without a stray colour.
      for (const palette of ["console", "desktop"]) {
        for (const text of ["standard", "soft"]) {
          await page.evaluate(([next, ink]) => {
            document.documentElement.dataset.palette = next
            document.documentElement.dataset.text = ink
            document.documentElement.dataset.sidebar = next
          }, [palette, text])
          const seenIds = await page.evaluate(() => [...document.querySelectorAll('[data-diagram="drawn"] svg')].map((s) => s.id))
          await page.waitForFunction(
            (were) => {
              const ids = [...document.querySelectorAll('[data-diagram="drawn"] svg')].map((s) => s.id)
              return ids.length === 7 && ids.every((id) => id !== "" && !were.includes(id))
            },
            seenIds,
            { timeout: 30_000 },
          )
          const paletteTokens = await themeTokens(page)
          const paletteFrames = await allPaintedColours(page)
          // The same measurement as above, not the same positions: a theme-painted frame carries no
          // colour outside the token set, and an author's frame keeps its own fill and owes a
          // legible label instead (asserted next).
          const paletteThemeFrames = paletteFrames.filter((frame) => straysOf(frame.colours, paletteTokens).length === 0)
          assert.equal(paletteThemeFrames.length, 5, `${tag} ${palette}-${text}: five frames are the theme's`)
          for (const frame of paletteThemeFrames) {
            assertTokenPaints(frame.colours, paletteTokens, `${tag} ${palette}-${text} ${frame.id}`)
          }
          assert.deepEqual(
            await labelContrasts(page),
            [],
            `${tag} ${palette}-${text}: every label reads on its own ground`,
          )
          assert.equal(await gradients(page), 0, `${tag} ${palette}-${text}: still flat`)
        }
      }
      await page.evaluate(() => {
        document.documentElement.dataset.palette = "threads"
        document.documentElement.dataset.text = "standard"
        document.documentElement.dataset.sidebar = "threads"
      })

      assert.deepEqual(errors, [], `${tag}: no console errors`)
      await context.close()
    }
  }
  console.log("mermaid-check: ok")
} finally {
  await browser.close()
  await server.close()
}
