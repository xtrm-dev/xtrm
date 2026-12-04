import { useCallback, useEffect, useRef, useState } from "react"

import { EventBody } from "@/components/EventDetail"
import { activationAction, fetchActivation, RequestError, type ActivationLocation } from "@/lib/api"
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

/** The activation waits for an answer: the runtime's own two blocked phases. */
function blockedPhase(activation: SpecialistActivation): boolean {
  return activation.phase === "needs_reply" || activation.phase === "escalated"
}

/**
 * One specialist activation, read-only (design note §5.6): the header carries the runtime's own words —
 * marker, identity, verb, work, metrics, model — and the body is the activation's own Pi transcript, the
 * same entries the thread view renders. The viewer never replies, steers or stops an activation (§9).
 */
export function ActivationView({ paneId, activationId: id, location, readOnly = false, onBack }: {
  paneId: string
  activationId: string
  location?: ActivationLocation
  readOnly?: boolean
  onBack: () => void
}) {
  const [payload, setPayload] = useState<ActivationPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [answer, setAnswer] = useState("")
  const [prompt, setPrompt] = useState("")
  const scroller = useRef<HTMLDivElement | null>(null)

  const load = useCallback(
    async (live: () => boolean) => {
      try {
        const next = await fetchActivation(paneId, id, location)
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
    [paneId, id, location],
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

  const reload = useCallback(async () => {
    try {
      setPayload(await fetchActivation(paneId, id, location))
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [paneId, id, location])

  /** One action, then a fresh read: the host is the authority, so the view never guesses the result. */
  const run = useCallback(
    async (action: "stop" | "retry" | "reply" | "resume", extra: { reason?: string; prompt?: string; messageId?: string; body?: string } = {}) => {
      if (readOnly) return
      setBusy(action)
      setActionError(null)
      try {
        const result = await activationAction(paneId, id, action, extra)
        // Even an unanswered action re-reads: the host may have applied it after the deadline.
        await reload()
        if (!result.ok) {
          // Not a failure: the request may still apply. Say so, and never clear the reply box.
          setActionError(`The host did not answer the ${action} in time. The outcome is unknown — it may still apply, so the activation above has been re-read before you try again.`)
          return
        }
        if (action === "reply") setAnswer("")
        if (action === "resume") setPrompt("")
      } catch (cause) {
        // A refusal keeps the host's own words ("not running", "no pending ask"); only a transport
        // failure reaches the generic message, which is why `RequestError` is unwrapped first.
        setActionError(cause instanceof RequestError ? cause.message : cause instanceof Error ? cause.message : String(cause))
      } finally {
        setBusy(null)
      }
    },
    [paneId, id, reload, readOnly],
  )

  const canStop = activation ? livePhase(activation) || blockedPhase(activation) : false
  const canRetry = activation?.phase === "failed"
  const canResume = activation ? activation.phase === "settled" || activation.phase === "stopped" || activation.phase === "waiting" : false
  const canReply = activation ? blockedPhase(activation) : false
  // A blocked row read from the transcripts alone has no ask id: the runtime's socket is what can
  // answer it. Say so rather than offering a box that cannot send (XTRM-1062 §9.1).
  const canAnswer = canReply && Boolean(activation?.askMessageId)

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
            <span
              className="shrink-0 text-2xs text-ink-muted tabular"
              title={activation.partial
                ? "Counts cover the end of the transcript this row keeps, so they are lower bounds. Opening the activation reads the whole file."
                : undefined}
            >
              {activationMetrics(activation)}
            </span>
            <span className="ml-auto flex min-w-0 shrink items-center gap-1.5 truncate text-2xs text-ink-muted">
              {activation.model ? <span className="truncate">{activation.model}</span> : null}
              {activation.thinkingLevel ? <span className="shrink-0">{activation.thinkingLevel}</span> : null}
            </span>
          </>
        ) : (
          <span className="text-xs text-ink-muted">{error ?? "Reading the activation…"}</span>
        )}
      </div>

      {activation && readOnly ? (
        <p data-testid="activation-readonly" className="shrink-0 border-b border-line px-3 py-2 text-xs text-ink-muted sm:px-5">
          This connection is read-only.
        </p>
      ) : activation ? (
        <div className="shrink-0 border-b border-line px-3 py-2 sm:px-5" data-testid="activation-actions">
          {canReply && !canAnswer ? (
            <p className="text-xs text-ink-muted" data-testid="activation-ask-readonly">
              {activation.askBody ?? "This activation waits for an answer."} Answering needs the runtime's
              control channel.
            </p>
          ) : null}
          {canAnswer ? (
            <div className="flex flex-col gap-1.5">
              {activation.askBody ? (
                <p className="whitespace-pre-wrap text-xs text-ink" data-testid="activation-ask">
                  {activation.askBody}
                </p>
              ) : null}
              <div className="flex items-end gap-1.5">
                <label className="min-w-0 flex-1">
                  <span className="sr-only">Reply to the activation</span>
                  <textarea
                    value={answer}
                    onChange={(event) => setAnswer(event.target.value)}
                    rows={2}
                    placeholder={activation.askKind === "escalation" ? "Answer the escalation" : "Answer the question"}
                    className="w-full resize-y rounded-md border border-line bg-input px-2 py-1 text-xs text-ink outline-none focus-visible:border-ink-muted"
                    data-testid="activation-answer"
                  />
                </label>
                <button
                  type="button"
                  disabled={busy !== null || answer.trim() === "" || !activation.askMessageId}
                  onClick={() => void run("reply", { messageId: activation.askMessageId ?? "", body: answer })}
                  className="shrink-0 rounded-md border border-line px-2 py-1 text-xs text-ink hover:bg-hover disabled:opacity-50"
                  data-testid="activation-send"
                >
                  {busy === "reply" ? "Sending…" : "Send"}
                </button>
              </div>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5 pt-1.5">
            {canResume ? (
              <>
                <label className="min-w-0 flex-1">
                  <span className="sr-only">Instruction for the resumed activation</span>
                  <input
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    placeholder="What should it do next?"
                    className="w-full rounded-md border border-line bg-input px-2 py-1 text-xs text-ink outline-none focus-visible:border-ink-muted"
                    data-testid="activation-prompt"
                  />
                </label>
                <button
                  type="button"
                  disabled={busy !== null || prompt.trim() === ""}
                  onClick={() => void run("resume", { prompt })}
                  className="shrink-0 rounded-md border border-line px-2 py-1 text-xs text-ink hover:bg-hover disabled:opacity-50"
                  data-testid="activation-resume"
                >
                  {busy === "resume" ? "Resuming…" : "Resume"}
                </button>
              </>
            ) : null}
            {canRetry ? (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void run("retry")}
                className="shrink-0 rounded-md border border-line px-2 py-1 text-xs text-ink hover:bg-hover disabled:opacity-50"
                data-testid="activation-retry"
              >
                {busy === "retry" ? "Retrying…" : "Retry"}
              </button>
            ) : null}
            {canStop ? (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => {
                  if (window.confirm(`Stop ${activation.specialist} ${activation.id}? Its session is disposed and an open ask goes unanswered.`)) {
                    void run("stop", { reason: "stopped from the viewer" })
                  }
                }}
                className="ml-auto shrink-0 rounded-md border border-line px-2 py-1 text-xs text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-50"
                data-testid="activation-stop"
              >
                {busy === "stop" ? "Stopping…" : "Stop"}
              </button>
            ) : null}
          </div>
          {actionError ? (
            <p className="pt-1 text-2xs text-danger" role="status" data-testid="activation-action-error">
              {actionError}
            </p>
          ) : null}
        </div>
      ) : null}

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
