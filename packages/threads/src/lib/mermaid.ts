/**
 * Mermaid, dressed in the console's tokens (operator, 2026-12-04: a ```mermaid fence in a reply
 * should read as a diagram, not as source).
 *
 * Three rules keep it inside the design language:
 *
 * 1. No new colour. Every colour mermaid paints is read from the live `--x-*` custom properties at
 *    render time, so all five palettes and both themes come out right without a second palette to
 *    maintain (DESIGN.md §2 principle 1, Restraint).
 * 2. Flat fills. Mermaid's `base` theme defaults to gradients and a drop shadow; both are switched
 *    off, because the console paints with planes and hairlines, never with bevel.
 * 3. Monochrome ramps. Pie slices, git branches and class-def colour scales would normally get a
 *    generated hue ramp; here they alternate two planes (`--x-code` and `--x-control`) and take
 *    their identity from the hairline, because a tint ramp is the one thing the token set forbids.
 *    The diagram types that need a hue for meaning get the token that already carries it: a note
 *    takes `--x-note`, a critical gantt bar `--x-danger`, today's line `--x-accent`.
 *
 * Not every colour mermaid paints comes from `themeVariables`. The sequence diagram hardcodes
 * `#eaeaea` for an actor box, the ER diagram draws its cardinality markers with `fill="white"`, the
 * journey diagram keeps actor and section palettes in its own config (`actorColours`, `sectionFills`)
 * and writes `#666` into its bands, the gantt axis is stamped at 10px with `fill="#000"`, and the
 * quadrant chart reads sixteen `quadrant*Fill` variables. Each is handled where it is reachable — the
 * journey and the quadrant through their config or theme variables, the rest through `SCOPE_CSS`
 * below, a stylesheet inside the SVG where every value is still `var(--x-*)` resolved by the browser
 * against the document. `npm run test:mermaid` is the net: it fails if a drawing paints a colour that
 * is not a token, in every palette and both themes — for the frames the theme paints.
 *
 * An author's own fill is the other side of the same gate (operator, 2026-12-04: "if a diagram's
 * background is light the text color doesn't adapt to it so nothing is visible"). A reply may keep a
 * tint of its own, and the console's obligation is then only that the label reads on it;
 * `repairLabelContrast` below measures and satisfies that. So the gate asserts token-only paint where
 * the theme paints, and label contrast where the reply does.
 */

/** The token names the diagram themes read, as one list so `readThemeTokens` cannot drift. */
const TOKENS = {
  plane: "--x-surface",
  deep: "--x-deep",
  raised: "--x-raised",
  well: "--x-code",
  control: "--x-control",
  ink: "--x-ink",
  muted: "--x-ink-muted",
  border: "--x-border-strong",
  borderMuted: "--x-border-muted",
  note: "--x-note",
  danger: "--x-danger",
  accent: "--x-accent",
} as const

export type ThemeTokens = Record<keyof typeof TOKENS, string>

/** Read the diagram's colours off the document. `var()` references are already substituted here. */
export function readThemeTokens(root: HTMLElement = document.documentElement): ThemeTokens {
  const style = getComputedStyle(root)
  const read = (name: string) => style.getPropertyValue(name).trim()
  return Object.fromEntries(Object.entries(TOKENS).map(([key, name]) => [key, read(name)])) as ThemeTokens
}

const FONT = '"Figtree Variable", ui-sans-serif, system-ui, sans-serif'

/** Two planes alternating: the only ramp the token set allows (see rule 3 above). */
function alternate(tokens: ThemeTokens, count: number, prefix: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (let index = 0; index < count; index += 1) {
    out[`${prefix}${index}`] = index % 2 === 0 ? tokens.well : tokens.control
  }
  return out
}

/**
 * Mermaid's `base` theme variables for one palette and theme. Mermaid derives every variable it
 * finds unset from `primaryColor`/`secondaryColor`/`lineColor` with `khroma` lightness shifts, so
 * the ones that matter are named here and the rest inherit a plane instead of a hue.
 */
