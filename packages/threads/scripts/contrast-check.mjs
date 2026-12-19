// Contrast gate for the transcript text roles (XTRM-1034, audit 1.6), in all five palettes (XTRM-1046,
// XTRM-1051).
// Reads the --x-* tokens from src/styles.css, so a token edit re-runs the proof. The Console palette
// is the Threads set with the :root[data-palette="console"] blocks laid over it, as the cascade does.
// Desktop (dark only) is the Threads dark set with its own block and the soft-text layer over it; Desktop in
// the light theme is the Threads light set, because no Desktop rule matches there. A soft-text version is its
// base plus the soft-text layer in dark, and equals its base in light.
// Since XTRM-1048 it also holds the sidebar's status dot to 3:1 against the sidebar: the dot carries
// the state alone, so its colour is a non-text mark that must stay visible in every palette.
// Since XTRM-1155 it also holds the chrome marks to 3:1: the header icon buttons, the sidebar collapse
// control and the host glyph paint in --x-icon-ink, which soft text dims to #8e8e8e.
// Usage: node scripts/contrast-check.mjs   (exit 1 when a text pair is below 4.5:1, or a dot or chrome mark below 3:1)
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { SIDEBAR_DOT } from "../src/lib/status-dot.ts"

const css = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8")

function block(selector) {
  const start = css.indexOf(selector)
  const open = css.indexOf("{", start)
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1
    if (css[i] === "}") {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  throw new Error(`block not found: ${selector}`)
}

function tokens(text) {
  const out = {}
  for (const match of text.matchAll(/--x-([\w-]+):\s*([^;]+);/g)) out[match[1]] = match[2].trim().replace(/\/\*.*?\*\//g, "").trim()
  return out
}

const threadsLight = tokens(block(":root {"))
const dark = tokens(block(':root[data-theme="dark"]'))
const threadsChatDark = tokens(block(':root[data-palette="threads"][data-theme="dark"] {'))
const threadsSidebarDark = tokens(block(':root[data-sidebar="threads"][data-theme="dark"] {'))
const consoleAll = tokens(block(':root[data-palette="console"] {'))
const consoleDark = tokens(block(':root[data-palette="console"][data-theme="dark"]'))
const desktopDark = tokens(block(':root[data-palette="desktop"][data-theme="dark"] {'))
// The text-only layer Desktop and the soft-text versions share (XTRM-1053).
const softText = tokens(block(':root[data-text="soft"][data-theme="dark"] {'))
// The Desktop sidebar's selected row. It is READ, not assumed: whatever the rule stops declaring, the
// selected plane stops painting, and the checks below fail instead of passing on a substituted colour.
const selectedRow = tokens(block(':root[data-sidebar="desktop"][data-theme="dark"] [data-testid="sidebar"] [aria-selected="true"]'))
const consoleDarkSet = { ...threadsLight, ...dark, ...consoleAll, ...consoleDark }
const sets = [
  ["threads", "light", threadsLight],
  ["threads", "dark", { ...threadsLight, ...dark, ...threadsChatDark, ...threadsSidebarDark }],
  ["threads-soft", "light", threadsLight],
  ["threads-soft", "dark", { ...threadsLight, ...dark, ...threadsChatDark, ...threadsSidebarDark, ...softText }],
  ["console", "light", { ...threadsLight, ...consoleAll }],
  ["console", "dark", consoleDarkSet],
  ["console-soft", "light", { ...threadsLight, ...consoleAll }],
  ["console-soft", "dark", { ...consoleDarkSet, ...softText }],
  ["desktop", "light", threadsLight],
  ["desktop", "dark", { ...threadsLight, ...dark, ...desktopDark, ...softText }],
]

/** The final value of a token, following var(--x-name) the way the cascade does. */
function value(set, name) {
  let text = set[name]
  for (let guard = 0; guard < 8; guard += 1) {
    const ref = /^var\(--x-([\w-]+)\)$/.exec(text ?? "")
    if (!ref) break
    text = set[ref[1]]
  }
  if (text === undefined) throw new Error(`no token ${name}`)
  return text
}

function parse(value, under) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16))
  const rgb = /^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+))?\)$/.exec(value)
  if (rgb) {
    const alpha = rgb[4] === undefined ? 1 : Number(rgb[4])
    return [1, 2, 3].map((i, n) => Math.round(Number(rgb[i]) * alpha + under[n] * (1 - alpha)))
  }
  throw new Error(`cannot parse ${value}`)
}

