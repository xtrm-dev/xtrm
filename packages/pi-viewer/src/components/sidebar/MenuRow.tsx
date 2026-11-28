import { cloneElement, lazy, Suspense, useEffect, useRef, useSyncExternalStore, type MouseEvent, type ReactElement, type TouchEvent } from "react"

import type { MenuAction, MenuTarget } from "@/lib/menus"

// The row menus load lazily (lead ruling 2026-11-28, XTRM-1160; design note XTRM-1078 §5.2 and §8).
// RowMenu.tsx and Base UI form their own chunk, so the cold load keeps the app chunk at its old size.
// The import starts on idle after first paint, on the first pointer or focus inside the sidebar, or on
// the first menu gesture, whichever comes first. A gesture that arrives before the chunk is recorded and
// replayed at the same anchor once the chunk is in, so the first right-click, Shift+F10 or long press
// is never dropped. P2's draft pickers are meant to share this chunk.

type RowMenuModule = typeof import("./RowMenu")

let loaded: RowMenuModule | null = null
let loading: Promise<RowMenuModule> | null = null
const listeners = new Set<() => void>()

/** Starts the chunk import once; every later call returns the same promise. */
export function loadRowMenu(): Promise<RowMenuModule> {
  loading ??= import("./RowMenu").then((module) => {
    loaded = module
    for (const listener of listeners) listener()
    return module
  })
  return loading
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const useRowMenuReady = () => useSyncExternalStore(subscribe, () => loaded !== null)

/** Preloads the chunk on idle after first paint; a setTimeout stands in where requestIdleCallback is absent. */
export function useRowMenuIdlePreload() {
  useEffect(() => {
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(() => void loadRowMenu())
      return () => window.cancelIdleCallback(id)
    }
    const id = window.setTimeout(() => void loadRowMenu(), 1500)
    return () => window.clearTimeout(id)
  }, [])
}

/** The one gesture that arrived before the chunk: replayed at its anchor and point, then forgotten. */
let pending: { anchor: string; x: number; y: number; focused: boolean } | null = null

const LazyRowMenu = lazy(() => loadRowMenu().then((module) => ({ default: module.RowMenu })))

/** Opens the pending gesture's menu on the row that now carries Base UI's trigger. */
function replay(anchor: string) {
  if (pending?.anchor !== anchor) return
  const { x, y, focused } = pending
  pending = null
  const element = document.querySelector<HTMLElement>(`[data-menu-anchor="${CSS.escape(anchor)}"]`)
  // The loaded menu replaced the row element. A keyboard user's focus went with the old one: put it on the
  // new row first, so the menu returns focus there when it closes.
  if (focused && document.activeElement !== element) element?.focus({ preventScroll: true })
  element?.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }))
}

/** Mounts with the loaded menu (after its effects) and replays a gesture recorded before the chunk. */
function Replay({ anchor }: { anchor: string }) {
  useEffect(() => replay(anchor), [anchor])
  return null
}

/** Records a gesture; when the chunk landed meanwhile (a long press in flight), replays it at once. */
function record(anchor: string, x: number, y: number, focused: boolean) {
  pending = { anchor, x, y, focused }
  if (loaded) replay(anchor)
  else void loadRowMenu()
}

const LONG_PRESS_MS = 500
const MOVE_SLOP = 10

type RowProps = {
  "data-menu-anchor"?: string
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void
  onTouchStart?: (event: TouchEvent<HTMLElement>) => void
  onTouchMove?: (event: TouchEvent<HTMLElement>) => void
  onTouchEnd?: (event: TouchEvent<HTMLElement>) => void
  onTouchCancel?: (event: TouchEvent<HTMLElement>) => void
}

/**
 * A row with its context menu. Before the chunk is in, the row is rendered as is and records the first
 * gesture (contextmenu, which Shift+F10 and the ContextMenu key also dispatch, or a 500 ms long press);
 * after it, Base UI's menu owns the row. `anchor` names the row uniquely in the document.
 */
export function MenuRow({
  anchor,
  target,
  trigger,
  onAction,
}: {
  anchor: string
  target: MenuTarget
  trigger: ReactElement
  onAction: (action: MenuAction) => void
}) {
  const ready = useRowMenuReady()
  const press = useRef<{ x: number; y: number; timer: number } | null>(null)

  if (ready) {
    const row = cloneElement(trigger as ReactElement<RowProps>, { "data-menu-anchor": anchor })
    return (
      <Suspense fallback={row}>
        <LazyRowMenu target={target} trigger={row} onAction={onAction} />
        <Replay anchor={anchor} />
      </Suspense>
    )
  }

  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }
  const row = cloneElement(trigger as ReactElement<RowProps>, {
    "data-menu-anchor": anchor,
    onContextMenu: (event) => {
      event.preventDefault()
      record(anchor, event.clientX, event.clientY, document.activeElement === event.currentTarget)
    },
    onTouchStart: (event) => {
      cancel()
      if (event.touches.length !== 1) return
      const touch = event.touches[0]!
      const element = event.currentTarget
      const point = { x: touch.clientX, y: touch.clientY }
      const timer = window.setTimeout(() => {
        press.current = null
        // The row may be replaced by the loaded menu while the finger is still down; touchend then fires
        // on this detached element only. Cancelling it here stops the compatibility click that would
        // select the row and close the phone's sidebar overlay with the menu.
        element.addEventListener("touchend", (end) => end.cancelable && end.preventDefault(), { once: true })
        record(anchor, point.x, point.y, false)
      }, LONG_PRESS_MS)
      press.current = { ...point, timer }
    },
    onTouchMove: (event) => {
      const touch = event.touches[0]
      if (!press.current || !touch) return
      if (Math.abs(touch.clientX - press.current.x) > MOVE_SLOP || Math.abs(touch.clientY - press.current.y) > MOVE_SLOP) cancel()
    },
    onTouchEnd: cancel,
    onTouchCancel: cancel,
  })
  return row
}
