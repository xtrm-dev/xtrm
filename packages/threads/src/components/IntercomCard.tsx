import { ArrowRightIcon, CircleCheckIcon, CircleXIcon } from "lucide-react"

import { ReplyButton } from "@/components/TranscriptMessageActions"
import { PeerMessageBubble } from "@/components/PeerMessageBubble"
import type { InspectorRef } from "@/lib/inspector-overview"
import type { ViewerAgent, ViewerEvent } from "@/shared/types"
import { cn } from "@/lib/utils"

/**
 * A peer message uses the agent message surface. The from → to line and a
 * small delivery mark make it scannable next to an agent's answer.
 */
export function IntercomCard({
  event,
  senderRole,
  sender,
  senderKey,
  onReply,
  className,
  onInspectReference,
}: {
  event: ViewerEvent
  senderRole?: string | null
  sender?: ViewerAgent
  senderKey?: string
  onReply?: (agent: ViewerAgent) => void
  className?: string
  onInspectReference?: (ref: InspectorRef) => void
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
    <PeerMessageBubble kind="intercom" from={meta.from} senderRole={senderRole} senderKey={senderKey} at={event.at} body={body} className={className} onInspectReference={onInspectReference}
      header={<>
        <span data-transcript-sender="" className="min-w-0 truncate text-xs font-medium text-ink">{meta.from}</span>
        <ArrowRightIcon className="size-3 shrink-0 text-ink-muted" aria-hidden />
        <span className="truncate text-xs text-ink-muted">{meta.to}</span>
        {failed ? (
          <CircleXIcon className="size-3 shrink-0 text-danger" role="img" aria-label={statusLabel}><title>{statusLabel}</title></CircleXIcon>
        ) : (
          <CircleCheckIcon className={cn("size-3 shrink-0", delivered ? "text-success" : "text-ink-muted")}
            role="img" aria-label={statusLabel}><title>{statusLabel}</title></CircleCheckIcon>
        )}
      </>}
      footer={<>
        {failed ? <div className="mt-1.5 text-2xs text-danger">{statusLabel}</div> : null}
        {hasFooter ? <div className="mt-2 flex items-center gap-1 text-2xs text-accent"><span className="size-1.5 rounded-full bg-accent" aria-hidden /> reply requested</div> : null}
      </>}
      actions={sender && onReply ? <ReplyButton agent={sender} name={meta.from} onReply={onReply} /> : null}
    />
  )
}