export function themeVariablesFrom(tokens: ThemeTokens) {
  const text = { color: tokens.ink, textColor: tokens.ink, nodeTextColor: tokens.ink }
  return {
    background: "transparent",
    fontFamily: FONT,
    fontSize: "14px",
    useGradient: false,
    dropShadow: "none",

    primaryColor: tokens.well,
    primaryTextColor: tokens.ink,
    primaryBorderColor: tokens.border,
    secondaryColor: tokens.control,
    secondaryTextColor: tokens.ink,
    secondaryBorderColor: tokens.border,
    tertiaryColor: tokens.raised,
    tertiaryTextColor: tokens.ink,
    tertiaryBorderColor: tokens.border,
    mainBkg: tokens.well,
    nodeBkg: tokens.well,
    nodeBorder: tokens.border,
    lineColor: tokens.border,
    titleColor: tokens.ink,
    edgeLabelBackground: tokens.plane,
    defaultLinkColor: tokens.border,
    arrowheadColor: tokens.border,
    clusterBkg: tokens.control,
    clusterBorder: tokens.borderMuted,
    ...text,

    // Sequence: lifelines and boxes are the code well, signals the hairline.
    actorBkg: tokens.well,
    actorBorder: tokens.border,
    actorTextColor: tokens.ink,
    actorLineColor: tokens.border,
    signalColor: tokens.border,
    signalTextColor: tokens.muted,
    labelBoxBkgColor: tokens.well,
    labelBoxBorderColor: tokens.border,
    labelTextColor: tokens.ink,
    loopTextColor: tokens.muted,
    activationBkgColor: tokens.control,
    activationBorderColor: tokens.border,

    // Notes are the one place a tone is allowed, and it rides the border so the fill stays quiet.
    noteBkgColor: tokens.control,
    noteTextColor: tokens.ink,
    noteBorderColor: tokens.note,

    // Gantt: bars are planes; today's line and a critical bar keep the tokens that already mean them.
    sectionBkgColor: tokens.control,
    sectionBkgColor2: tokens.control,
    altSectionBkgColor: tokens.well,
    gridColor: tokens.borderMuted,
    taskBkgColor: tokens.well,
    taskBorderColor: tokens.border,
    taskTextColor: tokens.ink,
    taskTextDarkColor: tokens.ink,
    taskTextOutsideColor: tokens.ink,
    taskTextLightColor: tokens.ink,
    taskTextClickableColor: tokens.ink,
    activeTaskBkgColor: tokens.control,
    activeTaskBorderColor: tokens.border,
    doneTaskBkgColor: tokens.control,
    doneTaskBorderColor: tokens.borderMuted,
    critBkgColor: tokens.danger,
    critBorderColor: tokens.danger,
    todayLineColor: tokens.accent,

    // Monochrome ramps (rule 3).
    ...alternate(tokens, 12, "cScale"),
    pieStrokeColor: tokens.border,
    pieStrokeWidth: "1px",
    pieOuterStrokeColor: tokens.border,
    pieOuterStrokeWidth: "1px",
    pieTitleTextColor: tokens.ink,
    pieSectionTextColor: tokens.ink,
    pieLegendTextColor: tokens.ink,
    ...alternate(tokens, 12, "pie"),
    ...alternate(tokens, 8, "git"),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`gitInv${index}`, tokens.ink])),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`gitBranchLabel${index}`, tokens.ink])),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`tagLabelColor${index}`, tokens.ink])),

    // Class and state diagrams.
    classText: tokens.ink,
    labelColor: tokens.ink,
    altBackground: tokens.control,

    // ER attributes and entity rows alternate the same two planes.
    attributeBackgroundColorOdd: tokens.well,
    attributeBackgroundColorEven: tokens.control,
    rowOdd: tokens.well,
    rowEven: tokens.control,

    // User journey sits on planes too (it has no hue of its own in this palette).
    fillType0: tokens.well,
    fillType1: tokens.control,
    fillType2: tokens.well,
    fillType3: tokens.control,
    fillType4: tokens.well,
    fillType5: tokens.control,
    fillType6: tokens.well,
    fillType7: tokens.control,

    // The quadrant chart has sixteen variables of its own and defaults every one to a generated hue.
    quadrant1Fill: tokens.well,
    quadrant2Fill: tokens.control,
    quadrant3Fill: tokens.control,
    quadrant4Fill: tokens.well,
    quadrant1TextFill: tokens.ink,
    quadrant2TextFill: tokens.ink,
    quadrant3TextFill: tokens.ink,
    quadrant4TextFill: tokens.ink,
    quadrantPointFill: tokens.ink,
    quadrantPointTextFill: tokens.ink,
    quadrantXAxisTextFill: tokens.muted,
    quadrantYAxisTextFill: tokens.muted,
    quadrantTitleFill: tokens.ink,
    quadrantInternalBorderStrokeFill: tokens.borderMuted,
    quadrantExternalBorderStrokeFill: tokens.border,

    // Timeline and mindmap draw a dividing line in the inverted scale colour of their section.
    ...alternate(tokens, 12, "cScaleInv"),

    // A diagram label is content, not chrome, so it never goes below the body floor the transcript
    // already sets for small text. Git commit and tag labels default to 10px; the gantt axis is
    // handled in SCOPE_CSS because it is a presentation attribute.
    commitLabelFontSize: "11px",
    tagLabelFontSize: "11px",
    commitLabelColor: tokens.muted,
    commitLabelBackground: tokens.well,
  }
}

