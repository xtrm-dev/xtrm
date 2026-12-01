import { useEffect, useId, useState } from "react"
import { LoaderCircleIcon, ShieldAlertIcon } from "lucide-react"

import { PERMISSION_BUTTONS, permissionCommand, permissionTool, type PermissionAction } from "@/lib/permission"
import { cn } from "@/lib/utils"
import type { ViewerAgent } from "@/shared/types"

/**
 * The permission prompt open on the selected agent's pane, answered from here instead of the terminal
 * (operator, 2026-11-30). The panel is right, the rendering has to speak the app's language: a danger
 * accent rather than the accent wash, the command on one line rather than the terminal's frame, and
 * text answers at the 24px rhythm of an activity row rather than a row of control-sized buttons.
 *
 * The server re-reads the pane before it presses a key, so a stale card cannot type into a running
 * agent; a refusal is shown in place.
 *
 * The answer is not instant: the key press is a tmux round trip, and the card itself only disappears
 * when the next session poll sees the prompt gone. So the card holds three states — idle, sending,
 * answered-and-waiting — with a spinner on the pressed action and a pulse in the header line, because
 * an answer that silently waits reads as a hang (operator, 2026-12-01).
 */
export function PermissionCard({
  agent,
  onAnswer,
}: {
  agent: ViewerAgent
  onAnswer: (action: PermissionAction) => Promise<void>
}) {
  const [phase, setPhase] = useState<"idle" | "sending" | "waiting">("idle")
  const [pressed, setPressed] = useState<PermissionAction | null>(null)
  const [slow, setSlow] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const labelId = useId()
  const promptId = useId()
  const tool = permissionTool(agent.statusNote)
  const body = agent.statusDetail ?? ""
  const command = permissionCommand(body)

  // Long enough that a healthy press never shows it, short enough to explain a prompt that stays.
  useEffect(() => {
    if (phase !== "waiting") return
    const timer = window.setTimeout(() => setSlow(true), 6_000)
    return () => window.clearTimeout(timer)
  }, [phase])

  async function answer(action: PermissionAction) {
    setPhase("sending")
    setPressed(action)
    setSlow(false)
    setError(null)
    try {
      await onAnswer(action)
      setPhase("waiting")
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setPhase("idle")
      setPressed(null)
    }
  }

  return (
    <div
      data-testid="permission-card"
      className="mx-3 mb-2 rounded-md border border-danger/35 bg-inset/70 px-2.5 py-2 sm:mx-12"
      role="group"
      aria-labelledby={labelId}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <ShieldAlertIcon className="size-3.5 shrink-0 text-danger" aria-hidden />
        <span id={labelId} className="shrink-0 text-sm font-medium text-danger">
          Needs you
        </span>
        <span className="shrink-0 text-sm text-ink-muted">· {tool}</span>
        {command ? (
          <code className="scrollbar-thin min-w-0 truncate font-mono text-xs text-ink" title={command}>
            {command}
          </code>
        ) : null}
        <span className="ml-auto shrink-0 text-xs text-ink-muted">{agent.name}</span>
      </div>

      <div className="mt-1.5 flex min-w-0 items-center gap-1">
        {PERMISSION_BUTTONS.map((button) => {
          const active = pressed === button.action && phase !== "idle"
          return (
            <button
              key={button.action}
              type="button"
              title={button.title}
              disabled={phase !== "idle"}
              onClick={() => void answer(button.action)}
              className={cn(
                "h-6 shrink-0 rounded px-2 text-sm font-medium transition-colors hover:bg-hover disabled:opacity-50",
                button.action === "stop" ? "text-danger" : "text-ink",
              )}
            >
              {active ? (
                <span className="inline-flex items-center gap-1.5">
                  <LoaderCircleIcon className="size-3 animate-spin" aria-hidden />
                  {phase === "sending" ? "Sending…" : "Answered"}
                </span>
              ) : (
                button.label
              )}
            </button>
          )
        })}

        <button
          type="button"
          aria-expanded={open}
          aria-controls={promptId}
          onClick={() => setOpen((value) => !value)}
          className="hover:text-ink ml-auto h-6 shrink-0 rounded px-1.5 text-xs text-ink-muted transition-colors hover:bg-hover"
        >
          {open ? "Hide prompt" : "Show prompt"}
        </button>
        {error ? <span className="min-w-0 truncate text-xs text-danger">{error}</span> : null}
      </div>

      {phase === "idle" ? null : (
        <p
          data-testid="permission-progress"
          role="status"
          aria-live="polite"
          className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-ink-muted"
        >
          <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-danger" aria-hidden />
          <span className="min-w-0 truncate">
            {phase === "sending"
              ? "Sending the answer to the agent…"
              : slow
                ? "Answered, but the prompt is still open — the agent may be busy."
                : "Answered, waiting for the agent to continue…"}
          </span>
        </p>
      )}

      {open && body ? (
        <pre
          id={promptId}
          className="scrollbar-thin mt-1.5 max-h-40 overflow-auto rounded bg-canvas/60 px-2 py-1.5 font-mono text-2xs leading-[1.5] whitespace-pre-wrap text-ink-muted"
        >
          {body}
        </pre>
      ) : null}
    </div>
  )
}
