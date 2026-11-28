// Browser gate for the sidebar row menus and "+" affordances (XTRM-1160, design note XTRM-1078 §5.1-5.2).
//
//   PI_VIEWER_URL=http://127.0.0.1:<own port>/ node scripts/row-menu-gate.mjs [screenshot-dir]
//
// Read-only: it right-clicks, presses Shift+F10 and the ContextMenu key, long-presses on touch, and hovers.
// The P1 menus hold only copy items, fold controls and disabled create items, so nothing it clicks can
// change tmux. The gate never clicks an enabled item. Requires at least one session with a multi-pane window.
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

const browser = await chromium.launch()
for (const [w, h] of [[1440, 900], [390, 844]]) {
  for (const theme of ["dark", "light"]) {
    const narrow = w < 768
    const tag = `${w}-${theme}`
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: narrow, isMobile: narrow, deviceScaleFactor: 1 })
    await ctx.addInitScript((t) => {
      localStorage.setItem("pi-viewer-theme", t)
      localStorage.removeItem("pi-viewer-sidebar")
      localStorage.removeItem("xtrm.console.layout.v1")
    }, theme)
    const p = await ctx.newPage()
    const errors = []
    p.on("console", (m) => (m.type() === "error" || m.type() === "warning") && errors.push(m.text()))
    p.on("pageerror", (e) => errors.push(String(e)))
    await p.goto(URL)
    if (narrow) await p.getByTestId("sidebar-reopen").click()
    await p.waitForSelector('[role="treeitem"]')
    // Desktop shots are cropped to the sidebar and its menus, so no transcript text lands in a PR.
    const shot = async (name) => out && (await p.screenshot({ path: `${out}/xtrm-1160-${name}-${tag}.png`, ...(narrow ? {} : { clip: { x: 0, y: 0, width: 640, height: 480 } }) }))

    // The Sessions header "+": always visible, disabled with its reason, out of the tab order.
    const hp = p.locator('[data-testid="sessions-header"] [data-plus]')
    check(`${tag} Sessions header + visible`, await hp.isVisible())
    check(`${tag} Sessions header + disabled, tabindex -1, labelled`, (await hp.getAttribute("aria-disabled")) === "true" && (await hp.getAttribute("tabindex")) === "-1" && /coming with launch \(P2\)/.test((await hp.getAttribute("aria-label")) ?? ""))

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
      // Hover: the "+" replaces the count in its slot; the row and the slot's right edge do not move.
      for (const [name, row] of [["session", session], ["window", windowRow]]) {
        await p.mouse.move(w - 10, h - 10)
        const before = await row.evaluate((r) => ({ w: r.getBoundingClientRect().width, h: r.getBoundingClientRect().height, slot: r.querySelector("[data-count-slot]").getBoundingClientRect().right, count: getComputedStyle(r.querySelector("[data-count]")).visibility, plus: getComputedStyle(r.querySelector("[data-plus]")).visibility }))
        await row.hover()
        const after = await row.evaluate((r) => ({ w: r.getBoundingClientRect().width, h: r.getBoundingClientRect().height, slot: r.querySelector("[data-count-slot]").getBoundingClientRect().right, count: getComputedStyle(r.querySelector("[data-count]")).visibility, plus: getComputedStyle(r.querySelector("[data-plus]")).visibility }))
        check(`${tag} ${name} row: + hidden, count shown at rest`, before.plus === "hidden" && before.count === "visible", JSON.stringify(before))
        check(`${tag} ${name} row: + shown, count hidden on hover`, after.plus === "visible" && after.count === "hidden", JSON.stringify(after))
        check(`${tag} ${name} row: no layout shift on hover`, before.w === after.w && before.h === after.h && before.slot === after.slot, JSON.stringify([before, after]))
        if (name === "window") {
          await row.locator("[data-plus]").hover()
          await p.waitForTimeout(500)
          await shot("hover-plus")
        }
      }

      // Right-click: the session menu, with its create item disabled and the reason shown.
      await session.click({ button: "right" })
      const sm = p.locator('[data-row-menu="session"]')
      await sm.waitFor()
      check(`${tag} right-click opens the session menu`, await sm.isVisible())
      const create = sm.locator('[data-menu-item="new-window"]')
      check(`${tag} New window disabled with the P2 reason`, (await create.getAttribute("data-disabled")) !== null && /coming with launch \(P2\)/.test(await create.innerText()))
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
      check(`${tag} Copy submenu lists pane id and path`, /Pane id/.test(sub) && /Path/.test(sub), sub)
      await shot("menu-pane")
      await p.keyboard.press("Escape")
      await p.keyboard.press("Escape")
      await pm.waitFor({ state: "hidden" })
      await pane.focus()
      await p.keyboard.press("ContextMenu")
      check(`${tag} the ContextMenu key opens the agent row menu`, await pm.isVisible())
      await p.keyboard.press("Escape")

      // The Sessions header menu by Shift+F10.
      await p.getByTestId("sessions-header").focus()
      await p.keyboard.press("Shift+F10")
      const hm = p.locator('[data-row-menu="sessions"]')
      await hm.waitFor()
      const ht = await hm.innerText()
      check(`${tag} Sessions header menu: New session, Collapse all, Expand all`, /New session/.test(ht) && /Collapse all/.test(ht) && /Expand all/.test(ht), ht)
      await shot("menu-sessions")
      await p.keyboard.press("Escape")
    } else {
      // Phone: a 500 ms long press opens the agent row menu as a bottom sheet.
      const box = await pane.boundingBox()
      const cdp = await ctx.newCDPSession(p)
      const pt = [{ x: box.x + 40, y: box.y + box.height / 2 }]
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pt })
      await p.waitForTimeout(750)
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      const pm = p.locator('[data-row-menu="pane"]')
      await pm.waitFor({ timeout: 3000 }).catch(() => undefined)
      const visible = await pm.isVisible()
      check(`${tag} long press opens the agent row menu`, visible)
      if (visible) {
        const r = await pm.boundingBox()
        check(`${tag} the menu is a bottom sheet`, Math.abs(r.y + r.height - h) <= 2 && r.width >= w - 2, JSON.stringify(r))
        const item = await pm.locator('[role="menuitem"]').first().boundingBox()
        check(`${tag} sheet rows are 44px`, Math.round(item.height) === 44, JSON.stringify(item))
        await shot("sheet-pane")
      }
    }

    check(`${tag} no console errors or warnings`, errors.length === 0, JSON.stringify(errors))
    await ctx.close()
  }
}
await browser.close()
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)
