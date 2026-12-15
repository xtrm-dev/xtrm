import { useSyncExternalStore } from "react"

import type { SpecialistActivation } from "@/shared/specialists"
import { cn } from "@/lib/utils"

// All mounted elapsed slots share one second clock. Tree updates do not start another interval,
// and closing the last slot releases it.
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
    }, 1_000)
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

/** Compact duration for the row: `42s`, `4m`, `1h05m`; the tooltip carries the exact round metrics. */
function compactElapsed(elapsedS: number): string {
  if (elapsedS < 60) return `${elapsedS}s`
  if (elapsedS < 3600) return `${Math.floor(elapsedS / 60)}m`
  return `${Math.floor(elapsedS / 3600)}h${String(Math.floor((elapsedS % 3600) / 60)).padStart(2, "0")}m`
}

/**
 * The activation's real elapsed duration: from the runtime's own dispatch timestamp (`dispatchedAt`) to
 * the settlement (or to now while live). Never derived from the transcript's last write (operator,
 * 2026-12-15). A row whose payload carries no dispatch time renders nothing.
 */
export function RowElapsed({ activation, className }: { activation: SpecialistActivation; className?: string }) {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot)
  if (!activation.dispatchedAt) return null
  const end = activation.resultStatus ? activation.lastActivityAt : current
  const elapsedS = Math.max(0, Math.floor((end - activation.dispatchedAt) / 1000))
  return (
    <span
      data-testid="row-elapsed"
      title={`Dispatched ${new Date(activation.dispatchedAt).toLocaleString()}`}
      className={cn("shrink-0 tabular text-ink-muted", className)}
    >
      {compactElapsed(elapsedS)}
    </span>
  )
}
