import * as React from "react"
import { createPortal } from "react-dom"

const THUMB_WIDTH = 6
const MIN_THUMB = 24
const IDLE_MS = 900

type Box = { top: number; height: number; right: number }

/**
 * The app's own scrollbar: a 6 px rounded thumb drawn over the scroller's right edge, visible while the
 * list scrolls or the pointer is over the thumb, hidden otherwise.
 *
 * Why not the native bar: the operator reads the app in Ladybird (confirmed — the socket on :5199 belongs
 * to `ladybird-net`), and Ladybird parses `scrollbar-width` and `scrollbar-color` and honours neither —
 * measured 9 px and the same colour for auto, thin and a custom colour — and it draws that bar OVER the
 * row, so a selected sidebar row ran under it. Only `scrollbar-width: none` hides it there. Chromium and
 * Firefox get this same thumb, so the three engines read alike.
 *
 * The thumb is portalled to the body and positioned with `position: fixed` against the scroller's rect,
 * so the scroller's own DOM and scroll anchoring are untouched. It never takes layout space: the scroller
 * keeps a right padding the thumb sits in.
 */
export function OverlayScrollbar({ target }: { target: React.RefObject<HTMLElement | null> }) {
  const [box, setBox] = React.useState<Box | null>(null)
  const [shown, setShown] = React.useState(false)
  const idle = React.useRef<number | null>(null)
  const dragging = React.useRef<{ startY: number; startTop: number } | null>(null)

  const measure = React.useCallback(() => {
    const el = target.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const range = el.scrollHeight - el.clientHeight
    if (range <= 1 || rect.height <= 0) {
      setBox(null)
      return
    }
    const height = Math.max(MIN_THUMB, (rect.height * el.clientHeight) / el.scrollHeight)
    const top = rect.top + (el.scrollTop / range) * (rect.height - height)
    setBox({ top, height, right: Math.max(0, window.innerWidth - rect.right) + 2 })
  }, [target])

  const wake = React.useCallback(() => {
    measure()
    setShown(true)
    if (idle.current !== null) window.clearTimeout(idle.current)
    idle.current = window.setTimeout(() => {
      if (!dragging.current) setShown(false)
    }, IDLE_MS)
  }, [measure])

  React.useEffect(() => {
    const el = target.current
    if (!el) return
    const onScroll = () => wake()
    const onResize = () => measure()
    const onEnter = () => wake()
    const onLeave = () => {
      if (idle.current !== null) window.clearTimeout(idle.current)
      if (!dragging.current) setShown(false)
    }
    measure()
    el.addEventListener("scroll", onScroll, { passive: true })
    el.addEventListener("pointerenter", onEnter)
    el.addEventListener("pointerleave", onLeave)
    window.addEventListener("resize", onResize)
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null
    observer?.observe(el)
    // The scroller's own box does not change when rows arrive; its content does. Watching the subtree
    // catches a list that fills after mount (measured: the sidebar thumb was missing until the first scroll).
    const mutations = typeof MutationObserver !== "undefined" ? new MutationObserver(measure) : null
    mutations?.observe(el, { childList: true, subtree: true })
    return () => {
      mutations?.disconnect()
      el.removeEventListener("scroll", onScroll)
      el.removeEventListener("pointerenter", onEnter)
      el.removeEventListener("pointerleave", onLeave)
      window.removeEventListener("resize", onResize)
      observer?.disconnect()
      if (idle.current !== null) window.clearTimeout(idle.current)
    }
  }, [target, measure, wake])

  if (!box) return null

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const el = target.current
    if (!el) return
    event.preventDefault()
    ;(event.currentTarget as HTMLDivElement).setPointerCapture(event.pointerId)
    dragging.current = { startY: event.clientY, startTop: el.scrollTop }
  }
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const el = target.current
    const drag = dragging.current
    if (!el || !drag) return
    const rect = el.getBoundingClientRect()
    const thumbHeight = box.height
    const travel = rect.height - thumbHeight
    if (travel <= 0) return
    const ratio = (el.scrollHeight - el.clientHeight) / travel
    el.scrollTop = drag.startTop + (event.clientY - drag.startY) * ratio
  }
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    dragging.current = null
    ;(event.currentTarget as HTMLDivElement).releasePointerCapture(event.pointerId)
    wake()
  }

  return createPortal(
    <div
      data-overlay-scrollbar=""
      aria-hidden="true"
      className="pointer-events-none fixed z-40"
      style={{ top: 0, right: box.right, bottom: 0, width: THUMB_WIDTH }}
    >
      <div
        data-overlay-scrollbar-thumb=""
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className={`absolute left-0 w-full cursor-default rounded-full bg-[var(--color-border-strong)] transition-opacity duration-150 ${
          shown ? "opacity-100" : "opacity-0"
        }`}
        style={{ top: box.top, height: box.height, pointerEvents: "auto" }}
      />
    </div>,
    document.body,
  )
}
