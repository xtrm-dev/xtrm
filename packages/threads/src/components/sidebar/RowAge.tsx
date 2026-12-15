import { useSyncExternalStore } from "react"

import { relativeAge } from "@/lib/format"
import { cn } from "@/lib/utils"

// All mounted age slots share one minute clock. Status and tree updates do not start
// another interval, and closing the last slot releases it.
let now = Date.now()
let timer: ReturnType<typeof setInterval> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (timer === null) {
    now = Date.now()
    timer = setInterval(() => {
      now = Date.now()
      for (const notify of listeners) notify()
    }, 60_000)
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}

const snapshot = () => now

/** Age of the last observed activity, never the elapsed time of an open turn. */
export function RowAge({ at, className }: { at: number | null | undefined; className?: string }) {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot)
  if (!at) return null
  return (
    <span
      data-testid="row-age"
      title={"Last activity: " + new Date(at).toLocaleString()}
      className={cn("shrink-0 tabular text-ink-muted", className)}
    >
      {relativeAge(at, current)}
    </span>
  )
}
