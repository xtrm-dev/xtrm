import { useLayoutEffect, useRef, type ReactNode } from "react"

/**
 * The timeline keeps its own scroll controller. This shell measures only the footer;
 * changing the reserved inset changes the scroller's content size, so its existing
 * ResizeObserver follows the end or restores the reader's anchor.
 * Keep the same DOM in flow and overlay modes: drafts, focus and menus survive.
 */
export function ChatComposerLayout({
  overlayEnabled,
  children,
  footer,
}: {
  overlayEnabled: boolean
  children: ReactNode
  footer: ReactNode
}) {
  const canvasRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const region = footerRef.current
    if (!canvas || !region || typeof ResizeObserver === "undefined") return
    const frame = canvas.closest<HTMLElement>("[data-thread-inspector-frame]")
    function publishHeight() {
      if (frame && region) frame.style.setProperty("--thread-composer-height", `${Math.ceil(region.getBoundingClientRect().height)}px`)
    }
    publishHeight()
    const heightObserver = new ResizeObserver(publishHeight)
    heightObserver.observe(region)
    return () => {
      heightObserver.disconnect()
      frame?.style.removeProperty("--thread-composer-height")
    }
  }, [])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const region = footerRef.current
    if (!canvas || !region || !overlayEnabled || typeof ResizeObserver === "undefined") return
    const desktop = window.matchMedia("(min-width: 768px) and (min-height: 540px)")
    let lastInset = -1
    let lastActive: boolean | undefined

    function measure() {
      if (!canvas || !region) return
      const height = Math.ceil(region.getBoundingClientRect().height)
      const available = canvas.getBoundingClientRect().height
      // An expanded permission prompt or a large editor must not cover most of a short thread.
      const active = desktop.matches && height > 0 && height <= available * 0.55
      const inset = active ? height : 0
      if (inset !== lastInset) {
        canvas.style.setProperty("--chat-composer-inset", `${inset}px`)
        lastInset = inset
      }
      if (active !== lastActive) {
        canvas.dataset.chatOverlayActive = String(active)
        lastActive = active
      }
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(region)
    observer.observe(canvas)
    desktop.addEventListener("change", measure)
    return () => {
      observer.disconnect()
      desktop.removeEventListener("change", measure)
      canvas.style.removeProperty("--chat-composer-inset")
      delete canvas.dataset.chatOverlayActive
    }
  }, [overlayEnabled])

  return (
    <div ref={canvasRef} data-chat-canvas="" className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {children}
      <div ref={footerRef} data-chat-composer-region="" className="chat-composer-region shrink-0">
        {footer}
      </div>
    </div>
  )
}
