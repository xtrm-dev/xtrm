import type { ReactNode } from "react"
import { AgentMark } from "@/components/AgentMark"
import { LineFold } from "@/components/LineFold"
import { Markdown } from "@/components/Markdown"
import { CopyButton, TranscriptMessageRail } from "@/components/TranscriptMessageActions"
import { TranscriptMessageColumn, TranscriptMessageWrap } from "@/components/TranscriptMessageColumn"
import { Message, MessageContent } from "@/components/ui/message"
import { clock, fullDate } from "@/lib/format"
import type { InspectorRef } from "@/lib/inspector-overview"
import { cn } from "@/lib/utils"

/** A message between two parties, regardless of which transport recorded it. */
export function PeerMessageBubble({ kind, from, senderRole, senderKey, at, body, header, footer, actions, className, onInspectReference }: {
  kind: "intercom" | "specialist"
  from: string
  senderRole?: string | null
  senderKey?: string
  at: number
  body: string
  header: ReactNode
  footer?: ReactNode
  actions?: ReactNode
  className?: string
  onInspectReference?: (ref: InspectorRef) => void
}) {
  return (
    <Message align="start" className={cn("gap-3", className)} data-slot={kind === "intercom" ? "intercom-card" : "specialist-message"} data-transcript-agent-key={senderKey}>
      <AgentMark name={from} role={senderRole} sender="bubble" />
      <MessageContent className="items-start">
        <TranscriptMessageColumn>
          <TranscriptMessageWrap>
            <div data-fold-host={kind} data-specialist-bubble={kind === "specialist" ? "" : undefined}
              className="transcript-message-surface w-full min-w-0 rounded-[var(--thread-radius-agent)] bg-[var(--x-agent-bubble)] px-3">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                {header}
                <time data-transcript-header-time="" title={fullDate(at)} className="ml-auto shrink-0 text-2xs tabular text-ink-muted">{clock(at)}</time>
              </div>
              <div className="mt-1.5">
                <LineFold revision={body} slot={kind === "intercom" ? "intercom-body" : "specialist-body"}>
                  <Markdown text={body} onInspectReference={onInspectReference} />
                </LineFold>
              </div>
              {footer}
            </div>
          </TranscriptMessageWrap>
          <TranscriptMessageRail kind={kind}>
            {actions}
            <CopyButton text={body} label={`Copy ${kind} message`} />
          </TranscriptMessageRail>
        </TranscriptMessageColumn>
      </MessageContent>
    </Message>
  )
}