/**
 * The colours and sizes mermaid bakes past `themeVariables`. `themeCSS` is appended to the SVG's own
 * stylesheet, so these rules are scoped to one drawing (mermaid prefixes each with `#<diagram-id>`) and
 * every value is a `var(--x-*)` the browser resolves against the document: still no second palette, and
 * a theme change re-resolves them without an extra attribute to clear.
 *
 * Grouped by what forces each rule:
 *
 * A presentation attribute the renderer stamps. A stylesheet rule beats an attribute, so these win
 * without `!important`:
 * - `.actor-box > rect` — the sequence diagram writes `fill="#eaeaea"` on an actor's box.
 * - `.only_one`/`.zeroOrOne`/`.one_or_more`/`.zeroOrMore` — the ER cardinality glyphs are written with
 *   `fill="white"`, and the circle itself carries no class.
 * - marker paths — a sequence arrow head is a `<marker>` drawn with `stroke="#000000"`; `.filled-head`
 *   is the solid variant and takes fill only.
 * - `.grid .tick text` — the gantt axis is written at `font-size="10"` with `fill="#000"`, below the
 *   transcript's 11px floor.
 *
 * A hardcoded literal with no class to aim at. Matching the literal the renderer writes is the only
 * handle these have; a mermaid upgrade that changes it fails `test:mermaid` loudly rather than silently
 * painting grey:
 * - `rect[stroke="#666"]` / `circle[fill="#666"]` — a journey's section bands and the eyes on its faces.
 *
 * A palette held outside `themeVariables`, in the diagram's own module state:
 * - `.row-rect-*` — ER entity attribute rows, whose theme variables reach only one code path.
 * - `.journey-section`, `.actor-N`, `.task-type-N`/`.section-type-N` — a journey reads its actor and
 *   section palettes from config at draw time; these also cover the `var(--x-*)` refs set in the
 *   config above, which the browser cannot resolve inside a stylesheet mermaid generates.
 * - `.face`, `.mouth`, `.label text` — the journey's smiley and its label colours.
 * - `.divider` — an ER entity separator, hardcoded grey.
 * - `line[class^="node-line-"]` — timeline and mindmap draw a hairline under each node in `cScaleInv`.
 */
