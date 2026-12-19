import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { ArrowLeftIcon } from "lucide-react"

import { ActivityRow } from "@/components/ActivityDisclosure"
import { StatusDot } from "@/components/StatusDot"
import { fetchActivation, type ActivationLocation } from "@/lib/api"
import { Elapsed } from "@/lib/ticker"
import { channelTimeline, stepCount, toolCount } from "@/lib/thread"
import type { SpecialistPresenceEntry } from "@/lib/presence"
import { activationLive, shortActivationId } from "@/shared/specialists"
import type { ActivationPayload } from "@/shared/types"

/**
 * One specialist activation's live work inside the presence panel. The popup previews the
 * activation's own tools instead of jumping straight into its chat; opening the activation
 * is an explicit action from this header.
 */
export function SpecialistPresenceDetail({
  entry,
  location,
  onBack,
  onOpen,
  onKeyDown,
}: {
  entry: SpecialistPresenceEntry
  location?: ActivationLocation
  onBack: () => void
  onOpen: () => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
}) {
  const backRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [payload, setPayload] = useState<ActivationPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  useEffect(() => {
    backRef.current?.focus()
  }, [entry.key])

  useEffect(() => {
    let watching = true
    let timer = 0
    const load = () => {
      void fetchActivation(entry.dispatcher.paneId, entry.activation.id, location)
        .then((next) => {
          if (!watching) return
          setPayload(next)
          setError(null)
          if (activationLive(next.activation.phase)) timer = window.setTimeout(load, 5_000)
        })
        .catch((cause) => {
          if (watching) setError(cause instanceof Error ? cause.message : String(cause))
        })
    }
    load()
    return () => {
      watching = false
      window.clearTimeout(timer)
    }
  }, [entry.dispatcher.paneId, entry.activation.id, entry.key, location])

  const timeline = useMemo(() => (payload ? channelTimeline(payload.events) : []), [payload])
  const turns = timeline.filter((item): item is Extract<(typeof timeline)[number], { kind: "turn" }> => item.kind === "turn")
  const turn = (turns.find((item) => item.turn.pending) ?? turns.at(-1))?.turn ?? null
  const activity = turn?.activity ?? []
  const steps = turn ? stepCount(turn) : 0
  const tools = turn ? toolCount(turn) : 0

  useLayoutEffect(() => {
    const node = listRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [activity.length, entry.key])

  const stateWord = entry.status === "quiet" ? "Quiet" : entry.status === "attention" ? "Needs you" : "Working"

  return (
    <div data-testid="presence-specialist-detail" className="flex min-h-0 flex-col" onKeyDown={onKeyDown}>
      <div className="flex min-w-0 items-center gap-2 px-1 pb-1">
        <button
          ref={backRef}
          type="button"
          onClick={onBack}
          aria-label="Back to the agent list"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-hover hover:text-ink-muted focus-visible:bg-hover focus-visible:outline-none"
        >
          <ArrowLeftIcon className="size-4" />
        </button>
        <StatusDot status={entry.status} />
        <span
          className="min-w-0 truncate text-xs font-medium text-ink"
          title={`${entry.dispatcher.name} › ${entry.activation.specialist} ${entry.activation.id}`}
        >
          {entry.dispatcherLabel} › {entry.activation.specialist}
        </span>
        <span className="shrink-0 font-mono text-2xs text-ink-muted">{shortActivationId(entry.activation.id)}</span>
        <span className="shrink-0 text-2xs text-ink-faint">{stateWord}</span>
        {entry.start ? (
          <span className="shrink-0 text-2xs text-ink-muted tabular-nums">
            <Elapsed start={entry.start} />
          </span>
        ) : null}
        <span className="flex-1" />
        <button
          type="button"
          data-testid="presence-specialist-open"
          onClick={onOpen}
          className="shrink-0 rounded-md px-2 py-1 text-2xs text-ink-muted hover:bg-hover hover:text-ink focus-visible:bg-hover focus-visible:outline-none"
        >
          Open activation
        </button>
      </div>

      <div className="px-2 pb-1 text-2xs text-ink-muted">
        {payload ? (
          <>
            Activity
            {turn ? ` · ${steps} ${steps === 1 ? "step" : "steps"} · ${tools} ${tools === 1 ? "tool" : "tools"}` : ""}
          </>
        ) : error ?? "Reading activation…"}
      </div>

      <div className="min-h-0 px-2 pb-1">
        {error && payload ? <p role="status" className="mb-1 text-2xs text-danger">{error}</p> : null}
        {!payload ? null : activity.length ? (
          <div
            ref={listRef}
            data-testid="presence-specialist-activity"
            className="trace-rail flex max-h-64 flex-col overflow-y-auto"
          >
            {activity.map((item) => (
              <ActivityRow
                key={item.key}
                item={item}
                turn={turn!}
                session=""
                expanded={expanded.has(item.key)}
                onToggle={() =>
                  setExpanded((previous) => {
                    const next = new Set(previous)
                    if (next.has(item.key)) next.delete(item.key)
                    else next.add(item.key)
                    return next
                  })
                }
              />
            ))}
          </div>
        ) : (
          <p className="px-0.5 py-2 text-xs text-ink-muted">No recorded tools yet.</p>
        )}
      </div>
    </div>
  )
}
