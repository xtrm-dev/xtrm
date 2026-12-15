import { useCallback, useEffect, useRef, useState } from "react"

import { EventBody } from "@/components/EventDetail"
import { fetchChainRun, fetchChainRuns, fetchChainStep } from "@/lib/api"
import { clock } from "@/lib/format"
import { cn } from "@/lib/utils"
import type {
  ChainFactLine,
  ChainRunPayload,
  ChainRunSummary,
  ChainRunsPayload,
  ChainStepPayload,
  ChainStepRow,
} from "@/shared/types"

/**
 * One chain run, read-only (XTRM-1289, ADR-010 §4).
 *
 * Two surfaces, both of which already exist in this app:
 *
 * - The run's **chain facts** are lines, not cards — the approved grammar
 *   (`docs/design/specialist-events.md` §1: a lifecycle event is a line). The words are the
 *   runtime's own: the fact kind verbatim, the actor that wrote it, its detail, its time.
 *   Nothing is shortened here; a long detail truncates in the row and is readable in its title.
 * - A step **drills down** into its own Pi transcript: the attempt's session file, parsed and
 *   normalized by the same parser and normalizer as every thread, then rendered with `EventBody`.
 *   The runtime's transcript format is not re-implemented for chains.
 *
 * Read-only by contract: a run is the durable record another process owns, and this view never
 * writes to it.
 */

/** A run that is still moving is polled; a closed one is read once. */
function terminal(status: string): boolean {
  return status.startsWith("closed_") || status === "escalated"
}

function tone(status: string): string {
  if (status === "escalated" || status.endsWith("_fail")) return "text-danger"
  if (status === "closed_pass" || status === "satisfied") return "text-accent"
  return "text-ink-muted"
}

/** One fact line: time, actor, the runtime's kind, the detail, then the step it belongs to. */
function FactRow({ fact }: { fact: ChainFactLine }) {
  return (
    <div
      className="flex min-h-6 items-baseline gap-2 rounded-sm px-1.5 text-xs leading-5 hover:bg-hover"
      data-chain-fact={fact.kind}
    >
      <span className="w-14 shrink-0 tabular text-2xs text-ink-muted">{clock(fact.at)}</span>
      <span className="w-36 shrink-0 truncate font-medium text-ink" title={fact.actor}>
        {fact.actor}
      </span>
      <span className="w-52 shrink-0 truncate text-2xs text-ink-muted" title={fact.kind}>
        {fact.kind}
      </span>
      <span className="min-w-0 flex-1 truncate text-ink-muted" title={fact.text}>
        {fact.text}
      </span>
      {fact.stepId ? <span className="shrink-0 text-2xs text-ink-faint">{fact.stepId}</span> : null}
    </div>
  )
}

/** One step: a line that opens the attempt's transcript in place. */
function StepRow({
  step,
  open,
  payload,
  error,
  onToggle,
}: {
  step: ChainStepRow
  open: boolean
  payload: ChainStepPayload | null
  error: string | null
  onToggle: () => void
}) {
  return (
    <div className="flex flex-col" data-chain-step={step.stepId}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex min-h-6 min-w-0 items-center gap-2 rounded-sm px-1.5 text-left text-xs hover:bg-hover"
      >
        <span className={cn("w-4 shrink-0 text-2xs", open ? "text-ink" : "text-ink-muted")}>{open ? "▾" : "▸"}</span>
        <span className="w-32 shrink-0 truncate font-medium text-ink" title={step.stepId}>
          {step.role || step.stepId}
        </span>
        <span className={cn("w-28 shrink-0 truncate text-2xs", tone(step.status))}>{step.status}</span>
        <span className="min-w-0 flex-1 truncate text-2xs text-ink-muted">
          {step.attempts ? `attempt ${step.attempts}` : "not dispatched"}
          {step.remediationLoops ? ` · ${step.remediationLoops} remediation loop${step.remediationLoops === 1 ? "" : "s"}` : ""}
          {step.hasTranscript ? "" : " · no transcript"}
        </span>
      </button>
      {open ? (
        <div className="ml-6 border-l border-line py-2 pl-3">
          {error ? (
            <p className="text-xs text-danger" role="status">
              {error}
            </p>
          ) : !payload ? (
            <p className="text-xs text-ink-muted">Reading the transcript…</p>
          ) : payload.events.length ? (
            <div className="flex flex-col gap-3">
              {payload.events.map((event) => (
                <EventBody key={`${event.seq}:${event.kind}`} event={event} />
              ))}
            </div>
          ) : (
            <p className="text-xs text-ink-muted">{payload.note ?? "No transcript entries to show."}</p>
          )}
        </div>
      ) : null}
    </div>
  )
}

