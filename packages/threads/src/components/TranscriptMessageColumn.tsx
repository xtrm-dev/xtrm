import type { ComponentProps } from "react"

import { cn } from "@/lib/utils"

/** One width owner for the message surface and its external footer. The footer cannot
 * widen the bubble. The shared content inset is also used by both surface variants. */
export function TranscriptMessageColumn({
  align = "start",
  className,
  ...props
}: ComponentProps<"div"> & { align?: "start" | "end" }) {
  return (
    <div
      data-transcript-column=""
      data-align={align}
      className={cn("transcript-message-column", className)}
      {...props}
    />
  )
}

/** Both action rows share the content edges of their own message, not the lane edges. */
export function TranscriptMessageFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn("transcript-message-footer xtrm-meta flex min-w-0 items-center gap-1.5 text-xs tabular whitespace-nowrap text-ink-muted", className)}
      {...props}
    />
  )
}