const SCOPE_CSS = `
  .actor-box > rect { fill: var(--x-code); stroke: var(--x-border-strong); }
  .only_one path, .zeroOrOne path, .one_or_more path { fill: var(--x-ink-muted); stroke: var(--x-ink-muted); }
  .only_one circle, .zeroOrOne circle, .zeroOrMore circle, .oneOrMore circle { fill: var(--x-code); stroke: var(--x-ink-muted); }
  marker[id$="stickTopArrowHead"] path, marker[id$="stickBottomArrowHead"] path,
  marker[id$="solidTopArrowHead"] path, marker[id$="solidBottomArrowHead"] path { stroke: var(--x-border-strong); fill: var(--x-border-strong); }
  marker[id$="filled-head"] path { fill: var(--x-border-strong); }
  .grid .tick text { font-size: 11px; fill: var(--x-ink-muted); }

  rect[stroke="#666"] { stroke: var(--x-border-strong); }
  circle[fill="#666"] { fill: var(--x-ink-muted); stroke: var(--x-ink-muted); }

  .row-rect-odd path { fill: var(--x-code); }
  .row-rect-even path { fill: var(--x-control); }
  .divider path { fill: var(--x-border-strong); stroke: var(--x-border-strong); }
  line[class^="node-line-"] { stroke: var(--x-border-strong); }

  rect.journey-section { fill: var(--x-control); }
  rect.actor-0, rect.actor-1, rect.actor-2, rect.actor-3, rect.actor-4, rect.actor-5,
  circle.actor-0, circle.actor-1, circle.actor-2, circle.actor-3, circle.actor-4, circle.actor-5 { fill: var(--x-code); stroke: var(--x-border-strong); }
  rect.task-type-0, rect.section-type-0, rect.task-type-2, rect.section-type-2 { fill: var(--x-deep); }
  rect.task-type-1, rect.section-type-1, rect.task-type-3, rect.section-type-3 { fill: var(--x-control); }
  rect.task-type-4, rect.section-type-4, rect.task-type-6, rect.section-type-6 { fill: var(--x-deep); }
  rect.task-type-5, rect.section-type-5, rect.task-type-7, rect.section-type-7 { fill: var(--x-control); }
  text.journey-section { fill: var(--x-ink); }
  .face { fill: var(--x-control); stroke: var(--x-ink-muted); }
  .mouth { stroke: var(--x-ink-muted); }
  .label text { fill: var(--x-ink); }
`

/** Does this fence language name a diagram? ` ```mermaid `, in any case. */
export function isMermaidLanguage(language: string | undefined): boolean {
  return language !== undefined && language.toLowerCase() === "mermaid"
}

type MermaidModule = typeof import("mermaid")["default"]

let loader: Promise<MermaidModule> | undefined

/**
 * The library is ~5.4 MB as built (mermaid plus elk, cytoscape and d3) and none of it is needed until
 * a reply carries a diagram, so this is a dynamic import. It stays lazy only because mermaid has NO
 * entry in `vite.config.ts`'s chunk table: naming it made Vite hoist its preload helper into the
 * mermaid chunk, which the entry then imported statically, which put the whole library on every cold
 * load. `scripts/load-check.mjs` is what proves the boundary still holds.
 */
export function loadMermaid(): Promise<MermaidModule> {
  loader ??= import("mermaid").then((module) => module.default)
  return loader
}

/**
 * An author's own fill wins over the theme, and the label colour does not follow it (operator,
 * 2026-12-04: "if a diagram's background is light the text color doesn't adapt to it so nothing is
 * visible"). A reply that writes `classDef bad fill:#fde8e8` gets a light box under mermaid's `base`
 * theme, while the label keeps whatever `textColor` the theme supplied — so in a dark transcript the
 * operator's own red/green tint diagrams came out as pale text on a pale box, contrast about 1.1:1.
 *
 * A reply's colour can arrive two ways: `classDef … fill:` in the source, or a
 * `%%{init: themeVariables}%%` directive. Both repaint a box, and both leave the label on the theme's
 * ink (measured: a `mainBkg: "#ff00ff"` directive fills every node rectangle, and `primaryColor`
 * happens to be inert only because this renderer pins `mainBkg`/`nodeBkg`). The pass below reads the
 * ground each label actually lands on, so it is indifferent to which route the reply took.
 *
 * The fix is not to override the author's colour: their tint carries meaning, and the console only
 * guarantees that the *label* is readable. After mermaid returns the SVG it is placed in a detached
 * host for one measurement pass, every label's actual ground is read from the shapes painted behind
 * it, and a label whose ink falls below the contrast floor is repainted with whichever token reads
 * best on that ground. No new colour is introduced: the candidates are the document's own tokens, so
 * the same pass resolves correctly in all five palettes and both themes.
 */
const CONTRAST_FLOOR = 4.5