function RunHeader({ run, onClose }: { run: ChainRunSummary; onClose: () => void }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line px-4 py-3">
      <span className="font-mono text-sm text-ink">{run.chainId}</span>
      <span className={cn("text-xs", tone(run.status))}>{run.status}</span>
      {run.reviewerVerdict ? <span className="text-2xs text-ink-muted">verdict {run.reviewerVerdict}</span> : null}
      {run.startedAt ? <span className="text-2xs text-ink-muted">started {clock(Date.parse(run.startedAt))}</span> : null}
      <span className="text-2xs text-ink-faint" title={run.stateDir}>
        {run.chainRunId}
      </span>
      {run.closeReason ? <span className="min-w-0 flex-1 truncate text-2xs text-ink-muted" title={run.closeReason}>{run.closeReason}</span> : <span className="flex-1" />}
      <button type="button" onClick={onClose} className="shrink-0 rounded-md border border-line px-2 py-1 text-xs text-ink-muted hover:bg-hover hover:text-ink">
        Close
      </button>
    </div>
  )
}

export function ChainView({
  initialRun,
  initialStep,
  onSelect,
  onStep,
  onClose,
}: {
  /** The run the address names, or null for the list. */
  initialRun: string | null
  /** The step the address names as open, or null. */
  initialStep: string | null
  /** A run was opened: the caller writes it to the address. */
  onSelect: (stateDir: string, chainRunId: string) => void
  /** A step was opened or closed (null): the caller writes it to the address, so Back undoes it. */
  onStep: (stepId: string | null) => void
  onClose: () => void
}) {
  const [runs, setRuns] = useState<ChainRunsPayload | null>(null)
  const [runsError, setRunsError] = useState<string | null>(null)
  const [selected, setSelected] = useState<{ stateDir: string; chainRunId: string } | null>(null)
  const [run, setRun] = useState<ChainRunPayload | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  const [openStep, setOpenStep] = useState<string | null>(null)
  const [stepPayloads, setStepPayloads] = useState<Record<string, ChainStepPayload>>({})
  const [stepErrors, setStepErrors] = useState<Record<string, string>>({})
  // The address is a request, read once: after that the user's selection wins.
  const request = useRef(initialRun)
  const requestStep = useRef(initialStep)

  const loadRuns = useCallback(async () => {
    try {
      const payload = await fetchChainRuns()
      setRuns(payload)
      setRunsError(payload.error ?? null)
      return payload
    } catch (cause) {
      setRunsError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }, [])

  useEffect(() => {
    void loadRuns().then((payload) => {
      const wanted = request.current
      request.current = null
      if (!wanted || !payload) return
      const found = payload.runs.find((candidate) => candidate.chainRunId === wanted)
      if (!found) return
      setSelected({ stateDir: found.stateDir, chainRunId: found.chainRunId })
      // The step the address names opens with the run, once its rows are known to hold it.
      const step = requestStep.current
      if (step && found.steps.some((candidate) => candidate.stepId === step && candidate.hasTranscript)) setOpenStep(step)
    })
  }, [loadRuns])

  // One run is read once when it is terminal and polled while it moves: a run's facts only grow.
  useEffect(() => {
    if (!selected) return
    let watching = true
    let timer = 0
    const tick = () => {
      void fetchChainRun(selected.stateDir, selected.chainRunId)
        .then((payload) => {
          if (!watching) return
          setRun(payload)
          setRunError(null)
          if (!terminal(payload.status)) timer = window.setTimeout(tick, 5_000)
        })
        .catch((cause: unknown) => {
          if (!watching) return
          setRunError(cause instanceof Error ? cause.message : String(cause))
        })
    }
    tick()
    return () => {
      watching = false
      window.clearTimeout(timer)
    }
  }, [selected])

  const toggleStep = useCallback(
    async (step: ChainStepRow) => {
      if (!selected) return
      if (openStep === step.stepId) {
        setOpenStep(null)
        onStep(null)
        return
      }
      setOpenStep(step.stepId)
      onStep(step.stepId)
      if (stepPayloads[step.stepId] || !step.hasTranscript) return
      try {
        const payload = await fetchChainStep(selected.stateDir, selected.chainRunId, step.stepId)
        setStepPayloads((current) => ({ ...current, [step.stepId]: payload }))
      } catch (cause) {
        setStepErrors((current) => ({ ...current, [step.stepId]: cause instanceof Error ? cause.message : String(cause) }))
      }
    },
    [onStep, openStep, selected, stepPayloads],
  )

  const choose = (summary: ChainRunSummary) => {
    setRun(null)
    setOpenStep(null)
    setSelected({ stateDir: summary.stateDir, chainRunId: summary.chainRunId })
    onSelect(summary.stateDir, summary.chainRunId)
    onStep(null)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="chain-view">
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-line px-3 sm:px-4">
        <span className="text-sm font-semibold text-ink">Chain runs</span>
        <span className="text-2xs text-ink-muted">from the durable record</span>
        <button type="button" onClick={onClose} className="ml-auto rounded-md border border-line px-2 py-1 text-xs text-ink-muted hover:bg-hover hover:text-ink">
          Close
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <aside className="max-h-48 shrink-0 overflow-y-auto border-b border-line sm:max-h-none sm:w-80 sm:border-r sm:border-b-0">
          {runsError ? (
            <p className="px-3 py-2 text-xs text-danger" role="status">
              {runsError}
            </p>
          ) : null}
          {runs?.runs.length ? (
            runs.runs.map((summary) => (
              <button
                key={`${summary.stateDir}:${summary.chainRunId}`}
                type="button"
                onClick={() => choose(summary)}
                aria-current={selected?.chainRunId === summary.chainRunId ? "page" : undefined}
                className={cn(
                  "flex w-full min-w-0 flex-col gap-px px-3 py-2 text-left hover:bg-hover",
                  selected?.chainRunId === summary.chainRunId && "bg-raised",
                )}
              >
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate font-mono text-xs text-ink">{summary.chainId}</span>
                  <span className={cn("shrink-0 text-2xs", tone(summary.status))}>{summary.status}</span>
                </span>
                <span className="truncate text-2xs text-ink-muted">
                  {summary.chainRunId} · {summary.steps.length} steps
                </span>
              </button>
            ))
          ) : runs === null && !runsError ? (
            // A read that has not answered yet is not an empty record: say which one this is.
            <p className="px-3 py-2 text-xs text-ink-muted">Reading the runs…</p>
          ) : (
            <p className="px-3 py-2 text-xs text-ink-muted">
              No chain run has a durable record yet. The viewer reads <code>chains.sqlite</code> under
              {" "}
              <code>~/.cache/agentsession-sre-chain-vertical-slice</code> (override with <code>THREADS_CHAIN_STATE_DIRS</code>).
            </p>
          )}
        </aside>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {runError ? (
            <p className="px-4 py-3 text-xs text-danger" role="status">
              {runError}
            </p>
          ) : null}
          {run ? (
            <>
              <RunHeader
                run={run}
                onClose={() => {
                  setSelected(null)
                  onStep(null)
                }}
              />
              <div className="px-2 pt-3 pb-2">
                <h2 className="px-1.5 pb-1 text-2xs font-medium tracking-wide text-ink-muted uppercase">Facts</h2>
                {run.facts.length ? (
                  run.facts.map((fact) => <FactRow key={fact.id} fact={fact} />)
                ) : (
                  <p className="px-1.5 text-xs text-ink-muted">This run has written no chain facts yet.</p>
                )}
                <h2 className="px-1.5 pt-4 pb-1 text-2xs font-medium tracking-wide text-ink-muted uppercase">Steps</h2>
                {run.steps.map((step) => (
                  <StepRow
                    key={step.stepId}
                    step={step}
                    open={openStep === step.stepId}
                    payload={stepPayloads[step.stepId] ?? null}
                    error={stepErrors[step.stepId] ?? null}
                    onToggle={() => void toggleStep(step)}
                  />
                ))}
              </div>
            </>
          ) : selected ? (
            <p className="px-4 py-3 text-xs text-ink-muted">Reading the run…</p>
          ) : (
            <p className="px-4 py-3 text-xs text-ink-muted">Choose a run to read its facts and open a step&rsquo;s transcript.</p>
          )}
        </div>
      </div>
    </div>
  )
}
