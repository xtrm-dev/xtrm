// Browser gate for the sidebar row menus and "+" affordances (XTRM-1160, design note XTRM-1078 §5.1-5.2).
//
//   PI_VIEWER_URL=http://127.0.0.1:<own port>/ node scripts/row-menu-gate.mjs [screenshot-dir]
//
// Read-only: it right-clicks, presses Shift+F10 and the ContextMenu key, long-presses on touch, and hovers.
// The menus hold copy items, fold controls and create items (which only open the draft; since XTRM-1165 all
// are enabled), so nothing it clicks can change tmux. The gate never clicks an enabled item. Requires at least one session with a multi-pane window.
//
// The menu code is a lazy chunk (RowMenu-*.js). Each context holds that chunk back until its first gesture
// is made, then releases it: the first right-click (1440), long press (390) and Shift+F10 (an extra pass)
// must still open their menu once the chunk arrives.
import { createRequire } from "node:module"
import { mkdirSync } from "node:fs"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const URL = process.env.PI_VIEWER_URL
if (!URL) throw new Error("PI_VIEWER_URL is required (use your own port, never the shared one)")
const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })

let failures = 0
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`)
}

// The chunk, with or without the ?retry=N a retried import adds (MenuRow.tsx).
const CHUNK = /\/assets\/RowMenu-[^/?]+\.js(\?.*)?$/

/** Holds the menu chunk until `release()`; `requested()` says whether the page asked for it yet. */
async function holdChunk(ctx) {
  let release
  const gate = new Promise((resolve) => (release = resolve))
  let asked = false
  await ctx.route(CHUNK, async (route) => {
    asked = true
    await gate
    await route.continue()
  })
  return { release: () => release(), requested: () => asked }
}

const browser = await chromium.launch()
for (const [w, h] of [[1440, 900], [390, 844]]) {
  for (const theme of ["dark", "light"]) {
    const narrow = w < 768
    const tag = `${w}-${theme}`
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: narrow, isMobile: narrow, deviceScaleFactor: 1 })
    await ctx.addInitScript((t) => {
      localStorage.setItem("threads-theme", t)
      localStorage.removeItem("threads-sidebar")
      localStorage.removeItem("xtrm.console.layout.v1")
    }, theme)
    const hold = await holdChunk(ctx)
    const p = await ctx.newPage()
    const errors = []
    p.on("console", (m) => (m.type() === "error" || m.type() === "warning") && errors.push(m.text()))
    p.on("pageerror", (e) => errors.push(String(e)))
    await p.goto(URL)
    if (narrow) await p.getByTestId("sidebar-reopen").click()
    await p.waitForSelector('[role="treeitem"]')
    // Desktop shots are cropped to the sidebar and its menus, so no transcript text lands in a PR.
    const shot = async (name) => out && (await p.screenshot({ path: `${out}/xtrm-1160-${name}-${tag}.png`, ...(narrow ? {} : { clip: { x: 0, y: 0, width: 640, height: 480 } }) }))

    // The "+ New thread" row (operator, 2026-11-30): its own row under the header, in the tab order, labelled
    // by its text. It replaced the header's 20px "+" affordance, so the header carries no button at all.
    const hp = p.locator('[data-testid="new-thread-row"]')
    check(`${tag} New-thread row visible`, await hp.isVisible())
    check(`${tag} New-thread row is a real button, labelled by its text`, (await hp.getAttribute("aria-disabled")) === null && (await hp.getAttribute("tabindex")) === null && (await hp.textContent())?.trim() === "New thread")
    check(`${tag} the Sessions header carries no button`, await p.evaluate(() => !document.querySelector('[data-testid="sessions-header"] button')))

    // No "+" on agent rows; one per session and window row.
    const kinds = await p.evaluate(() =>
      [...document.querySelectorAll('[role="treeitem"]')].map((r) => ({ key: r.getAttribute("data-key"), plus: !!r.querySelector("[data-plus]") })),
    )
    check(`${tag} no + on agent rows`, kinds.filter((k) => k.key?.startsWith("p:")).every((k) => !k.plus), JSON.stringify(kinds))
    check(`${tag} a + on every session and window row`, kinds.filter((k) => /^[sw]:/.test(k.key ?? "")).every((k) => k.plus), JSON.stringify(kinds))

    const session = p.locator('[role="treeitem"][data-key^="s:"]').first()
    const windowRow = p.locator('[role="treeitem"][data-key^="w:"]').first()
    const pane = p.locator('[role="treeitem"][data-key^="p:"]').first()
    check(`${tag} the gate data has a multi-pane window row`, (await windowRow.count()) > 0)

    if (!narrow) {
      // Hover: the "+" appears in the slot the count used to fill (operator removed the count, 2026-11-30);
      // the row and the slot's right edge do not move, and nothing takes the old count's place.
      for (const [name, row] of [["session", session], ["window", windowRow]]) {
        await p.mouse.move(w - 10, h - 10)
        const before = await row.evaluate((r) => ({ w: r.getBoundingClientRect().width, h: r.getBoundingClientRect().height, slot: r.querySelector("[data-count-slot]").getBoundingClientRect().right, count: r.querySelector("[data-count]") ? getComputedStyle(r.querySelector("[data-count]")).visibility : null, plus: getComputedStyle(r.querySelector("[data-plus]")).visibility }))
        await row.hover()
        const after = await row.evaluate((r) => ({ w: r.getBoundingClientRect().width, h: r.getBoundingClientRect().height, slot: r.querySelector("[data-count-slot]").getBoundingClientRect().right, count: r.querySelector("[data-count]") ? getComputedStyle(r.querySelector("[data-count]")).visibility : null, plus: getComputedStyle(r.querySelector("[data-plus]")).visibility }))
        check(`${tag} ${name} row: + hidden at rest, no count beside it`, before.plus === "hidden" && before.count === null, JSON.stringify(before))
        check(`${tag} ${name} row: + shown on hover`, after.plus === "visible" && after.count === null, JSON.stringify(after))
        check(`${tag} ${name} row: no layout shift on hover`, before.w === after.w && before.h === after.h && before.slot === after.slot, JSON.stringify([before, after]))
        if (name === "window") {
          await row.locator("[data-plus]").hover()
          await p.waitForTimeout(500)
          await shot("hover-plus")
        }
      }

      // Right-click before the chunk is in: the gesture is kept and the menu opens once the chunk lands.
      check(`${tag} the sidebar pointer has requested the menu chunk`, hold.requested())
      await session.click({ button: "right" })
      await p.waitForTimeout(400)
      const sm = p.locator('[data-row-menu="session"]')
      check(`${tag} no menu while the chunk is held`, (await sm.count()) === 0)
      hold.release()
      await sm.waitFor({ timeout: 5000 }).catch(() => undefined)
      check(`${tag} the first right-click opens the session menu once the chunk arrives`, await sm.isVisible())
      const anchor = await sm.boundingBox()
      const sbox = await session.boundingBox()
      check(`${tag} the replayed menu opens at the right-click point`, !!anchor && Math.abs(anchor.x - (sbox.x + sbox.width / 2)) <= 24 && anchor.y >= sbox.y && anchor.y <= sbox.y + sbox.height + 24, JSON.stringify([anchor, sbox]))
      const create = sm.locator('[data-menu-item="new-window"]')
      check(`${tag} New window is enabled (CORE-2826 merged)`, (await create.getAttribute("data-disabled")) === null && !/CORE-2826/.test(await create.innerText()))
      await shot("menu-session")
      await p.keyboard.press("Escape")
      await sm.waitFor({ state: "hidden" })

      // Keyboard: Shift+F10 on a focused agent row, then the ContextMenu key; the Copy submenu opens.
      await pane.focus()
      await p.keyboard.press("Shift+F10")
      const pm = p.locator('[data-row-menu="pane"]')
      await pm.waitFor()
      check(`${tag} Shift+F10 opens the agent row menu`, await pm.isVisible())
      await pm.locator('[data-menu-item="copy"]').hover()
      await p.locator("[data-row-submenu]").waitFor()
      const sub = await p.locator("[data-row-submenu]").innerText()
      check(`${tag} Copy submenu lists pane id and path`, /Pane id/.test(sub) && /path/i.test(sub), sub)
      await shot("menu-pane")
      await p.keyboard.press("Escape")
      await p.keyboard.press("Escape")
      await pm.waitFor({ state: "hidden" })
      await pane.focus()
      await p.keyboard.press("ContextMenu")
      check(`${tag} the ContextMenu key opens the agent row menu`, await pm.isVisible())
      await p.keyboard.press("Escape")

      // The Sessions header menu by right-click: the header is static since New thread became a row
      // (operator, 2026-11-30), so it is no longer a focus stop and Shift+F10 has no target there.
      await p.getByTestId("sessions-header").click({ button: "right" })
      const hm = p.locator('[data-row-menu="sessions"]')
      await hm.waitFor()
      const ht = await hm.innerText()
      check(`${tag} Sessions header menu: New session, Collapse all, Expand all`, /New session/.test(ht) && /Collapse all/.test(ht) && /Expand all/.test(ht), ht)
      await shot("menu-sessions")
      await p.keyboard.press("Escape")
    } else {
      // Phone: a 500 ms long press opens the agent row menu as a bottom sheet. The chunk is held through the
      // press and released while the finger is still down, so the row is replaced under the finger and the
      // lift lands on the detached row: the menu must open and the sidebar overlay must stay.
      const box = await pane.boundingBox()
      const cdp = await ctx.newCDPSession(p)
      const pt = [{ x: box.x + 40, y: box.y + box.height / 2 }]
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pt })
      await p.waitForTimeout(750)
      const pm = p.locator('[data-row-menu="pane"]')
      check(`${tag} no menu while the chunk is held`, (await pm.count()) === 0)
      hold.release()
      await pm.waitFor({ timeout: 5000 }).catch(() => undefined)
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await p.waitForTimeout(400)
      const visible = await pm.isVisible()
      check(`${tag} the first long press opens the agent row menu once the chunk arrives`, visible)
      check(`${tag} the sidebar overlay stays open after the lift`, await p.locator('[role="treeitem"]').first().isVisible())
      if (visible) {
        const r = await pm.boundingBox()
        check(`${tag} the menu is a bottom sheet`, Math.abs(r.y + r.height - h) <= 2 && r.width >= w - 2, JSON.stringify(r))
        const item = await pm.locator('[role="menuitem"]').first().boundingBox()
        check(`${tag} sheet rows are 44px`, Math.round(item.height) === 44, JSON.stringify(item))
        await shot("sheet-pane")
        // XTRM-1162 item 1: once the chunk is in, a long press goes through Base UI's own path.
        await p.keyboard.press("Escape")
        await pm.waitFor({ state: "hidden" }).catch(() => undefined)
        const again = await pane.boundingBox()
        const at = [{ x: again.x + 40, y: again.y + again.height / 2 }]
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at })
        await p.waitForTimeout(750)
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
        await pm.waitFor({ timeout: 3000 }).catch(() => undefined)
        check(`${tag} a long press after the chunk loaded opens the menu (Base UI path)`, await pm.isVisible())
        check(`${tag} and the sidebar overlay stays open`, await p.locator('[role="treeitem"]').first().isVisible())
      }
    }

    check(`${tag} no console errors or warnings`, errors.length === 0, JSON.stringify(errors))
    await ctx.close()
  }
}
// Shift+F10 as the very first gesture, with the chunk held until after the key press.
{
  const tag = "1440-dark keyboard-first"
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(() => localStorage.setItem("threads-theme", "dark"))
  const hold = await holdChunk(ctx)
  const p = await ctx.newPage()
  const errors = []
  p.on("pageerror", (e) => errors.push(String(e)))
  await p.goto(URL)
  await p.waitForSelector('[role="treeitem"]')
  const pane = p.locator('[role="treeitem"][data-key^="p:"]').first()
  const key = await pane.getAttribute("data-key")
  await pane.focus()
  await p.keyboard.press("Shift+F10")
  await p.waitForTimeout(400)
  const pm = p.locator('[data-row-menu="pane"]')
  check(`${tag}: no menu while the chunk is held`, (await pm.count()) === 0)
  hold.release()
  await pm.waitFor({ timeout: 5000 }).catch(() => undefined)
  check(`${tag}: the first Shift+F10 opens the agent row menu once the chunk arrives`, await pm.isVisible())
  const r = await pm.boundingBox()
  const b = await pane.boundingBox()
  check(`${tag}: the menu opens at the row's bottom-left`, !!r && Math.abs(r.x - (b.x + 12)) <= 16 && Math.abs(r.y - (b.y + b.height)) <= 16, JSON.stringify([r, b]))
  await p.keyboard.press("Escape")
  await p.waitForTimeout(200)
  const focused = await p.evaluate(() => document.activeElement?.getAttribute("data-key") ?? document.activeElement?.tagName)
  check(`${tag}: focus returns to the agent row after Escape`, focused === key, String(focused))
  check(`${tag}: no page errors`, errors.length === 0, JSON.stringify(errors))
  await ctx.close()
}

