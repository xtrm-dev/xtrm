import { ArrowRightIcon, CircleCheckIcon, CircleXIcon } from "lucide-react"

import { CopyButton, ReplyButton, TranscriptMessageRail } from "@/components/TranscriptMessageActions"
import { TranscriptMessageColumn, TranscriptMessageWrap } from "@/components/TranscriptMessageColumn"
import { AgentMark } from "@/components/AgentMark"
import { LineFold } from "@/components/LineFold"
import { Markdown } from "@/components/Markdown"
import { Message, MessageContent } from "@/components/ui/message"
import { clock, fullDate } from "@/lib/format"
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
  onReply,
  className,
}: {
  event: ViewerEvent
  senderRole?: string | null
  sender?: ViewerAgent
  onReply?: (agent: ViewerAgent) => void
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
    <Message align="start" className={cn("gap-3", className)} data-slot="intercom-card">
      <AgentMark name={meta.from} role={senderRole} sender="bubble" />
      {/* The content lane owns the same width cap as an agent turn, after the mark and gap. */}
      <MessageContent className="items-start">
        <TranscriptMessageColumn>
          <TranscriptMessageWrap>
            <div data-fold-host="intercom" className="transcript-message-surface w-full min-w-0 rounded-lg bg-[var(--x-agent-bubble)] px-3">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span data-transcript-sender="" className="min-w-0 truncate text-xs font-medium text-ink">{meta.from}</span>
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
                <time data-transcript-header-time="" title={fullDate(event.at)} className="ml-auto shrink-0 text-2xs tabular text-ink-muted">{clock(event.at)}</time>
              </div>

              <div className="mt-1.5">
                <LineFold revision={body} slot="intercom-body">
                  <Markdown text={body} />
                </LineFold>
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
          </TranscriptMessageWrap>
          <TranscriptMessageRail kind="intercom">
            {sender && onReply ? <ReplyButton agent={sender} name={meta.from} onReply={onReply} /> : null}
            <CopyButton text={body} label="Copy intercom message" />
          </TranscriptMessageRail>
        </TranscriptMessageColumn>
      </MessageContent>
    </Message>
  )
}