/** Relative luminance of an `rgb()`/`rgba()`/hex colour, or null when the value is not measurable. */
function channelLuminance(value: string): number | null {
  const text = value.trim().toLowerCase()
  if (text === "" || text === "none" || text === "transparent" || text === "currentcolor") return null
  const rgb = /^rgba?\(([^)]+)\)$/.exec(text)
  const hex = /^#([0-9a-f]{3,8})$/.exec(text)
  let parts: number[] | null = null
  if (rgb) {
    const [r, g, b, a] = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    if (a !== undefined && a < 0.5) return null
    parts = [r, g, b]
  } else if (hex) {
    const digits = hex[1]
    const full = digits.length <= 4 ? digits.split("").map((c) => c + c).join("") : digits
    parts = [
      Number.parseInt(full.slice(0, 2), 16),
      Number.parseInt(full.slice(2, 4), 16),
      Number.parseInt(full.slice(4, 6), 16),
    ]
  }
  if (!parts || parts.some((part) => !Number.isFinite(part))) return null
  const [r, g, b] = parts.map((part) => {
    const channel = part / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/**
 * The shape whose fill is behind a label. A label group carries an empty placeholder `<rect>` of its own
 * (mermaid emits `<g class="label"><rect></rect><foreignObject>…`), so a shape only counts when it
 * actually paints an area — otherwise the placeholder's default black fill is read as the ground and
 * the label looks perfectly legible on it while being invisible on the real box behind it.
 */
function groundOf(label: Element): Element | null {
  const shape = "rect,polygon,circle,ellipse,path"
  const paints = (node: Element): boolean => {
    if (node.tagName === "path") return (node.getAttribute("d") ?? "").trim().length > 0
    const box = node.getBoundingClientRect()
    return box.width > 0.5 && box.height > 0.5
  }
  for (let node: Element | null = label.parentElement; node; node = node.parentElement) {
    if (node.tagName === "svg") break
    for (const own of node.querySelectorAll(`:scope > ${shape}`)) {
      if (paints(own)) return own
    }
  }
  return null
}

/**
 * Repaint the labels that would be unreadable on the ground actually painted behind them. Runs on a
 * detached-but-attached host (a CSS custom property only resolves inside the document) and returns
 * the corrected markup; the host is a 1px, `opacity: 0` box so it never paints or shifts layout.
 */
function repairLabelContrast(markup: string, tokens: ThemeTokens): string {
  if (typeof document === "undefined") return markup
  const host = document.createElement("div")
  host.style.cssText = "position:absolute;top:0;left:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none"
  host.innerHTML = markup
  document.body.appendChild(host)
  try {
    const frame = getComputedStyle(document.documentElement).getPropertyValue("--x-code").trim()
    // The candidates are tokens, never new colours: the ink the theme asks for, then the planes that
    // can stand in for it — a light box takes the darkest plane as its ink, a dark box the lightest.
    const candidates = [tokens.ink, tokens.deep, tokens.plane, tokens.control, tokens.raised]
      .map((value) => ({ value, luminance: channelLuminance(value) }))
      .filter((entry): entry is { value: string; luminance: number } => entry.luminance !== null)
    const labels = host.querySelectorAll("text, span, div")
    for (const label of labels) {
      if (label.querySelector("text, span, div")) continue
      const text = label.textContent?.trim()
      if (!text) continue
      const paint = label.tagName === "text" ? (label.querySelector("tspan") ?? label) : label
      const style = getComputedStyle(paint)
      const current = channelLuminance(label.tagName === "text" ? style.fill : style.color)
      const groundElement = groundOf(label)
      const ground = channelLuminance(
        groundElement ? getComputedStyle(groundElement).fill : frame,
      )
      if (current === null || ground === null) continue
      if (contrastRatio(current, ground) >= CONTRAST_FLOOR) continue
      let best = { value: tokens.ink, ratio: contrastRatio(current, ground) }
      for (const candidate of candidates) {
        const ratio = contrastRatio(candidate.luminance, ground)
        if (ratio > best.ratio) best = { ...candidate, ratio }
      }
      if (best.ratio <= contrastRatio(current, ground)) continue
      if (label.tagName === "text") (paint as SVGElement).style.fill = best.value
      else (label as HTMLElement).style.color = best.value
    }
    return host.innerHTML
  } finally {
    host.remove()
  }
}

let serial = 0
let queue: Promise<unknown> = Promise.resolve()

/**
 * Render one diagram to SVG. Calls are serialised: `mermaid.initialize` sets module-wide state, so
 * two diagrams on different themes rendering at once would paint one of them in the other's colours.
 * The id is a plain counter because mermaid turns it into CSS selectors, and React's `useId` colons
 * would break them.
 */
export function renderDiagram(source: string): Promise<string> {
  const run = queue.then(async () => {
    const mermaid = await loadMermaid()
    const themeTokens = readThemeTokens()
    mermaid.initialize({
      startOnLoad: false,
      theme: "base",
      themeVariables: themeVariablesFrom(themeTokens),
      themeCSS: SCOPE_CSS,
      fontFamily: FONT,
      // Sanitised by mermaid's own DOMPurify pass at `strict`. That pass strips event handlers and
      // <script>, but it does not stop a reply from changing HOW the diagram is rendered: a fence may
      // carry `%%{init: ...}%%` directives, and `themeCSS` and the per-diagram options are not in
      // mermaid's `secure` list (only secure/securityLevel/startOnLoad/maxTextSize/
      // suppressErrorRendering/maxEdges are). A directive can therefore replace SCOPE_CSS or set
      // `htmlLabels: true`, which puts label text in a foreignObject where a remote `<img src>` is
      // fetched — a privacy leak for a hostile reply, not script execution. The gate draws a
      // directive fence so this stays observed rather than remembered.
      securityLevel: "strict",
      suppressErrorRendering: true,
      // The other half of that boundary: directives are merged into the config before a render, and
      // only the keys in `secure` are refused. Listing the ones that decide how a diagram looks means
      // a reply cannot swap the theme, replace SCOPE_CSS, or turn on foreign-HTML labels for the whole
      // document. `scripts/mermaid-check.mjs` draws a directive fence and asserts the reply lost.
      secure: ["theme", "themeCSS", "themeVariables", "htmlLabels", "look", "layout"],
      look: "classic",
      // Natural size, scrolled by the frame: scaling a wide diagram down to the lane turns its text
      // into a grey smear, and the transcript's own rule is a box that scrolls (§5.4).
      flowchart: { useMaxWidth: false, htmlLabels: false, curve: "basis" },
      sequence: { useMaxWidth: false },
      gantt: { useMaxWidth: false },
      class: { useMaxWidth: false },
      state: { useMaxWidth: false },
      er: { useMaxWidth: false },
      pie: { useMaxWidth: false },
      mindmap: { useMaxWidth: false },
      timeline: { useMaxWidth: false },
      quadrantChart: { useMaxWidth: false },
      // A journey keeps its actor and section palettes in its own config, read once at module load in
      // some code paths, so they are named here as token references rather than left to mermaid's
      // chartreuse and lawn-green defaults.
      journey: {
        useMaxWidth: false,
        actorColours: [`var(--x-code)`, `var(--x-control)`, `var(--x-raised)`],
        sectionFills: [`var(--x-deep)`, `var(--x-control)`, `var(--x-deep)`, `var(--x-control)`],
        sectionColours: [`var(--x-ink)`],
        titleColor: `var(--x-ink)`,
      },
      block: { useMaxWidth: false },
      c4: { useMaxWidth: false },
    })
    serial += 1
    const { svg } = await mermaid.render(`threads-diagram-${serial}`, source)
    // An author's own fill is theirs to keep; their label is still ours to keep readable.
    return repairLabelContrast(svg, themeTokens)
  })
  queue = run.catch(() => undefined)
  return run
}

type Listener = () => void
const listeners = new Set<Listener>()
let observer: MutationObserver | undefined

/**
 * Re-render on a theme or palette change. The app writes `data-theme`, and `applyColours` writes
 * `data-palette`/`data-sidebar`/`data-text` on `<html>` (`src/lib/palette.ts`); an SVG already on
 * screen carries the old colours in attributes, so the only reliable signal is the attribute.
 *
 * The observer is created once and never disconnected, which is correct for a page whose lifetime is
 * the document's: there is no state after a diagram to return to. One mounted diagram, a hundred, or
 * none, it is a single observer on one element — it does not grow with the transcript. Every caller
 * still unsubscribes, so an unmounted frame is dropped from the set rather than called.
 */
export function watchTheme(listener: Listener): () => void {
  listeners.add(listener)
  if (!observer) {
    observer = new MutationObserver(() => {
      for (const entry of listeners) entry()
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette", "data-sidebar", "data-text"],
    })
  }
  return () => {
    listeners.delete(listener)
  }
}
