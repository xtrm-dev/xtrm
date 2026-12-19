import { useState, type ComponentProps, type ReactNode } from "react"
import { Icon } from "@/shell/icon"
import { replyAvailability, replyLabel, replyTitle } from "@/lib/reply"
import { fullDate, stamp } from "@/lib/format"
import type { ViewerAgent } from "@/shared/types"

/** The gutter is part of the bubble envelope. It is measured by flex layout;
 * only the actions' opacity changes on hover, never their space or the message width. */
export function TranscriptMessageRail({ kind, children, persistent }: {
  kind: "user" | "agent" | "intercom" | "specialist"
  children?: ReactNode
  persistent?: ReactNode
}) {
  if (!children && !persistent) return null
  return (
    <div data-transcript-rail="" className="transcript-message-rail">
      {children ? <div data-action-row={kind} className="xtrm-meta transcript-message-actions">{children}</div> : null}
      {persistent}
    </div>
  )
}

/** Inside an incoming header or directly below an outgoing bubble, without a footer. */
export function TranscriptTimestamp({ at, className, ...props }: ComponentProps<"time"> & { at: number }) {
  return <time title={fullDate(at)} className={className} {...props}>{stamp(at)}</time>
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1_400)
        } catch {
          // Clipboard access can be denied; the text stays selectable.
        }
      }}
      className="inline-flex size-[1.125rem] shrink-0 items-center justify-center rounded-sm text-ink-muted transition-colors hover:bg-hover hover:text-ink"
    >
      <Icon name={copied ? "check" : "copy"} size="text" />
    </button>
  )
}

export function ReplyButton({
  agent,
  name,
  onReply,
}: {
  agent: ViewerAgent | undefined
  name: string
  onReply: (agent: ViewerAgent) => void
}) {
  const availability = replyAvailability(agent)
  return (
    <button
      type="button"
      aria-label={replyLabel(name)}
      title={replyTitle(availability)}
      disabled={availability === "gone"}
      onClick={() => {
        if (agent) onReply(agent)
      }}
      className="inline-flex size-[1.125rem] shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-muted"
    >
      <Icon name="reply" size="text" />
    </button>
  )
}

