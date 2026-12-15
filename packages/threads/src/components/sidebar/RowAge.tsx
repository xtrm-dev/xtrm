import { useEffect, useState } from "react"

import { relativeAge } from "@/lib/format"
import { cn } from "@/lib/utils"

/**
 * The row's trailing age (XTRM-1307, t3code's `time` token): compact, tabular, self-ticking on the
 * minute so the parent never re-renders for it.
 */
export function RowAge({ at, className }: { at: number | null | undefined; className?: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  if (!at) return null
  return (
    <span
      data-testid="row-age"
      title={new Date(at).toLocaleString()}
      className={cn("shrink-0 tabular text-ink-muted", className)}
    >
      {relativeAge(at, now)}
    </span>
  )
}
