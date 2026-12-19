import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"

import { FoldToggle } from "@/components/FoldToggle"
import { cn } from "@/lib/utils"

/**
 * The one three-line fold (XTRM-1055): the clip, its fade and the "Show more" toggle. The operator's
 * bubble, the intercom card and a specialist's ask share it, so a folded body behaves the same
 * wherever it lands (docs/design/specialist-events.md §7.2 Q2).
 */

/** Collapsed to this many rendered lines, measured from the prose line height so it follows the theme. */
const COLLAPSED_LINES = 3
/** Fallback before the first measure: 14px text at line height 1.4. */
const FALLBACK_LINE = 19.6

export function LineFold({
  revision,
  slot = "line-fold",
  children,
}: {
  revision?: string
  /** The clip's `data-slot`, so a caller that keys on its own slot keeps the name it had. */
  slot?: string
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const [canExpand, setCanExpand] = useState(false)
  const [collapsedHeight, setCollapsedHeight] = useState(COLLAPSED_LINES * FALLBACK_LINE)
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyId = useId()

  useLayoutEffect(() => {
    const element = bodyRef.current
    if (!element) return
    const measure = () => {
      const prose = element.querySelector<HTMLElement>(".xtrm-prose") ?? element
      const line = Number.parseFloat(getComputedStyle(prose).lineHeight) || FALLBACK_LINE
      const height = COLLAPSED_LINES * line
      setCollapsedHeight(height)
      setCanExpand(element.scrollHeight > height + 2)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [revision])

  return (
    <div>
      <div
        id={bodyId}
        className={cn("relative overflow-hidden", !expanded && canExpand && "xtrm-fold-fade")}
        style={!expanded ? { maxHeight: collapsedHeight } : undefined}
        data-slot={slot}
      >
        <div ref={bodyRef}>{children}</div>
      </div>
      {canExpand ? (
        <FoldToggle className="mt-1" expanded={expanded} controls={bodyId} onToggle={() => setExpanded((value) => !value)} />
      ) : null}
    </div>
  )
}