// XTRM-1162 item 3: a failed chunk load is said, and the next gesture loads it again.
{
  const tag = "1440-dark chunk-failure"
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  let fail = true
  await ctx.route(CHUNK, (route) => (fail ? route.abort("failed") : route.continue()))
  const p = await ctx.newPage()
  await p.goto(URL)
  await p.waitForSelector('[role="treeitem"]')
  const session = p.locator('[role="treeitem"][data-key^="s:"]').first()
  await session.click({ button: "right" })
  const notice = p.getByTestId("notice")
  await notice.waitFor({ timeout: 5000 }).catch(() => undefined)
  check(`${tag}: the failure is said to the user`, (await notice.count()) > 0 && /could not load/.test(await notice.innerText()))
  fail = false
  await session.click({ button: "right" })
  const sm = p.locator('[data-row-menu="session"]')
  await sm.waitFor({ timeout: 5000 }).catch(() => undefined)
  check(`${tag}: the next right-click loads the chunk and opens the menu`, await sm.isVisible())
  await ctx.close()
}

// XTRM-1162 item 4: a row focused by the keyboard, with no menu gesture, keeps focus across the chunk swap.
{
  const tag = "1440-dark focus-swap"
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const hold = await holdChunk(ctx)
  const p = await ctx.newPage()
  await p.goto(URL)
  await p.waitForSelector('[role="treeitem"]')
  const pane = p.locator('[role="treeitem"][data-key^="p:"]').first()
  const key = await pane.getAttribute("data-key")
  await pane.focus()
  await p.keyboard.press("ArrowDown")
  await p.keyboard.press("ArrowUp")
  const before = await p.evaluate(() => document.activeElement?.getAttribute("data-key"))
  hold.release()
  await p.waitForFunction(() => document.querySelector('[data-menu-anchor]')?.matches('[data-popup-open], *'), null, { timeout: 5000 })
  await p.waitForTimeout(800)
  const after = await p.evaluate(() => document.activeElement?.getAttribute("data-key"))
  check(`${tag}: the focused row keeps focus when the chunk lands`, before === key && after === key, JSON.stringify({ key, before, after }))
  await ctx.close()
}

await browser.close()
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)
