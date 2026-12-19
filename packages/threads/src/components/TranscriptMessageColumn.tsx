import type { ComponentProps } from "react"

import { cn } from "@/lib/utils"

/** A full-width lane owns the bubble and its lateral rail. The rail is outside
 * the painted surface, in the same flex row, centred on the bubble. */
export function TranscriptMessageColumn({
  align = "start",
  failed = false,
  className,
  ...props
}: ComponentProps<"div"> & { align?: "start" | "end"; failed?: boolean }) {
  return (
    <div
      data-transcript-column=""
      data-align={align}
      data-delivery-failed={failed ? "" : undefined}
      className={cn("transcript-message-column", className)}
      {...props}
    />
  )
}

/** The geometry anchor: the bubble occupies this wrapper, not the action rail.
 * An outgoing hover-only timestamp is absolutely positioned relative to it. */
export function TranscriptMessageWrap({ className, ...props }: ComponentProps<"div">) {
  return <div data-transcript-bubble-wrap="" className={cn("transcript-bubble-wrap", className)} {...props} />
}
