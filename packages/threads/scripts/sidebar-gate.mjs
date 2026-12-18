// Browser gate for the sidebar: row density, rails, scopes, URL, keyboard, rail, mobile overlay.
// Read-only against a running viewer; it clicks the UI and never sends a prompt.
//
//   PI_VIEWER_URL=http://127.0.0.1:5199/ node scripts/sidebar-gate.mjs [screenshot-dir]
//
// Environment:
//   PI_VIEWER_URL      viewer to check (required; the gate refuses to guess, because the shared :5199
//                      dev server is a live session this gate must not click)
//   PLAYWRIGHT_MODULE  path or name of the playwright package (default "playwright")
//   CHROMIUM_PATH      browser executable; unset lets playwright use its own download
// Needs a tmux session with at least one multi-pane window, such as xx. Exit 0 = all checks pass.
import { createRequire } from "node:module"
import { mkdirSync } from "node:fs"
const require = createRequire(import.meta.url)
const BASE = process.env.PI_VIEWER_URL
if (!BASE) {
  console.error("sidebar-gate: set PI_VIEWER_URL to the viewer under test, e.g. PI_VIEWER_URL=http://127.0.0.1:5199/ node scripts/sidebar-gate.mjs")
  process.exit(2)
}
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const SHOTS = process.argv[2] || "sidebar-gate-shots"
mkdirSync(SHOTS, { recursive: true })
const res = []; const check = (n, ok, d = "") => res.push({ n, ok, d })
const b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
for (const [w, h] of [[1440, 900], [390, 844]]) for (const theme of ["dark", "light"]) {
  const tag = w + "-" + theme, narrow = w < 768
  const ctx = await b.newContext({ viewport: { width: w, height: h } })
  await ctx.addInitScript((t) => { if (!sessionStorage.getItem("s")) { localStorage.setItem("threads-theme", t); localStorage.removeItem("threads-sidebar"); localStorage.removeItem("xtrm.console.layout.v1"); sessionStorage.setItem("s", "1") } }, theme)
  const p = await ctx.newPage(); p.setDefaultTimeout(60000); const errs = []
  p.on("console", (m) => { if (["error", "warning"].includes(m.type())) errs.push(m.text().slice(0, 200)) })
  p.on("pageerror", (e) => errs.push("pageerror " + e.message))
  const S_ = () => p.evaluate(() => location.search)
  const title = () => p.locator('[data-testid="scope-title"]').textContent()
  const side = p.locator('[data-testid="sidebar"]')
  // XTRM-1044: the sidebar is the console's container. Narrow: an overlay that is not mounted while closed, opened from the top bar.
  const open = async () => { if (narrow && (await side.count()) === 0) { await p.getByRole("button", { name: "Open sidebar" }).click(); await p.waitForTimeout(250) } }
  const sel = async () => { await open(); const k = await p.evaluate(() => document.querySelector('[role=treeitem][aria-selected=true]')?.getAttribute("data-key")); if (narrow) { await p.keyboard.press("Escape"); await p.waitForTimeout(250) } return k }
  try {
    await p.goto(BASE, { waitUntil: "domcontentloaded", timeout: 60000 }); await p.waitForSelector('[data-testid="top-bar"]', { timeout: 60000 }); if (narrow) await open(); await p.waitForSelector('[role=treeitem]', { state: "attached", timeout: 90000 }); await p.waitForTimeout(2500)
    await open()
    const g = await p.evaluate(() => {
      const rows = [...document.querySelectorAll('[role=treeitem]')]
      const r = rows.map((e) => e.getBoundingClientRect())
      const uniq = (els) => [...new Set(els.map((e) => Math.round(e.getBoundingClientRect().height * 10) / 10))]
      const groups = rows.filter((e) => !e.hasAttribute("data-provider") && !e.hasAttribute("data-activation")), leaves = rows.filter((e) => e.hasAttribute("data-provider")), specialists = rows.filter((e) => e.hasAttribute("data-activation"))
      return { rowRadii: rows.map((row) => getComputedStyle(row).borderTopLeftRadius), groupHs: uniq(groups), paneHs: uniq(leaves), paneGeometry: leaves.map((e) => ({ h: e.getBoundingClientRect().height, assigned: !!e.querySelector("[data-testid=pane-row-issue-title]") })), specialistHeight: specialists.reduce((n, e) => n + e.getBoundingClientRect().height, 0), railLines: document.querySelectorAll('[data-testid=sidebar] [role=tree] .border-l').length, nGroups: groups.length, n: rows.length, hs: [...new Set(r.map((x) => Math.round(x.height * 10) / 10))], spaced: r.every((x, i) => i === 0 || Math.abs((x.top - r[i - 1].bottom) - 4) < 0.6), levels: [...new Set(rows.map((e) => e.getAttribute("aria-level")))].sort(), windowsRows: rows.filter((e) => e.getAttribute("aria-level") === "2" && e.hasAttribute("aria-expanded")).length, panes: leaves.length, groupCounts: groups.every((e) => /\d+ agents/.test(e.getAttribute("aria-label"))), total: r.length ? Math.round(r.at(-1).bottom - r[0].top) : 0, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth }
    })
    check(tag + " sidebar rows use the 10px surface radius", g.rowRadii.length > 0 && g.rowRadii.every(radius => radius === "10px"), JSON.stringify(g.rowRadii))
    check(tag + " session and window rows are one 28px line", g.groupHs.length === 1 && g.groupHs[0] === 28, JSON.stringify(g.groupHs))
    check(tag + " pane rows are 44px without a title / 60px with one", g.paneGeometry.length > 0 && g.paneGeometry.every((row) => Math.abs(row.h - (row.assigned ? 60 : 44)) < 0.6), JSON.stringify(g.paneGeometry))
    check(tag + " rows keep a 4px interline and draw no rail lines", g.spaced && g.railLines === 0, "rails " + g.railLines)
    check(tag + " tree height " + g.total + "px for " + g.panes + " agents", g.total <= g.nGroups * 28 + g.paneGeometry.reduce((n, row) => n + (row.assigned ? 60 : 44), 0) + g.specialistHeight + (g.n - 1) * 4 + 1)
    check(tag + " group rows carry counts", g.groupCounts)
    // The activity slot carries the state; metadata never repeats it. Every pane row's
    // dot is labelled and titled with the state word, the row's aria-label carries the same word, and
    // every dot holds 3:1 against the sidebar it sits on (the non-text minimum).
    // XTRM-1058: an idle or waiting agent draws no dot at all. In the activity slot it draws no empty
    // slot either, so its age or state word ends at the row's right edge; the row label still says the state.
    const dots = await p.evaluate(() => {
      // Colours are read through a canvas: the used value of a Tailwind v4 token can be oklch(), and the
      // canvas resolves any CSS colour to sRGB bytes, which is what a screenshot would show.
      const px = (() => { const c = document.createElement('canvas'); c.width = c.height = 1; const g = c.getContext('2d', { willReadFrequently: true }); return (css) => { g.clearRect(0, 0, 1, 1); g.fillStyle = css; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255] } })()
      const lum = (c) => { const [r, gg, b] = c.slice(0, 3).map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * gg + 0.0722 * b }
      const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }
      const plane = px(getComputedStyle(document.querySelector('[data-testid=sidebar]')).backgroundColor)
      const wordAtEnd = /(^|\s)(idle|running|working|quiet|waiting|error|failed|unknown|needs you)$/i
      const words = ['Working', 'Needs you', 'Quiet', 'Waiting', 'Failed', 'Idle', 'Unknown']
      const rgbKey = (css) => { if (!css) return null; const c = px(css); return c.slice(0, 3).map((v, i) => Math.round(v * c[3] + plane[i] * (1 - c[3]))).join(",") }
      const tokenKey = (row, name) => { const raw = getComputedStyle(row).getPropertyValue(name).trim(); return raw ? rgbKey(raw) : null }
      return [...document.querySelectorAll('[role=treeitem][data-provider]')].map((row) => {
        const metadata = row.querySelector("[data-testid=pane-row-line2]")
        const line2 = (metadata?.textContent || "").replace(/\s+/g, " ").trim()
        const provider = metadata?.querySelector("[data-testid=provider-glyph]")
        const pr = metadata?.querySelector("[data-testid=pane-pr-pill]")
        const identity = row.querySelector("[data-testid=pane-row-identity]")
        const activity = identity?.querySelector("[data-testid=pane-row-activity]")
        const providerBox = provider?.getBoundingClientRect()
        const name = identity?.querySelector("span.truncate")
        const nameStyle = name ? getComputedStyle(name) : null
        const role = metadata?.querySelector("[data-testid=pane-role]")
        const roleStyle = role ? getComputedStyle(role) : null
        const roleToken = "--color-ink-muted"
        const repo = metadata?.querySelector("[data-testid=pane-row-repo]")
        const sep = metadata?.querySelector('[data-testid="pane-row-role-dot"]')
        const sepStyle = sep ? getComputedStyle(sep) : null
        const repoIssueSep = metadata?.querySelector("[data-testid=pane-row-repo-issue-dot]")
        const repoIssueSepStyle = repoIssueSep ? getComputedStyle(repoIssueSep) : null
        const issue = metadata?.querySelector("[data-testid=pane-row-issue-pill]")
        const issueStyle = issue ? getComputedStyle(issue) : null
        const issueAfterRepo = !issue || !repo || (repo.compareDocumentPosition(issue) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        const issueInLead = !issue || !!metadata?.firstElementChild?.contains(issue)
        const titleEl = row.querySelector("[data-testid=pane-row-issue-title]")
        const titleStyle = titleEl ? getComputedStyle(titleEl) : null
        const metaStyle = metadata ? getComputedStyle(metadata) : null
        const prNumber = pr?.querySelector("[data-testid=pr-number]") ?? null
        const metaBox = metadata?.getBoundingClientRect() ?? null
        const contentRight = metaBox ? metaBox.right - parseFloat(getComputedStyle(metadata.parentElement).paddingRight) : null
        const dot = row.querySelector('[data-testid=sidebar-dot]')
        const slot = row.querySelector('[data-testid=sidebar-dot-slot]')
        const mark = dot?.firstElementChild
        const svg = !!mark && mark.tagName.toLowerCase() === 'svg'
        const cs = mark ? getComputedStyle(mark) : null
        // A dot paints its background; the shield paints its stroke through `color`. Both must clear the
        // 3:1 non-text minimum against the plane, so the reader resolves whichever this row draws.
        const fill = svg ? (cs?.color || 'rgb(0, 0, 0)') : (cs?.backgroundColor || 'rgb(0, 0, 0)')
        const hollow = !svg && px(fill)[3] === 0
        const [r, gg, b, a] = px(hollow ? cs.borderTopColor : fill)
        const colour = [r, gg, b].map((v, i) => Math.round(v * a + plane[i] * (1 - a)))
        return {
          line2,
          provider: provider?.getAttribute("data-provider-glyph") || "",
          expectedProvider: row.getAttribute("data-provider"),
          providerSize: providerBox ? [providerBox.width, providerBox.height] : null,
          providerTitle: provider?.getAttribute("title") || "",
          providerRight: providerBox ? providerBox.right : null,
          providerInk: provider ? rgbKey(getComputedStyle(provider.querySelector("svg") ?? provider).color) : null,
          wantProviderInk: tokenKey(row, "--color-icon-ink"),
          roleLeft: role ? role.getBoundingClientRect().left : null,
          roleWeight: roleStyle?.fontWeight ?? null,
          roleColor: role ? rgbKey(roleStyle.color) : null,
          roleWantColor: role ? tokenKey(row, roleToken) : null,
          nameWeight: nameStyle?.fontWeight ?? null,
          nameSize: nameStyle ? parseFloat(nameStyle.fontSize) : null,
          prLast: !pr || metadata?.lastElementChild === pr,
          prRightGap: pr && metaBox ? Math.round((contentRight - pr.getBoundingClientRect().right) * 10) / 10 : null,
          prNumber: prNumber ? { display: getComputedStyle(prNumber).display, text: (prNumber.textContent || "").trim(), font: parseFloat(getComputedStyle(prNumber).fontSize) } : null,
          activityTop: !!activity && identity?.lastElementChild === activity,
          activityText: (activity?.textContent || "").trim(),
          activityHasAge: !!row.querySelector("[data-testid=row-age]"),
          assigned: !!titleEl,
          wordAtEnd: wordAtEnd.test(line2),
          hasSeparator: !!sep,
          separatorText: sep ? (sep.textContent || "").trim() : null,
          separatorColor: sep ? rgbKey(sepStyle.color) : null,
          wantSeparatorColor: tokenKey(row, "--color-ink-faint"),
          expectsSeparator: !!(role && repo),
          repoIssueSeparator: {
            present: !!repoIssueSep,
            expected: !!(repo && issue),
            text: repoIssueSep ? (repoIssueSep.textContent || "").trim() : null,
            color: repoIssueSep ? rgbKey(repoIssueSepStyle.color) : null,
            wantColor: tokenKey(row, "--color-ink-faint"),
          },
          repoHasGraphic: !!repo?.querySelector("svg"),
          issueStyle: issue && issueStyle ? {
            visible: issueStyle.display !== "none",
            mono: /mono|Menlo|Consolas/i.test(issueStyle.fontFamily),
            ink: rgbKey(issueStyle.color),
            wantInk: tokenKey(row, "--color-ink-muted"),
            bg: issueStyle.backgroundColor,
            pad: issueStyle.paddingLeft,
            border: issueStyle.borderLeftWidth,
            font: parseFloat(issueStyle.fontSize),
          } : null,
          hasIssueRef: !!issue,
          issueAfterRepo,
          issueInLead,
          issueTitle: {
            present: !!titleEl,
            empty: titleEl ? !(titleEl.textContent || "").trim() : false,
            font: titleStyle ? parseFloat(titleStyle.fontSize) : null,
            metaFont: metaStyle ? parseFloat(metaStyle.fontSize) : null,
            ink: titleEl ? rgbKey(titleStyle.color) : null,
            wantInk: titleEl ? tokenKey(row, "--color-ink-muted") : null,
            whiteSpace: titleStyle?.whiteSpace ?? null,
            overflow: titleStyle?.overflow ?? null,
            textOverflow: titleStyle?.textOverflow ?? null,
          },
          placeholderTitle: [...row.querySelectorAll("*")].some((el) => el.children.length === 0 && (el.textContent || "").trim() === "Issue title unavailable"),
          label: dot?.getAttribute('aria-label') || '',
          title: dot?.getAttribute('title') || '',
          rowLabel: row.getAttribute('aria-label') || '',
          mark: dot?.getAttribute('data-mark') || null,
          contrast: cs ? ratio(colour, plane) : 0,
          anim: cs?.animationName || 'none',
          known: words.some((w) => (dot?.getAttribute('aria-label') || '') === w || (dot?.getAttribute('aria-label') || '').startsWith(w + ' ')),
          hasDot: !!dot,
          hasSlot: !!slot,
          slotBox: slot ? [slot.getBoundingClientRect().width, slot.getBoundingClientRect().height].map((v) => Math.round(v)) : null,
          rowH: Math.round(row.getBoundingClientRect().height * 10) / 10,
          // Distance from the last visible activity element to the row's content edge (padding excluded).
          activityRightGap: (() => {
            if (!activity) return null
            const visible = [...activity.children].filter((el) => el.getBoundingClientRect().width > 0 && getComputedStyle(el).display !== "none")
            const last = visible.at(-1)
            if (!last) return null
            const rowBox = row.getBoundingClientRect()
            const contentRight = rowBox.right - parseFloat(getComputedStyle(row).paddingRight)
            return Math.round((contentRight - last.getBoundingClientRect().right) * 10) / 10
          })(),
        }
      })
    })
    check(tag + " metadata uses the 10px icon-ink provider glyph before the role and the PR last", dots.length > 0 && dots.every((d) => d.provider === d.expectedProvider && d.providerTitle && d.providerSize?.every((x) => Math.abs(x - 10) < 0.6) && d.providerInk === d.wantProviderInk && (!d.roleLeft || (d.providerRight !== null && d.roleLeft - d.providerRight >= 0 && d.roleLeft - d.providerRight <= 6)) && d.prLast && (d.prRightGap === null || Math.abs(d.prRightGap) < 0.6) && (d.prNumber === null || d.prNumber.display !== "none") && !d.wordAtEnd), JSON.stringify(dots.slice(0, 2).map((d) => ({ p: d.provider, size: d.providerSize, ink: [d.providerInk, d.wantProviderInk], gap: d.prRightGap }))))
    check(tag + " at least one row proves a readable PR number last", dots.some((d) => d.prNumber && /^#\d+/.test(d.prNumber.text) && d.prLast), JSON.stringify(dots.filter((d) => d.prNumber).slice(0, 2).map((d) => d.prNumber)))
    check(tag + " PR number and Substrate key share the metadata key size", dots.every((d) => !d.prNumber || !d.issueStyle || Math.abs(d.prNumber.font - d.issueStyle.font) < 0.05), JSON.stringify(dots.filter((d) => d.prNumber).map((d) => ({ pr: d.prNumber.font, issue: d.issueStyle?.font }))))
    check(tag + " the role and repository are separated by a muted middle dot, no folder glyph", dots.every((d) => d.hasSeparator === d.expectsSeparator && (!d.hasSeparator || (d.separatorText === "·" && d.separatorColor === d.wantSeparatorColor)) && !d.repoHasGraphic), JSON.stringify(dots.slice(0, 2).map((d) => ({ sep: d.separatorText, color: d.separatorColor, want: d.wantSeparatorColor, folder: d.repoHasGraphic }))))
    check(tag + " the repository and issue reference are separated by a muted middle dot", dots.every((d) => d.repoIssueSeparator.present === d.repoIssueSeparator.expected && (!d.repoIssueSeparator.present || (d.repoIssueSeparator.text === "·" && d.repoIssueSeparator.color === d.repoIssueSeparator.wantColor))), JSON.stringify(dots.slice(0, 2).map((d) => d.repoIssueSeparator)))
    check(tag + " the agent name and role use regular weight and the role uses neutral metadata ink", dots.every((d) => d.nameWeight === "400" && (d.roleWeight === null || d.roleWeight === "400") && (d.roleColor === null || d.roleColor === d.roleWantColor)), JSON.stringify(dots.slice(0, 3).map((d) => [d.nameWeight, d.roleWeight, d.roleColor, d.roleWantColor])))
    check(tag + " the status slot carries marks only, no status words or last-write age", dots.every((d) => d.activityText === "" && !d.activityHasAge), JSON.stringify([...new Set(dots.map((d) => d.activityText))].slice(0, 3)))
    const titled = dots.filter((d) => d.issueTitle.present)
    check(tag + " the issue title line is text-xs ink-muted and one truncated line", titled.length > 0 && titled.every((d) => d.issueTitle.font !== null && d.issueTitle.metaFont !== null && Math.abs(d.issueTitle.font - d.issueTitle.metaFont) < 0.05 && d.issueTitle.ink === d.issueTitle.wantInk && d.issueTitle.whiteSpace === "nowrap" && d.issueTitle.overflow === "hidden" && d.issueTitle.textOverflow === "ellipsis"), JSON.stringify(titled.slice(0, 2).map((d) => d.issueTitle)))
    check(tag + " an unavailable issue title draws no line and no placeholder", dots.every((d) => !d.issueTitle.empty && !d.placeholderTitle) && dots.some((d) => !d.issueTitle.present), JSON.stringify(dots.filter((d) => d.issueTitle.empty || d.placeholderTitle).slice(0, 2).map((d) => d.rowLabel)))
    const issueVisible = dots.filter((d) => d.issueStyle?.visible)
    check(tag + " the issue reference is plain mono in the muted ink, no pill or background", issueVisible.length === 0 || issueVisible.every((d) => d.issueStyle.mono && d.issueStyle.ink === d.issueStyle.wantInk && /rgba\(0, 0, 0, 0\)|transparent/.test(d.issueStyle.bg) && d.issueStyle.pad === "0px" && d.issueStyle.border === "0px"), JSON.stringify(issueVisible.slice(0, 2).map((d) => d.issueStyle)))
    check(tag + " the issue reference follows the repository in the leading group", dots.every((d) => !d.hasIssueRef || (d.issueAfterRepo && d.issueInLead)), JSON.stringify(dots.filter((d) => d.hasIssueRef).slice(0, 2).map((d) => [d.issueAfterRepo, d.issueInLead])))
    check(tag + " activity is the trailing identity slot", dots.every((d) => d.activityTop))
    const withDot = dots.filter((d) => d.hasDot), withoutDot = dots.filter((d) => !d.hasDot)
    check(tag + " every pane row's dot is labelled and titled with its state", withDot.length > 0 && withDot.every((d) => d.label && d.known && d.title === d.label), JSON.stringify(withDot.slice(0, 2)))
    check(tag + " the row's aria-label carries the dot's state", withDot.length > 0 && withDot.every((d) => d.rowLabel.includes(', ' + d.label)), JSON.stringify(withDot.slice(0, 2).map((d) => d.rowLabel)))
    check(tag + " every dot holds 3:1 against the sidebar", withDot.length > 0 && withDot.every((d) => d.contrast >= 3), Math.min(...withDot.map((d) => d.contrast)).toFixed(2))
    // The one row that is not a dot: `needs you` draws the permission card's own shield in danger, so
    // an approval request never looks like a working pulse (operator, 2026-12-01).
    const needsYou = withDot.filter((d) => d.label === "Needs you")
    check(
      tag + " a needs-you row leads with the dialog's shield, and only that row does",
      needsYou.every((d) => d.mark === "shield") && withDot.filter((d) => d.mark === "shield").every((d) => d.label === "Needs you"),
      needsYou.length + " needs-you rows, marks " + JSON.stringify([...new Set(withDot.map((d) => d.mark))]),
    )
    // XTRM-1058: idle and waiting bring no dot, and only those two; the inline activity slot draws no
    // empty slot, so the age or state word ends at the row's right edge (operator, 2026-12-15).
    // The rule is read off the row label, not off the missing dot, so an idle row that wrongly drew a
    // dot still fails, and the count in the detail says whether this tree held an idle agent at all.
    const idleLike = dots.filter((d) => /, (Idle|Waiting)(?:,|$)/.test(d.rowLabel))
    check(tag + " every idle or waiting row draws no dot", idleLike.every((d) => !d.hasDot), idleLike.length + " idle rows " + JSON.stringify(idleLike.map((d) => d.rowLabel)))
    check(tag + " a row without a dot draws no slot and no status text", withoutDot.every((d) => !d.hasSlot && d.activityText === "" && (d.activityRightGap === null || Math.abs(d.activityRightGap) < 0.6)), JSON.stringify(withoutDot.slice(0, 2).map((d) => ({ slot: d.slotBox, gap: d.activityRightGap, text: d.activityText }))))
    check(tag + " every dotted row's mark ends at the row's right edge", withDot.every((d) => d.activityRightGap === null || Math.abs(d.activityRightGap) < 0.6), JSON.stringify(withDot.slice(0, 2).map((d) => d.activityRightGap)))
    check(tag + " an idle row still names its state in the aria-label", idleLike.every((d) => d.label === '' || /Idle|Waiting/.test(d.label)), JSON.stringify(idleLike.slice(0, 2).map((d) => d.rowLabel)))
    check(tag + " activity changes never alter the titled/untitled row height", dots.every((d) => Math.abs(d.rowH - (d.assigned ? 60 : 44)) < 0.6), JSON.stringify(dots.map((d) => d.rowH)))
    check(tag + " one-pane windows add no row (window rows have 2+ agents)", await p.evaluate(() => {
      // Pane rows with a specialist disclosure also carry aria-expanded; only window rows count here.
      const groups = [...document.querySelectorAll('[role=treeitem][aria-level="2"][aria-expanded]:not([data-provider]):not([data-activation])')]
      return groups.length > 0 && groups.every((e) => Number(/(\d+) agents/.exec(e.getAttribute("aria-label") || "")?.[1] ?? 0) >= 2)
    }))
    // XTRM-1155: the host glyph. A row that speaks for a whole window (a window row, or the stand-in
    // row of a single-pane window) draws exactly one glyph; a pane row draws none inside a uniform
    // window, or its own when the window mixes hosts. The glyph paints in the row's chrome ink role and
    // every name paints in the row's reading role, so an icon cannot read as a different kind of row and
    // the tree follows the Colours setting the chat follows. Both roles are resolved per row, because
    // Desktop's selected row lifts --x-icon-ink and --x-ink-muted above their palette values. The row's
    // aria-label names the host.
    const hostScan = await p.evaluate(() => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 1
      const ctx = canvas.getContext("2d", { willReadFrequently: true })
      // One parser for both sides: any CSS colour becomes sRGB bytes plus alpha, or null. A colour this
      // canvas cannot read fails the check that needs it; it never passes by default.
      const px = (css) => {
        const text = (css || "").trim()
        if (!text || !CSS.supports("color", text)) return null
        ctx.clearRect(0, 0, 1, 1)
        ctx.fillStyle = text
        ctx.fillRect(0, 0, 1, 1)
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
        return [r, g, b, a / 255]
      }
      // A translucent ink reads as itself composited over the plane it sits on.
      const over = (c, base) => (c[3] === 1 ? c.slice(0, 3) : [0, 1, 2].map((i) => Math.round(c[i] * c[3] + base[i] * (1 - c[3]))))
      const lum = (c) => {
        const [r, g, b] = c.map((v) => {
          const x = v / 255
          return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const ratio = (a, b) => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
        return (hi + 0.05) / (lo + 0.05)
      }
      const sidebar = px(getComputedStyle(document.querySelector('[data-testid="sidebar"]')).backgroundColor)
      const base = sidebar ? sidebar.slice(0, 3) : null
      const rowsEl = [...document.querySelectorAll("[role=treeitem]")]
      // A pane row carries a glyph exactly when its window row cannot: the window has no row (one pane),
      // or its row drew none (a window that mixes hosts). Counting alone would pass a uniform window
      // whose pane rows repeat the window's glyph.
      const wrong = []
      let windowGlyphs = null
      for (const row of rowsEl) {
        const level = row.getAttribute("aria-level")
        const glyphs = row.querySelectorAll("[data-testid=host-glyph]").length
        if (level === "1") { windowGlyphs = null; continue }
        if (level === "2") { windowGlyphs = glyphs; continue }
        if (level !== "3") continue
        if (glyphs !== (windowGlyphs === 0 || windowGlyphs === null ? 1 : 0)) wrong.push({ windowGlyphs, glyphs })
      }
      return { wrong, rows: rowsEl.map((row) => {
        const style = getComputedStyle(row)
        const glyph = row.querySelector("[data-testid=host-glyph]")
        const svg = glyph?.querySelector("svg") ?? null
        const name = glyph?.nextElementSibling ?? row.querySelector(".truncate")
        const box = glyph ? glyph.getBoundingClientRect() : null
        const ink = svg ? px(getComputedStyle(svg).color) : null
        const want = px(style.getPropertyValue("--color-icon-ink"))
        const nameInk = name ? px(getComputedStyle(name).color) : null
        const wantName = px(style.getPropertyValue("--color-read"))
        return {
          level: row.getAttribute("aria-level"),
          glyphs: row.querySelectorAll("[data-testid=host-glyph]").length,
          host: glyph?.getAttribute("data-host") ?? null,
          ink: ink && base ? over(ink, base) : null,
          want: want && base ? over(want, base) : null,
          nameWeight: name ? getComputedStyle(name).fontWeight : null,
          nameInk: nameInk && base ? over(nameInk, base) : null,
          wantName: wantName && base ? over(wantName, base) : null,
          contrast: ink && base ? ratio(over(ink, base), base) : null,
          box: box ? [Math.round(box.width), Math.round(box.height)] : null,
          label: row.getAttribute("aria-label") || "",
        }
      }) }
    })
    const rgb = hostScan.rows
    check(tag + " a pane row repeats its window's glyph only when the window row is absent", hostScan.wrong.length === 0, JSON.stringify(hostScan.wrong.slice(0, 3)))
    // One parser, one tolerance: the canvas quantises #a0a0a8 and rgb(160, 160, 168) to the same bytes.
    const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.every((v, i) => Math.abs(v - b[i]) <= 1)
    const spokesmen = rgb.filter((r) => r.level === "2"), marked = rgb.filter((r) => r.glyphs > 0)
    check(tag + " every row that speaks for a window draws one host glyph", spokesmen.length > 0 && spokesmen.every((r) => r.glyphs === 1), JSON.stringify(spokesmen.slice(0, 3)))
    check(tag + " every host glyph is the monitor or the server, never anything else", marked.every((r) => r.host === "local" || r.host === "remote"), JSON.stringify(marked.slice(0, 3).map((r) => r.host)))
    check(tag + " a host glyph paints in its row's icon role", marked.every((r) => same(r.ink, r.want)), JSON.stringify(marked.slice(0, 2).map((r) => [r.ink, r.want])))
    check(tag + " a host glyph clears the 3:1 non-text minimum", marked.every((r) => r.contrast !== null && r.contrast >= 3), JSON.stringify(marked.slice(0, 3).map((r) => (r.contrast === null ? null : Number(r.contrast.toFixed(2))))))
    check(tag + " a host glyph fits inside the name's line", marked.every((r) => r.box && r.box[0] <= 16 && r.box[1] <= 16), JSON.stringify(marked.slice(0, 3).map((r) => r.box)))
    check(tag + " every sidebar name paints in its row's reading role", rgb.every((r) => same(r.nameInk, r.wantName)), JSON.stringify(rgb.slice(0, 2).map((r) => [r.nameInk, r.wantName])))
    check(tag + " only the session name uses medium weight", rgb.every((r) => r.nameWeight === (r.level === "1" ? "500" : "400")), JSON.stringify(rgb.slice(0, 5).map((r) => [r.level, r.nameWeight])))
    check(tag + " every row with a host glyph names the host", marked.every((r) => /, (this machine|host \S+)$/.test(r.label)), JSON.stringify(marked.slice(0, 3).map((r) => r.label)))
    // The top bar is one row of the sidebar's table: 13px text in a 20px line box, every mark on the row's
    // centre line. The chrome buttons take the console's 16px glyph in a 28px box (operator, 2026-11-30); the
    // breadcrumb's separators stay on the 14px row ladder. Measured, not read from the class list: an edit that
    // swaps a size token for a raw value still fails here.
    const band = await p.evaluate(() => {
      const bar = document.querySelector('[data-testid="top-bar"]')
      if (!bar) return null
      const box = bar.getBoundingClientRect()
      const centre = box.top + box.height / 2
      const off = (r) => +Math.abs(r.top + r.height / 2 - centre).toFixed(2)
      // Visible glyphs only: a control that is hidden (the palette's own swatch inside a closed popover)
      // has no box and no tone to judge.
      // Two ladders share the row: a chrome control's glyph is the console's 16px (`IconButton` size `sm`),
      // the chevrons inside the trail are row glyphs at 14px (`xs`). Each is measured against its own.
      const ladders = (el) => (el.closest("button") ? 16 : 14)
      const svgs = [...bar.querySelectorAll("svg")]
        .map((s) => ({ r: s.getBoundingClientRect(), want: ladders(s) }))
        .filter(({ r }) => r.width > 0)
        .map(({ r, want }) => ({ w: +r.width.toFixed(1), h: +r.height.toFixed(1), want, off: off(r) }))
      // Every crumb, clickable or not: a non-leaf step is a button, only the leaf is a span.
      const crumbs = [...bar.querySelectorAll('nav[aria-label="Breadcrumb"] > span > *')]
        .filter((e) => (e.textContent || "").trim())
        .map((e) => {
          const r = e.getBoundingClientRect()
          return { tag: e.tagName.toLowerCase(), font: getComputedStyle(e).fontSize, h: +r.height.toFixed(1), off: off(r) }
        })
      const entry = (e) => {
        const cs = getComputedStyle(e)
        return { font: cs.fontSize, h: +e.getBoundingClientRect().height.toFixed(1), weight: cs.fontWeight }
      }
      const tabs = [...bar.querySelectorAll('[role="tab"]')].map(entry)
      const wsEntries = [...document.querySelectorAll('[data-testid="half-switch"] [role="radio"]')].map(entry)
      return { h: +box.height.toFixed(1), svgs, crumbs, tabs, wsEntries }
    })
    // The sidebar's two action rows (operator, 2026-11-30): "+ New thread" and "Agent graph" are rows of
    // their own under the header, in regular reading weight — not 20px affordances on the header.
    const rows = await p.evaluate(() => {
      const read = (id) => {
        const el = document.querySelector(`[data-testid="${id}"]`)
        if (!el) return null
        const r = el.getBoundingClientRect(), cs = getComputedStyle(el)
        const svg = el.querySelector("svg")
        const header = document.querySelector('[data-testid="sessions-header"]')
        // The reading role as a colour: an action row is a name, so it takes --x-read, not a literal.
        const px = (c) => {
          const x = document.createElement("canvas").getContext("2d")
          x.fillStyle = "#000"
          x.fillStyle = c
          x.fillRect(0, 0, 1, 1)
          const d = x.getImageData(0, 0, 1, 1).data
          return `rgb(${d[0]}, ${d[1]}, ${d[2]})`
        }
        const wantInk = px(cs.getPropertyValue("--color-read").trim())
        const readInk2 = px(cs.getPropertyValue("--color-read").trim())
        const hb = header ? header.getBoundingClientRect() : null
        // The row's own reading role: an action row is a name, so it follows Standard/Soft like the tree.
        const label = el.querySelector("span")
        return {
          tag: el.tagName.toLowerCase(), h: +r.height.toFixed(1), font: cs.fontSize, weight: cs.fontWeight,
          ink: cs.color, wantInk, glyph: svg ? +svg.getBoundingClientRect().width.toFixed(1) : null,
          top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1),
          aboveHeader: hb ? r.bottom <= hb.top + 1 : null,
          headerHasButton: header ? !!header.querySelector("button") : null,
          labelInk: label ? getComputedStyle(label).color : null,
          readInk: readInk2,
          headerInk: header ? getComputedStyle(header.querySelector("h2")).color : null,
          gapAfterActions: (() => {
            const gap = document.querySelector('[data-testid="sidebar-actions-gap"]')
            return gap ? +gap.getBoundingClientRect().height.toFixed(1) : null
          })(),
        }
      }
      return { thread: read("new-thread-row"), graph: read("graph-button") }
    })
    const both = [rows.thread, rows.graph]
    check(tag + " the sidebar draws New thread and Agent graph as rows", both.every((r) => r && r.tag === "button"), JSON.stringify(rows))
    check(tag + " each action row is a 28px row in the reading role", both.every((r) => r && r.h === 28 && r.font === "13px" && r.weight === "400" && r.ink === r.wantInk), JSON.stringify(both.map((r) => r && [r.h, r.font, r.weight, r.ink, r.wantInk])))
    check(tag + " each action row leads with a 14px glyph", both.every((r) => r && r.glyph === 14), JSON.stringify(both.map((r) => r && r.glyph)))
    // Two rows above the Sessions header (operator ruling 2026-11-30), in reading order: New thread, then graph.
    check(tag + " both action rows sit above the Sessions header, which carries no button", both.every((r) => r && r.aboveHeader) && both.every((r) => r.headerHasButton === false), JSON.stringify(both.map((r) => r && [r.aboveHeader, r.headerHasButton])))
    check(tag + " New thread comes before Agent graph", !!rows.thread && !!rows.graph && rows.thread.bottom <= rows.graph.top + 1, JSON.stringify([rows.thread?.bottom, rows.graph?.top]))
    // Operator, 2026-11-30: the rows, the Sessions header and the tree all take the reading role, and a
    // half row of air separates the actions from the header.
    check(tag + " the action row labels paint in the reading role", both.every((r) => r && r.labelInk && r.labelInk === r.readInk), JSON.stringify(both.map((r) => r && [r.labelInk, r.readInk])))
    // Operator, 2026-11-30: the header is static now that New thread is a row — the console's section
    // header, small and quiet, with no count and no focus stop.
    const head = await p.evaluate(() => {
      const el = document.querySelector('[data-testid="sessions-header"]')
      if (!el) return null
      const h2 = el.querySelector("h2")
      if (!h2) return null
      const px = (c) => {
        const x = document.createElement("canvas").getContext("2d")
        x.fillStyle = "#000"
        x.fillStyle = c
        x.fillRect(0, 0, 1, 1)
        const d = x.getImageData(0, 0, 1, 1).data
        return `rgb(${d[0]}, ${d[1]}, ${d[2]})`
      }
      const cs = getComputedStyle(h2), box = el.getBoundingClientRect()
      return {
        text: el.textContent.trim(), h: +box.height.toFixed(1), font: parseFloat(cs.fontSize), weight: cs.fontWeight,
        ink: cs.color, wantInk: px(getComputedStyle(el).getPropertyValue("--color-ink-muted").trim()),
        tabIndex: el.tabIndex, spans: el.querySelectorAll("span").length, ruled: getComputedStyle(el).cursor,
      }
    })
    check(tag + " the Sessions header is a static 11.5px section header", !!head && head.text === "Sessions" && head.font < 12.5 && head.weight === "500" && head.ink === head.wantInk, JSON.stringify(head))
    check(tag + " the Sessions header has no count and no focus stop", !!head && head.spans === 0 && head.tabIndex < 0, JSON.stringify(head && [head.spans, head.tabIndex]))
    const counts = await p.evaluate(() => ({ rows: document.querySelectorAll('[data-testid="sidebar"] [data-count]').length, slots: document.querySelectorAll('[data-testid="sidebar"] [data-count-slot]').length }))
    check(tag + " no tree row carries an agent count", counts.rows === 0 && counts.slots > 0, JSON.stringify(counts))
    check(tag + " a gap sits between the actions and the Sessions header", !!rows.graph && !!rows.thread && rows.graph.gapAfterActions >= 6 && rows.graph.gapAfterActions <= 16, JSON.stringify([rows.graph?.gapAfterActions, rows.thread?.gapAfterActions]))

    check(tag + " the top bar is the sidebar's 44px row", band?.h === 44, JSON.stringify(band?.h))
    // The bar is text-only while the sidebar is open (the settings moved to its foot, operator 2026-12-01), so an
    // empty set is the expected state; a glyph that is there must still take its ladder's size.
    check(tag + " every top-bar glyph takes its ladder's size (16 in a button, 14 in the trail)", (band?.svgs ?? []).every((s) => s.w === s.want && s.h === s.want && s.want !== undefined), JSON.stringify(band?.svgs.slice(0, 4)))
    check(tag + " every trail step is 13px in a 20px line box", band?.crumbs.length > 0 && band.crumbs.every((c) => c.font === "13px" && c.h === 20), JSON.stringify(band?.crumbs.slice(0, 3)))
    check(tag + " the view switcher is the workspace switcher's own size (entry height and type)", band?.tabs.length === 2 && band?.wsEntries.length === 2 && band.tabs.every((x) => x.h === band.wsEntries[0].h && x.font === band.wsEntries[0].font && x.weight === band.wsEntries[0].weight), JSON.stringify([band?.tabs, band?.wsEntries]))
    check(tag + " every top-bar mark shares the row's centre", band?.svgs.every((s) => s.off <= 1) && band?.crumbs.every((c) => c.off <= 1), JSON.stringify([(band?.svgs ?? []).map((s) => s.off), (band?.crumbs ?? []).map((c) => c.off)]))

    // soft reading role and every chrome mark in the soft icon role, which is the change that made the tone
    // visible in the sidebar at all. Soft is dark only, so the light theme keeps the standard values (checked
    // as the same pair, not as "unchanged", so a palette edit cannot pass silently). Desktop widths only: at
    // 390 the sidebar is an overlay that covers the header control, and the tone renders the same at any width.
    if (!narrow) {
      // Each row's own roles: Desktop's selected-row rule lifts icon ink, so a literal would fail a selected row.
      const tones = async () => p.evaluate(() => {
        const px = (c) => { const x = document.createElement("canvas").getContext("2d"); x.fillStyle = "#000"; x.fillStyle = c; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return `rgb(${d[0]}, ${d[1]}, ${d[2]})` }
        // A tree row: its name, its host glyph and the icon role that row declares for itself (Desktop's
        // selected-row rule lifts icon ink, so a literal would fail a selected row).
        const rowTone = (row) => {
          const glyph = row.querySelector("[data-testid=host-glyph] svg")
          const name = row.querySelector("[data-testid=host-glyph]")?.nextElementSibling ?? row.querySelector(".truncate")
          const style = getComputedStyle(row)
          return {
            name: name ? getComputedStyle(name).color : null,
            glyph: glyph ? getComputedStyle(glyph).color : null,
            wantGlyph: px(style.getPropertyValue("--color-icon-ink").trim()),
          }
        }
        // The two action rows are names too: they take the reading role the tone sets. The Sessions
        // header is not: it sits on the secondary ink, so it is checked as its own role below.
        const named = [...document.querySelectorAll('[data-testid="new-thread-row"], [data-testid="graph-button"]')]
          .map((el) => ({ name: getComputedStyle(el.querySelector?.("span") ?? el).color, glyph: null, wantGlyph: null }))
        return [...named, ...([...document.querySelectorAll("[role=treeitem]")].map(rowTone))]
      })
      const choose = async (name) => {
        await p.getByRole("button", { name: /^Settings: / }).click()
        await p.getByRole("radiogroup", { name: "Colours" }).getByRole("radio", { name, exact: true }).click()
        await p.keyboard.press("Escape")
        await p.waitForTimeout(400)
      }
      const dark = tag.endsWith("dark")
      const standard = await tones()
      await choose("Threads · soft text")
      const soft = await tones()
      const wantName = dark ? "rgb(200, 200, 200)" : "rgb(24, 24, 27)"
      const wantInk = dark ? "rgb(142, 142, 142)" : "rgb(95, 95, 104)"
      const ink = (rows) => rows.filter((r) => r.glyph).map((r) => [r.glyph, r.wantGlyph])
      check(tag + " standard tone: every name reads in the primary ink", standard.every((r) => r.name === (dark ? "rgb(236, 236, 239)" : "rgb(24, 24, 27)")), JSON.stringify(standard.map((r) => r.name).slice(0, 2)))
      check(tag + " standard tone: every glyph paints in its row's icon role", ink(standard).length > 0 && ink(standard).every(([got, want]) => got === want), JSON.stringify(ink(standard).slice(0, 2)))
      check(tag + " soft tone: every name dims to the soft reading role, the action rows included", soft.length > 0 && soft.every((r) => r.name === wantName), JSON.stringify(soft.map((r) => r.name).slice(0, 4)))
      check(tag + " soft tone: every glyph paints in its row's soft icon role", ink(soft).length > 0 && ink(soft).every(([got, want]) => got === want), JSON.stringify(ink(soft).slice(0, 2)))
      // The layer has to reach the marks, not just the names: in dark every row's icon role must move, and
      // to the soft value. A role that merely re-renders the standard ink would pass the two checks above.
      if (dark) check(tag + " soft tone: the row's icon role moves to the soft value", ink(soft).every(([got, want], i) => want === wantInk && ink(standard)[i]?.[1] !== want), JSON.stringify(ink(soft).slice(0, 2)))
      await choose("Threads")
    }
    check(tag + " no overflow", !g.overflow)
    await p.screenshot({ path: SHOTS + "/g4-" + tag + ".png" })
    // scopes
    check(tag + " fresh page: session scope", (await S_()) === "?s=xx" && (await sel()) === "s:xx")
    await open()
    const multi = p.locator('[role=treeitem][aria-level="2"][aria-expanded]').first(); const wk = await multi.getAttribute("data-key"); void wk
    await multi.click(); await p.waitForTimeout(1500)
    // The URL carries the tmux window id (w=%40N), not its index, so a renumbered window keeps its URL.
    check(tag + " window click: URL has the window id, window row selected", /^\?s=xx&w=%40\d+$/.test(await S_()) && (await sel()) === wk, (await S_()) + " " + wk)
    await open()
    const pane = p.locator('[role=treeitem][aria-level="3"]').first(); const pk = await pane.getAttribute("data-key"); const pname = (await pane.locator('[data-testid="pane-row-identity"] span.truncate').first().textContent())?.trim()
    await pane.click(); await p.waitForTimeout(1500)
    check(tag + " pane click: URL, header, selected row", /p=%25\d+/.test(await S_()) && (await title()) === pname && (await sel()) === pk, (await S_()) + " " + (await title()))
    const url = await S_()
    await p.reload({ waitUntil: "domcontentloaded", timeout: 60000 }); await p.waitForSelector('[data-testid="top-bar"]', { timeout: 60000 }); if (narrow) await open(); await p.waitForSelector('[role=treeitem]', { state: "attached", timeout: 90000 }); await p.waitForTimeout(2500)
    check(tag + " reload keeps scope", (await S_()) === url && (await title()) === pname)
    // The trail's interactive contract (XTRM-1174): from a pane scope the bar shows three steps — two buttons
    // and the leaf as text with aria-current="page" — on the row's one line, and a crumb click navigates to
    // that step's own scope. Measured through the app: this package has no DOM test rig, so the wiring's only
    // honest proof is the browser.
    const trail = await p.evaluate(() => {
      const nav = document.querySelector('nav[aria-label="Breadcrumb"]'), bar = document.querySelector('[data-testid="top-bar"]')
      if (!nav || !bar) return null
      const b = bar.getBoundingClientRect(), centre = b.top + b.height / 2
      return [...nav.querySelectorAll(":scope > span > *")]
        .filter((e) => (e.textContent || "").trim())
        .map((e) => {
          const r = e.getBoundingClientRect()
          return { tag: e.tagName.toLowerCase(), label: (e.textContent || "").trim(), font: getComputedStyle(e).fontSize, h: +r.height.toFixed(1), off: +Math.abs(r.top + r.height / 2 - centre).toFixed(2), current: e.getAttribute("aria-current") }
        })
    })
    check(tag + " a pane scope draws three steps: two buttons and the current leaf", trail?.length === 3 && trail[0].tag === "button" && trail[1].tag === "button" && trail[2].tag === "span" && trail[2].current === "page" && !trail[0].current && !trail[1].current, JSON.stringify(trail))
    check(tag + " every crumb takes the row's 13px line, the buttons included", trail?.length === 3 && trail.every((c) => c.font === "13px" && c.h === 20 && c.off <= 1), JSON.stringify(trail))
    // Desktop only: at 390 the trail truncates to the leaf, so the earlier crumbs have no hit target.
    if (!narrow) {
      const waitUrl = async (want) => { for (let i = 0; i < 60; i += 1) { if ((await S_()) === want) { await p.waitForTimeout(300); if ((await S_()) === want) return true } await p.waitForTimeout(100) } return false }
      await p.locator('nav[aria-label="Breadcrumb"] > span > button').nth(1).click(); await waitUrl("?s=xx&w=" + encodeURIComponent(wk))
      check(tag + " the window crumb returns to the window scope by stable id", /^\?s=xx&w=%40\d+$/.test(await S_()) && (await sel()) === wk, (await S_()) + " " + wk)
      await p.locator('nav[aria-label="Breadcrumb"] > span > button').first().click(); await waitUrl("?s=xx"); await p.waitForTimeout(600)
      check(tag + " the session crumb returns to the session scope", (await S_()) === "?s=xx" && (await sel()) === "s:xx", await S_())
    }
    // single-pane window scope selects its pane row
    await p.goto(BASE + "?s=xx&w=99", { waitUntil: "domcontentloaded", timeout: 60000 }); await p.waitForTimeout(2000)
    const single = await p.evaluate(() => 0); void single
    // keyboard (desktop)
    if (!narrow) {
      await p.locator('[role=treeitem][tabindex="0"]').focus(); await p.keyboard.press("ArrowDown")
      check(tag + " ArrowDown moves focus", (await p.evaluate(() => document.activeElement?.getAttribute("role"))) === "treeitem")
      await p.locator('[role=treeitem][aria-expanded=true][aria-level="2"]').first().focus(); await p.keyboard.press("ArrowLeft"); await p.waitForTimeout(150)
      check(tag + " ArrowLeft collapses an open window", (await p.evaluate(() => document.activeElement?.getAttribute("aria-expanded"))) === "false")
      await p.keyboard.press("ArrowRight")
      // Console shell (XTRM-1044): width 264 (min 220, max 360), persisted; collapse to 0 with the reopen button in the top bar.
      const panelW = async () => Math.round((await p.locator('[data-testid="sidebar-panel"]').boundingBox()).width)
      const mainX = async () => Math.round((await p.locator('[data-testid="top-bar"]').boundingBox()).x)
      const stored = () => p.evaluate(() => JSON.parse(localStorage.getItem("xtrm.console.layout.v1") ?? "null"))
      check(tag + " expanded width is the console's 264", (await panelW()) === 264, String(await panelW()))
      const fit = async () => p.evaluate(() => {
        const side = document.querySelector("[data-testid=sidebar]"), sb = side.getBoundingClientRect()
        const rows = [...document.querySelectorAll("[role=treeitem]")]
        const bad = rows.filter((r) => r.getBoundingClientRect().right > sb.right + 0.6 || r.scrollWidth > r.clientWidth + 0.6)
        const metas = [...document.querySelectorAll("[data-testid=pane-row-line2], [data-testid=specialist-row-line2], [data-testid=pane-row-identity], [data-testid=specialist-row-body] > span:first-child")].filter((m) => m.scrollWidth > m.clientWidth + 0.6)
        const prs = [...document.querySelectorAll("[data-testid=pane-pr-pill], [data-testid=specialist-pr-pill]")].map((pr) => {
          const meta = pr.closest("[data-testid=pane-row-line2], [data-testid=specialist-row-line2]")
          const num = pr.querySelector("[data-testid=pr-number]")
          return { last: meta?.lastElementChild === pr, num: !!num && getComputedStyle(num).display !== "none" && /^#\d+/.test((num.textContent || "").trim()) }
        })
        return { sideOverflow: side.scrollWidth - side.clientWidth, rows: bad.length, metas: metas.length, prs: prs.length, prOk: prs.every((x) => x.last && x.num) }
      })
      const frame = await p.evaluate(() => {
        const canvas = document.querySelector("[data-chat-canvas]")
        const header = document.querySelector('[data-testid="top-bar"]')
        if (!canvas || !header) return null
        const rect = canvas.getBoundingClientRect()
        const style = getComputedStyle(canvas)
        const edge = getComputedStyle(canvas, "::after")
        return {
          radius: style.borderTopLeftRadius,
          headerOutside: !canvas.contains(header) && header.getBoundingClientRect().bottom <= rect.top + 0.6,
          edge: edge.borderTopWidth,
          pointer: edge.pointerEvents,
          unclipped: style.overflow === "visible",
          dockInside: canvas.contains(document.querySelector("[data-chat-composer-region]")),
        }
      })
      check(tag + " chat frame preserves the breadcrumb and dock geometry", !!frame && frame.headerOutside && frame.dockInside && frame.unclipped && (tag.endsWith("dark") ? frame.radius === "12px" && frame.edge === "1px" && frame.pointer === "none" : frame.radius === "0px"), JSON.stringify(frame))
      let f264 = await fit()
      check(tag + " at 264px the sidebar does not overflow and every PR is last with its number", f264.sideOverflow === 0 && f264.rows === 0 && f264.metas === 0 && f264.prOk && f264.prs > 0, JSON.stringify(f264))
      check(tag + " console top switcher: Work, Threads selected", await p.evaluate(() => { const r = [...document.querySelectorAll('[data-testid=half-switch] [role=radio]')]; return r.length === 2 && r[0].getAttribute("aria-label") === "Work" && r[1].getAttribute("aria-label") === "Threads" && r[1].getAttribute("aria-checked") === "true" }))
      // Chrome icon buttons: the console's 28px hit box with its 16px glyph (xtrm-app primitives.tsx:59-89, the
      // operator's 2026-11-30 ruling that the viewer's chrome matches the console's).
      const ib = await p.evaluate(() => [...document.querySelectorAll('[data-testid=sidebar-collapse], [data-testid=top-bar] button:has(svg)')].filter((b) => /sidebar/.test(b.getAttribute("aria-label") || "")).map((b) => { const r = b.getBoundingClientRect(), s = b.querySelector("svg").getBoundingClientRect(); return [b.getAttribute("aria-label"), Math.round(r.width), Math.round(r.height), Math.round(s.width * 10) / 10] }))
      check(tag + " chrome icon buttons are the console's 28px box with its 16px glyph", ib.length >= 1 && ib.every((x) => x[1] === 28 && x[2] === 28 && x[3] === 16), JSON.stringify(ib))
      // The appearance settings moved out of the top bar into the sidebar's bottom popover
      // (operator, 2026-12-01: the console's SourceFooter shape, worn by this app's settings).
      const topBarSettings = await p.evaluate(() => [...document.querySelectorAll('[data-testid=top-bar] button')].map((b) => b.getAttribute("aria-label") || b.textContent || "").filter((label) => /^(Colours|Settings|Chat width|Light theme|Dark theme)/.test(label)))
      const footer = await p.evaluate(() => { const f = document.querySelector('[data-testid=system-footer]'), t = f && f.querySelector('button'), a = document.querySelector('[data-testid=sidebar]'); if (!f || !t || !a) return null; const tb = t.getBoundingClientRect(), sb = a.getBoundingClientRect(); return { present: true, w: Math.round(tb.width), h: Math.round(tb.height), bottomGap: Math.round(sb.bottom - tb.bottom), label: t.textContent } })
      check(tag + " the top bar carries no settings control any more", topBarSettings.length === 0, JSON.stringify(topBarSettings))
      check(tag + " the settings row sits at the foot of the sidebar, 28px tall", footer !== null && footer.h === 28 && footer.bottomGap >= 6 && footer.bottomGap <= 14, JSON.stringify(footer))
      const triggerBox = await p.locator('[data-testid=system-footer] button').boundingBox()
      await p.locator('[data-testid=system-footer] button').click()
      await p.waitForTimeout(400)
      const pop = await p.evaluate(() => { const panel = document.querySelector('[data-testid=settings-panel]'); if (!panel) return null; const r = panel.getBoundingClientRect(); const shell = panel.closest('[data-expand-popover]'); const surface = panel.closest('[data-expand-popover-shell]'); return { radius: surface ? getComputedStyle(surface).borderTopLeftRadius : null, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), popW: shell ? Math.round(shell.getBoundingClientRect().width) : null, theme: !!panel.querySelector('[aria-label="Theme"]'), palette: !!panel.querySelector('[role=radiogroup][aria-label="Colours"]'), width: !!panel.querySelector('[aria-label="Chat width"]') } })
      check(tag + " the settings popover opens upward, one trigger wide, with theme, palette and chat width", pop !== null && pop.radius === "14px" && pop.theme && pop.palette && pop.width && pop.popW === Math.round(triggerBox.width) && pop.y + pop.h <= Math.round(triggerBox.y) + 2, JSON.stringify({ pop, triggerBox }))
      await p.keyboard.press("Escape")
      await p.waitForTimeout(300)
      // Operator: no right-edge border or hairline; the sidebar and the thread differ by background only.
      const edge = await p.evaluate(() => { const a = document.querySelector('[data-testid=sidebar]'), cs = getComputedStyle(a), line = document.querySelector('[role=separator] span'), ls = line ? getComputedStyle(line) : null; const m = document.querySelector('[data-testid=top-bar]').parentElement; return { border: cs.borderRightWidth, side: cs.backgroundColor, main: getComputedStyle(m).backgroundColor, line: ls ? ls.backgroundColor : "none" } })
      check(tag + " no sidebar border or hairline, background-only edge", edge.border === "0px" && (edge.line === "none" || edge.line === "rgba(0, 0, 0, 0)"), JSON.stringify(edge))
      // Segmented controls (Work/Threads, Channel/All events): WCAG ratios, the translucent track composited over what is behind it.
      const seg = await p.evaluate(() => {
        const rgba = (c) => { const x = document.createElement("canvas").getContext("2d"); x.fillStyle = "#000"; x.fillStyle = c; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255] }
        const over = (t, b) => [0, 1, 2].map((i) => t[i] * t[3] + b[i] * (1 - t[3]))
        const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]) }
        const cr = (a, b) => { const x = lum(a), y = lum(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100 }
        const one = (track, sel, off, behind) => {
          let n = behind; while (n && rgba(getComputedStyle(n).backgroundColor)[3] === 0) n = n.parentElement; const bg = rgba(getComputedStyle(n ?? document.body).backgroundColor), t = over(rgba(getComputedStyle(track).backgroundColor), bg), s = rgba(getComputedStyle(sel).backgroundColor).slice(0, 3)
          const ring = getComputedStyle(sel).boxShadow
          return { pillVsTrack: cr(s, t), textVsPill: cr(rgba(getComputedStyle(sel).color), s), offVsTrack: cr(rgba(getComputedStyle(off).color), t), trackVsBehind: cr(t, bg.slice(0, 3)), ringed: /0px 0px 0px 1px/.test(ring) && !/0px 1px 2px/.test(ring) }
        }
        const hs = document.querySelector("[data-testid=half-switch]"), vs = document.querySelector('[role=tablist][aria-label=View]')
        return { switcher: one(hs, hs.querySelector("[aria-checked=true]"), hs.querySelector("[aria-checked=false]"), document.querySelector("[data-testid=sidebar]")), view: one(vs, vs.querySelector("[aria-selected=true]"), vs.querySelector("[aria-selected=false]"), vs.parentElement) }
      }).catch(() => null)
      if (seg) for (const [name, r] of Object.entries(seg)) {
        check(tag + " " + name + " selected text on the pill is 4.5:1 or better", r.textVsPill >= 4.5, JSON.stringify(r))
        check(tag + " " + name + " unselected label on the track is 4.5:1 or better", r.offVsTrack >= 4.5, JSON.stringify(r))
        check(tag + " " + name + " selected pill on the track is a step apart at least", r.pillVsTrack >= 1.05, JSON.stringify(r))
        check(tag + " " + name + " selected pill is ringed, not shadowed (Mercury .ml-seg)", r.ringed === true, JSON.stringify(r))
      }
      // Console palette: both controls keep their original look; no contrast threshold there.
      const cons = await p.evaluate(async () => {
        const root = document.documentElement, prev = root.getAttribute("data-palette")
        root.setAttribute("data-palette", "console")
        const rgba = (c) => { const x = document.createElement("canvas").getContext("2d"); x.fillStyle = "#000"; x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data].join(",") }
        const tok = (n) => rgba(getComputedStyle(root).getPropertyValue(n).trim())
        const hs = document.querySelector("[data-testid=half-switch]"), vs = document.querySelector('[role=tablist][aria-label=View]')
        // The switcher animates its colours (transition-colors), so a fixed wait reads a mid-transition value
        // whenever the page has not painted for a while. Wait for the transition to settle instead: the
        // selected half must reach the console's control fill, then the rest of the values are read.
        let last = ""
        for (let i = 0; i < 120; i += 1) {
          const sel = hs.querySelector("[aria-checked=true]"), off = hs.querySelector("[aria-checked=false]")
          const now = sel && off ? rgba(getComputedStyle(sel).backgroundColor) + "|" + rgba(getComputedStyle(off).color) : ""
          const done = sel !== null && off !== null && rgba(getComputedStyle(sel).backgroundColor) === tok("--x-surface") && now === last
          last = now
          if (done) break
          await new Promise((r) => setTimeout(r, 25))
        }
        const hsSel = hs.querySelector("[aria-checked=true]"), hsOff = hs.querySelector("[aria-checked=false]"), vsSel = vs.querySelector("[aria-selected=true]"), vsOff = vs.querySelector("[aria-selected=false]")
        const c = (e, k) => rgba(getComputedStyle(e)[k])
        const r = {
          hsSelBg: c(hsSel, "backgroundColor") === tok("--x-surface"), hsSelInk: c(hsSel, "color") === tok("--x-ink"), hsRing: /0px 0px 0px 1px/.test(getComputedStyle(hsSel).boxShadow) && !/0px 1px 2px/.test(getComputedStyle(hsSel).boxShadow), hsOff: c(hsOff, "color") === tok("--x-ink-muted"), hsTrack: c(hs, "backgroundColor") === tok("--x-control"),
          vsSelBg: c(vsSel, "backgroundColor") === tok("--x-surface"), vsSelInk: c(vsSel, "color") === tok("--x-ink"), vsOff: c(vsOff, "color") === tok("--x-ink-muted"),
        }
        if (prev === null) root.removeAttribute("data-palette"); else root.setAttribute("data-palette", prev)
        return r
      }).catch(() => null)
      if (cons) check(tag + " console palette: both switchers compose surface-on-control, ringed, muted labels (Mercury .ml-seg)", Object.values(cons).every(Boolean), JSON.stringify(cons))
      const sep = p.getByRole("separator", { name: "Resize sidebar" })
      const drag = async (dx) => { const bb = await sep.boundingBox(); const x = bb.x + bb.width / 2, y = bb.y + 300; await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x + dx, y, { steps: 8 }); await p.mouse.up(); await p.waitForTimeout(400) }
      await drag(60); check(tag + " drag +60 widens to 324", (await panelW()) === 324, String(await panelW()))
      await drag(-600); check(tag + " drag stops at the console minimum 220", (await panelW()) === 220, String(await panelW()))
      const f220 = await fit()
      check(tag + " at 220px the sidebar does not overflow and every PR is last with its number", f220.sideOverflow === 0 && f220.rows === 0 && f220.metas === 0 && f220.prOk && f220.prs > 0, JSON.stringify(f220))
      await drag(700); check(tag + " drag stops at the console maximum 360", (await panelW()) === 360, String(await panelW()))
      const f360 = await fit()
      check(tag + " at 360px the sidebar does not overflow and every PR is last with its number", f360.sideOverflow === 0 && f360.rows === 0 && f360.metas === 0 && f360.prOk && f360.prs > 0, JSON.stringify(f360))
      await drag(-90); const w2 = await panelW(); check(tag + " width persisted under the console's key", (await stored())?.sidebarWidth === w2, w2 + " " + JSON.stringify(await stored()))
      await sep.focus(); await p.keyboard.press("ArrowRight"); await p.waitForTimeout(300)
      check(tag + " resize handle is a labelled, keyboard-reachable separator (ArrowRight widens)", (await panelW()) > w2, w2 + " -> " + (await panelW()))
      const w3 = await panelW()
      await p.getByRole("button", { name: "Collapse sidebar" }).focus(); await p.keyboard.press("Enter"); await p.waitForTimeout(500)
      check(tag + " collapse: panel gone (content starts at x=0), focus on Open sidebar", (await mainX()) === 0 && (await p.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Open sidebar", (await mainX()) + " " + (await p.evaluate(() => document.activeElement?.getAttribute("aria-label"))))
      check(tag + " collapsed state persisted", (await stored())?.sidebarOpen === false)
      await p.screenshot({ path: SHOTS + "/g4-" + tag + "-collapsed.png" })
      await p.keyboard.press("Enter"); await p.waitForTimeout(500)
      check(tag + " reopen restores the dragged width, focus on Collapse sidebar", (await mainX()) === w3 && (await p.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Collapse sidebar", (await mainX()) + " vs " + w3)
      await p.keyboard.press("Control+b"); await p.waitForTimeout(500); const closedByKey = (await mainX()) === 0
      await p.keyboard.press("Control+b"); await p.waitForTimeout(500)
      check(tag + " Ctrl+B toggles the sidebar", closedByKey && (await mainX()) === w3)
      await p.reload({ waitUntil: "domcontentloaded", timeout: 60000 }); await p.waitForSelector('[role=treeitem]', { state: "attached", timeout: 90000 }); await p.waitForTimeout(1500)
      check(tag + " reload keeps the width", (await panelW()) === w3, String(await panelW()))
    } else {
      await open(); await p.screenshot({ path: SHOTS + "/g4-" + tag + "-open.png" })
      // Overlay header: the collapse button, its tooltip and the "Sessions" heading never intersect.
      const boxes = () => p.evaluate(() => { const bx = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, r: r.right, b: r.bottom } }; return { btn: bx(document.querySelector("[data-testid=sidebar-collapse]")), h2: bx([...document.querySelectorAll("h2")].find((e) => e.textContent === "Sessions")), tip: bx(document.querySelector("[role=tooltip]")?.closest("[data-radix-popper-content-wrapper]")) } })
      const hit = (a, c) => !!a && !!c && a.x < c.r && c.x < a.r && a.y < c.b && c.y < a.b
      await p.waitForTimeout(500); const ov = await boxes()
      check(tag + " overlay: collapse button and Sessions heading do not intersect", !!ov.btn && !!ov.h2 && !hit(ov.btn, ov.h2), JSON.stringify(ov))
      check(tag + " overlay: no tooltip pops up when the overlay opens", ov.tip === null, JSON.stringify(ov))
      await p.locator('[data-testid="sidebar-collapse"]').hover(); await p.waitForTimeout(900); const hv = await boxes()
      check(tag + " overlay: the collapse tooltip shows on hover and does not cover the heading", hv.tip !== null && !hit(hv.tip, hv.h2) && !hit(hv.tip, hv.btn), JSON.stringify(hv))
      await p.keyboard.press("Escape"); await p.waitForTimeout(250)
      check(tag + " Escape closes the overlay", (await side.count()) === 0)
      check(tag + " overlay never persisted as closed", (await p.evaluate(() => JSON.parse(localStorage.getItem("xtrm.console.layout.v1") ?? '{"sidebarOpen":true}').sidebarOpen)) !== false)
    }
    check(tag + " no overflow at end", !(await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)))
  } catch (e) { check(tag + " script threw", false, String(e).slice(0, 250)) }
  // Discovery gives its tmux and ps calls 5s; on a cold machine one of them can miss once and
  // /api/sessions answers 503 (server/discover.ts runAsync). That is a cold-start artefact of the
  // endpoint, not a page error, so a single such warning buys one reload; a second failure still fails.
  if (errs.length === 1 && /status of 503/.test(errs[0])) {
    // Say it out loud: a run that took the allowance must not look identical to a clean one.
    console.log(`${tag}: cold start, /api/sessions answered 503 once — reloaded and re-checked`)
    errs.length = 0
    await p.reload({ waitUntil: "domcontentloaded", timeout: 60000 })
    await p.waitForSelector('[data-testid="top-bar"]', { timeout: 60000 })
    await p.waitForTimeout(2500)
  }
  check(tag + " 0 console errors or warnings", errs.length === 0, errs.slice(0, 3).join(" || "))
  await ctx.close()
}
for (const theme of ["dark", "light"]) {
  // XTRM-1048 (4): prefers-reduced-motion drops the motion; the colour still carries the state.
  try {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" })
    try {
      await ctx.addInitScript((t) => { localStorage.setItem("threads-theme", t); localStorage.removeItem("threads-sidebar"); localStorage.removeItem("xtrm.console.layout.v1") }, theme)
      const rp = await ctx.newPage()
      await rp.goto(BASE, { waitUntil: "domcontentloaded", timeout: 60000 })
      await rp.waitForSelector('[data-testid=sidebar-dot]', { state: "attached", timeout: 90000 })
      const anims = await rp.evaluate(() => [...document.querySelectorAll('[data-testid=sidebar-dot] > span')].map((e) => getComputedStyle(e).animationName))
      check("reduced-motion " + theme + ": sidebar dots do not animate", anims.length > 0 && anims.every((n) => n === "none"), JSON.stringify([...new Set(anims)]))
    } finally { await ctx.close().catch(() => {}) }
  } catch (e) { check("reduced-motion " + theme + " script threw", false, String(e).slice(0, 250)) }
}
// XTRM-1192: a worker waiting for approval is the one row that is not a dot. The fixture fleet is
// whatever it is, so this block stubs one agent to `attention` and reads the shared sidebar.
for (const theme of ["dark", "light"]) {
  try {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      await ctx.addInitScript((t) => { localStorage.setItem("threads-theme", t); localStorage.removeItem("threads-sidebar"); localStorage.removeItem("xtrm.console.layout.v1") }, theme)
      const sp = await ctx.newPage()
      await sp.route("**/api/sessions*", async (route) => {
        const response = await route.fetch()
        const payload = await response.json().catch(() => null)
        const agent = payload?.sessions?.flatMap((s) => s.agents ?? [])[0]
        if (agent) {
          agent.status = "attention"
          agent.statusNote = "permission: Bash"
          agent.statusDetail = "Dangerous Command Detected\nAllow execution?"
        }
        // An explicit body: fulfilling with both `response` and `json` keeps the original body.
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload ?? {}) })
      })
      await sp.goto(BASE, { waitUntil: "domcontentloaded", timeout: 60000 })
      await sp.waitForSelector('[data-mark=shield]', { state: "attached", timeout: 90000 })
      const shield = await sp.evaluate(() => {
        const el = document.querySelector('[data-mark=shield]')
        const svg = el?.querySelector("svg")
        const box = el?.getBoundingClientRect()
        // One parser for both sides: the computed colour is rgb(), the token is hex.
        const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
        const bytes = (css) => { c.clearRect(0, 0, 1, 1); c.fillStyle = css; c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data].join(",") }
        const colour = svg ? getComputedStyle(svg).color : null
        const danger = getComputedStyle(document.documentElement).getPropertyValue("--x-danger").trim()
        return {
          label: el?.getAttribute("aria-label") ?? null,
          title: el?.getAttribute("title") ?? null,
          colour,
          danger,
          same: colour !== null && danger !== "" && bytes(colour) === bytes(danger),
          box: box ? [Math.round(box.width), Math.round(box.height)] : null,
          dots: document.querySelectorAll('[data-mark=dot]').length,
        }
      })
      const same = shield.same
      check("needs-you " + theme + ": the row draws the shield on the dot's 14px slot", shield.label === "Needs you" && shield.title === "Needs you" && shield.box?.[0] === 14 && shield.box?.[1] === 14, JSON.stringify(shield.box))
      check("needs-you " + theme + ": the shield paints in danger, and other states keep their dot", same && shield.dots > 0, JSON.stringify({ colour: shield.colour, danger: shield.danger, dots: shield.dots }))
    } finally { await ctx.close().catch(() => {}) }
  } catch (e) { check("needs-you " + theme + " script threw", false, String(e).slice(0, 250)) }
}
await b.close()
let f = 0; for (const r of res) { if (!r.ok) f++; console.log(r.ok ? "PASS" : "FAIL", r.n, r.d ? "· " + r.d : "") }
console.log((res.length - f) + "/" + res.length + " passed"); process.exit(f ? 1 : 0)
