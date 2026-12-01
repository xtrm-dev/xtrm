import { useId, useLayoutEffect, useRef, useState } from "react"
import { ArrowRightIcon, CircleCheckIcon, CircleXIcon } from "lucide-react"

import { FoldToggle } from "@/components/FoldToggle"
import { Markdown } from "@/components/Markdown"
import { clock, monogram } from "@/lib/format"
import type { ViewerEvent } from "@/shared/types"
import { cn } from "@/lib/utils"

/** Collapsed to this many rendered lines, measured from the prose line height so it follows the theme. */
const COLLAPSED_LINES = 3
/** Fallback before the first measure: 14px text at line height 1.4. */
const FALLBACK_LINE = 19.6

function IntercomBody({ text }: { text: string }) {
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
  }, [text])

  return (
    <div>
      <div
        id={bodyId}
        className={cn("relative overflow-hidden", !expanded && canExpand && "xtrm-fold-fade")}
        style={!expanded ? { maxHeight: collapsedHeight } : undefined}
        data-slot="intercom-body"
      >
        <div ref={bodyRef}>
          <Markdown text={text} />
        </div>
      </div>
      {canExpand ? (
        <FoldToggle className="mt-1" expanded={expanded} controls={bodyId} onToggle={() => setExpanded((value) => !value)} />
      ) : null}
    </div>
  )
}

/**
 * A peer message is a dispatch, not a chat bubble. The from → to line and a
 * small delivery mark make it scannable next to an agent's answer.
 */
export function IntercomCard({
  event,
  className,
}: {
  event: ViewerEvent
  className?: string
}) {
  const meta = event.intercom
  if (!meta) return null
  const sent = meta.direction === "sent"
  const body = meta.body?.trim() || event.text?.trim() || "(empty message)"
  const delivery = meta.delivery?.trim() || undefined
  const error = meta.error?.trim() || undefined
  const failed = meta.failed === true || delivery === "failed"
  const delivered =
    delivery === "delivered" ||
    delivery === "received" ||
    Boolean(delivery?.startsWith("injected"))
  const status = failed ? "failed" : delivered ? "delivered" : sent ? "sent" : "received"
  const statusLabel =
    status === "failed"
      ? error
        ? `Delivery failed: ${error}`
        : "Delivery failed"
      : status === "delivered"
        ? "Delivered"
        : sent
          ? "Sent"
          : "Received"
  // The message id and the runtime are transport detail, not reading content (operator, 2026-11-26).
  const hasFooter = Boolean(meta.expectsReply)

  return (
    <div className={cn("flex gap-3", className)} data-slot="intercom-card">
      <div className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-control font-mono text-2xs text-ink-muted">
        {monogram(meta.from)}
      </div>
      {/* A peer message reads as a message, not a panel: the bubble hugs its text and caps at the
          operator bubble's width (operator, 2026-11-30). */}
      <div data-fold-host="intercom" className="min-w-0 max-w-[80%] rounded-lg bg-inset/70 py-2.5 pr-3 pl-3.5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="truncate text-xs font-medium text-ink">{meta.from}</span>
          <ArrowRightIcon className="size-3 shrink-0 self-center text-ink-muted" aria-hidden />
          <span className="truncate text-xs text-ink-muted">{meta.to}</span>
          {failed ? (
            <CircleXIcon
              className="size-3 shrink-0 self-center text-danger"
              role="img"
              aria-label={statusLabel}
            >
              <title>{statusLabel}</title>
            </CircleXIcon>
          ) : (
            <CircleCheckIcon
              className={cn(
                "size-3 shrink-0 self-center",
                delivered ? "text-success" : "text-ink-muted",
              )}
              role="img"
              aria-label={statusLabel}
            >
              <title>{statusLabel}</title>
            </CircleCheckIcon>
          )}
          <time className="ml-auto shrink-0 text-2xs text-ink-muted">{clock(event.at)}</time>
        </div>

        <div className="mt-1.5">
          <IntercomBody text={body} />
        </div>

        {failed ? <div className="mt-1.5 text-2xs text-danger">{statusLabel}</div> : null}

        {hasFooter ? (
          <div className="mt-2 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-ink-muted">
              {meta.expectsReply ? (
                <span className="flex items-center gap-1 text-accent">
                  <span className="size-1.5 rounded-full bg-accent" aria-hidden />
                  reply requested
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