function luminance([r, g, b]) {
  const lin = [r, g, b].map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

function mix(fg, bg, alpha) {
  return fg.map((v, i) => Math.round(v * alpha + bg[i] * (1 - alpha)))
}

// Transcript text roles and the planes they sit on. The first four planes are the Threads set;
// canvas, sidebar, composer-focus and code are the region roles the palette swaps; inset is the
// quiet panel in the thread, drawn at 40% over the canvas as ActivityDisclosure draws it.
// selected is the sidebar's selected row (the --x-selected wash over the sidebar); track is the segmented
// controls' control-plane track (--x-control, the plane the three controls actually paint).
const planes = ["deep", "surface", "raised", "control", "canvas", "sidebar", "composer-focus", "code", "inset", "selected", "track", "agent-bubble", "agent-code"]
const roles = [
  { name: "ink (prose 90%)", token: "ink", alpha: 0.9 },
  { name: "ink", token: "ink" },
  { name: "read (thread prose)", token: "read" },
  { name: "ink-muted (tool rows, meta, fold line)", token: "ink-muted" },
  { name: "accent-ink (links)", token: "accent-ink" },
  { name: "danger (failed, errors)", token: "danger" },
]

/**
 * The set as it paints inside the sidebar's selected row. The row rule is scoped to the Desktop
 * sidebar in the dark theme, so only that set takes its declarations; every other set paints its own
 * roles inside the row.
 */
function selected(set, palette, theme) {
  return palette === "desktop" && theme === "dark" ? { ...set, ...selectedRow } : set
}

/** The agent's prose bubble is one fixed grey per theme (operator's experiment, 2026-12-12), not a palette plane. */
const AGENT_BUBBLE = { light: [0xec, 0xec, 0xef], dark: [0x2a, 0x2a, 0x2a] }
const AGENT_CODE = { light: [0xff, 0xff, 0xff], dark: [0x41, 0x41, 0x41] }

function plane(set, name, theme) {
  if (name === "agent-bubble") return theme === "dark" ? AGENT_BUBBLE.dark : AGENT_BUBBLE.light
  if (name === "agent-code") return theme === "dark" ? AGENT_CODE.dark : AGENT_CODE.light
  if (name === "inset") {
    const canvas = parse(value(set, "canvas"), [255, 255, 255])
    return mix(parse(value(set, "inset"), canvas), canvas, 0.4)
  }
  if (name === "selected") return parse(value(set, "selected"), parse(value(set, "sidebar"), [255, 255, 255]))
  if (name === "track") return parse(value(set, "control"), parse(value(set, "canvas"), [255, 255, 255]))
  return parse(value(set, name), [255, 255, 255])
}

// ink-muted on control is the user bubble and the code toolbar; the others are the canvas and frames.
// Prose is held to 7:1 on the canvas in every palette; muted text to 4.5:1 there (the generic loop).
const PROSE_MIN = 7

let failures = 0
for (const [palette, theme, set] of sets) {
  for (const role of roles) {
    for (const name of planes) {
      // Error text never sits on a control, a selected sidebar row, a segmented track, or an inline code pill
      // (a pill carries code, and no ink light enough to pass on it could also be danger's hue).
      if (role.token === "danger" && ["control", "selected", "track", "agent-code"].includes(name)) continue
      // The inline code pill holds code only: muted meta never lands inside it.
      if (role.token === "ink-muted" && name === "agent-code") continue
      const bg = plane(set, name, theme)
      const rowSet = name === "selected" ? selected(set, palette, theme) : set
      let fg = parse(value(rowSet, role.token), bg)
      if (role.alpha) fg = mix(fg, bg, role.alpha)
      const result = ratio(fg, bg)
      const ok = result >= 4.5
      if (!ok) failures += 1
      console.log(`${ok ? "PASS" : "FAIL"} ${palette.padEnd(12)} ${theme.padEnd(5)} ${role.name.padEnd(40)} on ${name.padEnd(14)} ${result.toFixed(2)}`)
    }
  }
  const bg = plane(set, "canvas")
  const prose = ratio(parse(value(set, "read"), bg), bg)
  if (prose < PROSE_MIN) failures += 1
  console.log(`${prose >= PROSE_MIN ? "PASS" : "FAIL"} ${palette.padEnd(12)} ${theme.padEnd(5)} thread prose (read) on canvas, minimum 7:1 ${prose.toFixed(2)}`)
}
// The Threads dark Markdown frame overrides its two local tokens, not the palette-wide code well.
const fenced = tokens(block(':root[data-palette="threads"][data-theme="dark"] .xtrm-code[data-code-frame]'))
for (const [palette, theme, set] of sets) {
  if (!palette.startsWith("threads") || theme !== "dark") continue
  const frame = { ...set, ...fenced }
  const bg = parse(value(frame, "code"), [255, 255, 255])
  const inline = parse(value(set, "agent-code"), [255, 255, 255])
  const same = bg.every((channel, i) => channel === inline[i])
  if (!same) failures += 1
  console.log(`${same ? "PASS" : "FAIL"} ${palette} fenced and inline code share the same plane`)
  for (const token of ["ink", "ink-muted"]) {
    const result = ratio(parse(value(frame, token), bg), bg)
    if (result < 4.5) failures += 1
    console.log(`${result >= 4.5 ? "PASS" : "FAIL"} ${palette} fenced code ${token} ${result.toFixed(2)}`)
  }
}

// XTRM-1307: the sidebar PR pill paints its state on bg-control (merged success-ink, closed full ink, open
// ink-muted — the latter two already gated by their roles above), including on a selected row. Held to the
// same 4.5:1 in every palette. (Closed as danger measured 4.20:1 on the Desktop selected row — measured, rejected.)
for (const [palette, theme, set] of sets) {
  for (const name of ["control", "selected"]) {
    const bg = plane(set, name, theme)
    const rowSet = name === "selected" ? selected(set, palette, theme) : set
    for (const token of ["success-ink"]) {
      const result = ratio(parse(value(rowSet, token), bg), bg)
      const ok = result >= 4.5
      if (!ok) failures += 1
      console.log(`${ok ? "PASS" : "FAIL"} ${palette.padEnd(12)} ${theme.padEnd(5)} ${("pr pill " + token).padEnd(40)} on ${name.padEnd(14)} ${result.toFixed(2)}`)
    }
  }
}
// ink-faint is a glyph and heading role only; it must not carry transcript text.
for (const [palette, theme, set] of sets) {
  const bg = plane(set, "canvas")
  console.log(`INFO ${palette.padEnd(12)} ${theme.padEnd(5)} ink-faint (glyphs only, not text) on canvas ${ratio(parse(value(set, "ink-faint"), bg), bg).toFixed(2)}`)
}

/** The token and alpha a dot class paints with; `bg-transparent` means the border draws the ring. */
function paint(classes) {
  const fill = /(?:^|\s)bg-([a-z-]+)(?:\/(\d+))?(?=\s|$)/.exec(classes)
  const ring = /(?:^|\s)border-([a-z-]+)(?:\/(\d+))?(?=\s|$)/.exec(classes)
  const [token, alpha] = fill[1] === "transparent" && ring ? [ring[1], ring[2]] : [fill[1], fill[2]]
  return { token, alpha: alpha === undefined ? 1 : Number(alpha) / 100 }
}

// XTRM-1048: the sidebar's status dot is the only mark of the state (the state word left line 2), so
// each dot colour is checked against the sidebar plane it sits on, at the 3:1 non-text minimum.
let dotFailures = 0
for (const [palette, theme, set] of sets) {
  const bg = plane(set, "sidebar")
  for (const [status, classes] of Object.entries(SIDEBAR_DOT)) {
    const { token, alpha } = paint(classes)
    const fg = mix(parse(value(set, token), bg), bg, alpha)
    const result = ratio(fg, bg)
    if (result < 3) dotFailures += 1
    console.log(`${result >= 3 ? "PASS" : "FAIL"} ${palette.padEnd(12)} ${theme.padEnd(5)} ${("dot " + status).padEnd(40)} on ${"sidebar".padEnd(14)} ${result.toFixed(2)}`)
  }
}

// XTRM-1155: the chrome marks — the header's icon buttons, the sidebar's collapse control, the host glyph
// and the host glyph — are non-text marks, so each is held to the 3:1 minimum against the planes it sits
// on, not the 4.5:1 text floor. Soft text dims them to #8e8e8e, which clears 3:1 everywhere except
// Desktop's #454545 selected row; there the same rule that lifts muted text lifts the marks, so the
// selected row is read in --x-ink-muted-selected.
const iconPlanes = ["sidebar", "deep", "surface", "raised", "control", "canvas", "selected"]
let iconFailures = 0
for (const [palette, theme, set] of sets) {
  for (const name of iconPlanes) {
    const bg = plane(set, name)
    const result = ratio(parse(value(name === "selected" ? selected(set, palette, theme) : set, "icon-ink"), bg), bg)
    if (result < 3) iconFailures += 1
    console.log(`${result >= 3 ? "PASS" : "FAIL"} ${palette.padEnd(12)} ${theme.padEnd(5)} ${"icon-ink chrome marks".padEnd(40)} on ${name.padEnd(14)} ${result.toFixed(2)}`)
  }
}

// XTRM-1307: the PR state marks (t3code's pullRequestIcons tones: open emerald, draft zinc, closed red,
// merged violet) are non-text glyphs on the sidebar row, so each is held to 3:1 against the sidebar and
// its selected row in every palette.
let prFailures = 0
for (const [palette, theme, set] of sets) {
  for (const name of ["sidebar", "selected"]) {
    const bg = plane(set, name)
    const rowSet = name === "selected" ? selected(set, palette, theme) : set
    for (const token of ["pr-open", "pr-draft", "pr-closed", "pr-merged"]) {
      const result = ratio(parse(value(rowSet, token), bg), bg)
      const ok = result >= 3
      if (!ok) prFailures += 1
      console.log(`${ok ? "PASS" : "FAIL"} ${palette.padEnd(12)} ${theme.padEnd(5)} ${("pr mark " + token).padEnd(40)} on ${name.padEnd(14)} ${result.toFixed(2)}`)
    }
  }
}

// Read the actual bubble and ink for every palette, including Threads dark.
for (const [palette, theme, set] of sets) {
  const bg = parse(value(set, "operator-bubble"), [255, 255, 255])
  const result = ratio(parse(value(set, "operator-ink"), bg), bg)
  if (result < PROSE_MIN) failures += 1
  console.log(`${result >= PROSE_MIN ? "PASS" : "FAIL"} ${palette} ${theme} operator bubble ink ${result.toFixed(2)}`)
}

if (failures) {
  console.error(`${failures} pair(s) below 4.5:1`)
}
if (dotFailures) {
  console.error(`${dotFailures} sidebar dot(s) below 3:1`)
}
if (iconFailures) {
  console.error(`${iconFailures} chrome mark(s) below 3:1`)
}
if (prFailures) {
  console.error(`${prFailures} PR state mark(s) below 3:1`)
}
if (failures || dotFailures || iconFailures || prFailures) process.exit(1)
console.log(`all transcript text roles >= 4.5:1 (Desktop dark muted text on a selected row reads in --x-ink-muted-selected), prose >= 7:1 on the canvas, and all sidebar status dots >= 3:1, and all chrome marks (icon-ink) >= 3:1, in all five palettes`)
