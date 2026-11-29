import { useCallback, useEffect, useRef, useState } from "react"

import { EventBody } from "@/components/EventDetail"
import { fetchActivation } from "@/lib/api"
import {
  activationId,
  activationMarker,
  activationMetrics,
  activationVerb,
  type SpecialistActivation,
} from "@/shared/specialists"
import type { ActivationPayload, ViewerEvent } from "@/shared/types"

/** States that are still moving, so the transcript can grow under the operator. */
function livePhase(activation: SpecialistActivation): boolean {
  return activation.phase === "starting" || activation.phase === "running" || activation.phase === "stopping"
}

/**
 * One specialist activation, read-only (design note §5.6): the header carries the runtime's own words —
 * marker, identity, verb, work, metrics, model — and the body is the activation's own Pi transcript, the
 * same entries the thread view renders. The viewer never replies, steers or stops an activation (§9).
 */
export function ActivationView({ paneId, activationId: id, onBack }: { paneId: string; activationId: string; onBack: () => void }) {
  const [payload, setPayload] = useState<ActivationPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const scroller = useRef<HTMLDivElement | null>(null)

  const load = useCallback(
    async (live: () => boolean) => {
      try {
        const next = await fetchActivation(paneId, id)
        if (!live()) return
        setPayload(next)
        setError(null)
        // A live activation is polled while it moves; a settled or failed one is read once.
        return livePhase(next.activation)
      } catch (cause) {
        if (live()) setError(cause instanceof Error ? cause.message : String(cause))
        return false
      }
    },
    [paneId, id],
  )

  useEffect(() => {
    let watching = true
    let timer = 0
    const tick = () => {
      void load(() => watching).then((again) => {
        if (watching && again) timer = window.setTimeout(tick, 5_000)
      })
    }
    tick()
    return () => {
      watching = false
      window.clearTimeout(timer)
    }
  }, [load])

  const activation = payload?.activation ?? null
  const events: ViewerEvent[] = payload?.events ?? []

  return (
    <div data-testid="activation-view" data-activation={id} className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 sm:px-5">
        <button
          type="button"
          onClick={onBack}
          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-ink-muted hover:bg-hover hover:text-ink"
          title="Back to the thread"
        >
          <span aria-hidden>←</span>
          Back
        </button>
        {activation ? (
          <>
            <span aria-hidden className="shrink-0 font-mono text-xs text-ink-muted">
              {activationMarker(activation)}
            </span>
            <span className="min-w-0 truncate text-xs text-read" data-testid="activation-head">
              {activationId(activation)}
            </span>
            <span className="shrink-0 text-xs text-ink-muted">{activationVerb(activation)}</span>
            <span className="shrink-0 text-2xs text-ink-muted tabular">{activationMetrics(activation)}</span>
            <span className="ml-auto flex min-w-0 shrink items-center gap-1.5 truncate text-2xs text-ink-muted">
              {activation.model ? <span className="truncate">{activation.model}</span> : null}
              {activation.thinkingLevel ? <span className="shrink-0">{activation.thinkingLevel}</span> : null}
            </span>
          </>
        ) : (
          <span className="text-xs text-ink-muted">{error ?? "Reading the activation…"}</span>
        )}
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-4 py-5">
          {activation && payload ? (
            <div className="mb-4 text-2xs text-ink-muted">
              Dispatched by {payload.dispatcher.name}
              {activation.worktree ? ` · ${activation.worktree}` : ""}
              {activation.sessionId ? ` · ${activation.sessionId.slice(0, 8)}` : ""}
            </div>
          ) : null}
          {events.length ? (
            <div className="flex flex-col gap-3">
              {events.map((event) => (
                <EventBody key={`${event.seq}:${event.kind}`} event={event} />
              ))}
            </div>
          ) : activation ? (
            <div className="py-16 text-center text-xs text-ink-muted">
              {activation.phase === "starting" ? "The activation has not written anything yet." : "No transcript entries to show."}
            </div>
          ) : error ? (
            <div className="py-16 text-center text-xs text-danger" role="status">
              {error}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
