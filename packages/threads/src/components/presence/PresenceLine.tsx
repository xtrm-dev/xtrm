import { ChevronUpIcon, ChevronRightIcon } from "lucide-react"
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"

import { useComposerDock } from "@/components/ComposerDock"

import { Elapsed } from "@/lib/ticker"
import { PresenceDetail } from "@/components/presence/PresenceDetail"
import { SpecialistPresenceDetail } from "@/components/presence/SpecialistPresenceDetail"
import { StatusDot } from "@/components/StatusDot"
import { monogram } from "@/lib/format"
import { currentStep, presenceAnnouncement, presenceLine, type PresenceEntry, type SpecialistPresenceEntry } from "@/lib/presence"
import { cn } from "@/lib/utils"
import { ExpandPopover } from "@/shell/expand-popover"
import type { ActivationLocation } from "@/lib/api"
import type { ViewerAgent } from "@/shared/types"
import { shortActivationId } from "@/shared/specialists"

/** Below the `sm` breakpoint the panel is a bottom sheet (§3.10). */
function useNarrow(): boolean {
  const query = "(max-width: 639px)"
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = () => setNarrow(media.matches)
    media.addEventListener("change", update)
    return () => media.removeEventListener("change", update)
  }, [])
  return narrow
}

/** Minimum usable room above the mobile trigger before the bottom sheet takes over. */
const MIN_ATTACHED_ROOM = 180

function mobileRoomFits(trigger: HTMLButtonElement | null): boolean {
  if (!trigger) return false
  const rect = trigger.getBoundingClientRect()
  const viewport = window.visualViewport
  const top = viewport ? viewport.offsetTop : 0
  const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight
  if (rect.top < top || rect.bottom > bottom + 1) return false
  return rect.top - top >= MIN_ATTACHED_ROOM
}

function Mark({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "presence-mark flex size-5 shrink-0 items-center justify-center rounded-[var(--thread-radius-avatar)] bg-control font-mono text-[0.625rem] leading-none text-ink-muted",
        className,
      )}
    >
      {monogram(name)}
    </span>
  )
}

function Marks({ entries }: { entries: { agentId: string; name: string }[] }) {
  const shown = entries.slice(0, 3)
  const more = entries.length - shown.length
  return (
    <span className="flex shrink-0 items-center">
      {shown.map((entry, index) => (
        <Mark key={entry.agentId} name={entry.name} className={index ? "-ml-1" : undefined} />
      ))}
      {more > 0 ? <span className="ml-1.5 text-2xs text-ink-faint tabular-nums">+{more}</span> : null}
    </span>
  )
}

type View = { kind: "list" } | { kind: "detail"; agentId: string } | { kind: "specialist"; key: string }

/**
 * The working presence line (design §3): one fixed-height row above the composer, outside the
 * scroller, reserved even when nothing runs. It opens a panel (desktop) or a bottom sheet
 * (mobile) with the running agents and, one step further, one agent's live turn.
 *
 * Presence never sends a key to an agent (operator ruling, XTRM-1035): it only shows.
 */
export function PresenceLine({
  entries,
  specialists,
  location,
  onOpenActivation,
  session,
  host,
  onMessage,
  onOpenPane,
}: {
  entries: PresenceEntry[]
  specialists: SpecialistPresenceEntry[]
  location?: ActivationLocation
  onOpenActivation: (agent: ViewerAgent, activationId: string) => void
  session: string
  /** The host this line describes; passed through to the detail's identity row. */
  host?: string
  onMessage: (agent: ViewerAgent) => void
  onOpenPane: (agent: ViewerAgent) => void
}) {
  const narrow = useNarrow()
  const dock = useComposerDock()
  const panelId = useId()
  const lineRef = useRef<HTMLButtonElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const [open, setOpen] = useState(false)
  const [sheetMode, setSheetMode] = useState(false)
  const [panelGeometry, setPanelGeometry] = useState<{ active: boolean; height: number } | null>(null)
  const restoreFocus = useRef(false)
  const lineFocused = useRef(false)
  const [view, setView] = useState<View>({ kind: "list" })
  const [focusId, setFocusId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState("")
  const pushed = useRef(false)

  const line = useMemo(() => presenceLine(entries), [entries])
  const count = entries.length + specialists.length
  const optionIds = [...entries.map((entry) => entry.agentId), ...specialists.map((entry) => entry.key)]
  const attention = entries.some((entry) => entry.status === "attention") || specialists.some((entry) => entry.status === "attention")
  const countsLabel = [entries.length ? `${entries.length} ${entries.length === 1 ? "agent" : "agents"}` : null,
    specialists.length ? `${specialists.length} ${specialists.length === 1 ? "specialist" : "specialists"}` : null].filter(Boolean).join(" · ")
  const singleSpecialist = count === 1 ? specialists[0] : undefined
  const specialistSummary = singleSpecialist
    ? `${singleSpecialist.name}${singleSpecialist.status === "attention" ? " · needs you" : singleSpecialist.status === "quiet" ? " · quiet" : ""}`
    : `${countsLabel} active${attention ? " · needs attention" : ""}`
  const summaryText = specialists.length ? specialistSummary : line.text
  const marks = [...entries, ...specialists.map((entry) => ({ agentId: entry.key, name: entry.activation.specialist }))]

  // The last seen entry of each agent, so a detail stays readable after its turn settles.
  const lastSeen = useRef(new Map<string, PresenceEntry>())
  const lastSpecialist = useRef(new Map<string, SpecialistPresenceEntry>())
  const settledAt = useRef(new Map<string, number>())
  for (const entry of entries) {
    lastSeen.current.set(entry.agentId, entry)
    settledAt.current.delete(entry.agentId)
  }
  for (const entry of specialists) lastSpecialist.current.set(entry.key, entry)

  // Announce membership changes only (§3.9), never the ticking time.
  const previous = useRef<PresenceEntry[]>([])
  useEffect(() => {
    const words = presenceAnnouncement(previous.current, entries)
    previous.current = entries
    if (words) setAnnouncement(words)
  }, [entries])
  const previousSpecialists = useRef(new Map<string, string>())
  useEffect(() => {
    const next = new Map(specialists.map((entry) => [entry.key, entry.status]))
    const words = specialists.filter((entry) => !previousSpecialists.current.has(entry.key) || (entry.status === "attention" && previousSpecialists.current.get(entry.key) !== "attention")).map((entry) => `${entry.name} ${entry.status === "attention" ? "needs you" : "active"}`)
    previousSpecialists.current = next
    if (words.length) setAnnouncement(words.join(", "))
  }, [specialists])

  function closePanel(returnFocus = true) {
    const hideAnchor = count === 0
    setOpen(false)
    setView({ kind: "list" })
    if (pushed.current) {
      pushed.current = false
      window.history.back()
    }
    if (hideAnchor) {
      const active = document.activeElement
      if (
        returnFocus ||
        lineFocused.current ||
        (active && active.closest('[data-presence-dropup],[role="dialog"],[data-presence-line]'))
      ) {
        restoreFocus.current = true
      }
    } else if (returnFocus) {
      lineRef.current?.focus()
    }
  }

  // After the sheet's history entry is popped, run a follow-up action (Open pane pushes its own).
  function closeThen(action: () => void) {
    if (pushed.current) {
      pushed.current = false
      setOpen(false)
      setView({ kind: "list" })
      const after = () => {
        window.removeEventListener("popstate", after)
        action()
      }
      window.addEventListener("popstate", after)
      window.history.back()
      return
    }
    closePanel(false)
    action()
  }

  function openPanel() {
    if (!count) return
    if (narrow) setSheetMode(!mobileRoomFits(lineRef.current))
    else setSheetMode(false)
    setOpen(true)
    setView(!narrow && count === 1 && entries[0] ? { kind: "detail", agentId: entries[0].agentId } : { kind: "list" })
    setFocusId(optionIds[0] ?? null)
    if (narrow) {
      window.history.pushState({ presenceSheet: true }, "", window.location.href)
      pushed.current = true
    }
  }

  // The system back gesture closes the sheet.
  useEffect(() => {
    if (!open) return
    const onPop = () => {
      if (!pushed.current) return
      pushed.current = false
      const active = document.activeElement
      if (count === 0 && active && active.closest('[data-presence-dropup],[role="dialog"],[data-presence-line]')) restoreFocus.current = true
      setOpen(false)
      setView({ kind: "list" })
    }
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [open])

  // Escape closes from anywhere in the panel or sheet; Tab stays inside the sheet (aria-modal).
  function onLayerKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return
    if (event.key === "Escape") {
      event.preventDefault()
      closePanel()
      return
    }
    if (event.key !== "Tab" || !sheetMode) return
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'),
    ).filter((node) => node.offsetParent !== null)
    if (!focusable.length) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    } else if (!event.currentTarget.contains(document.activeElement)) {
      event.preventDefault()
      first.focus()
    }
  }

  // The desktop primitive owns outside dismissal; the mobile sheet retains its history entry.
  const previousNarrow = useRef(narrow)
  useEffect(() => {
    if (previousNarrow.current === narrow) return
    previousNarrow.current = narrow
    if (!narrow) setSheetMode(false)
    if (open) closePanel(false)
  }, [narrow, open])

  // Re-evaluate the mobile fallback when the visible keyboard or viewport geometry changes.
  useEffect(() => {
    if (!narrow || !open) return
    const update = () => {
      const next = !mobileRoomFits(lineRef.current)
      setSheetMode((previous) => (previous === next ? previous : next))
    }
    update()
    const trigger = lineRef.current
    const target = trigger?.closest("[data-composer-dock]") ?? trigger?.parentElement ?? null
    let observer: ResizeObserver | undefined
    if (target && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update)
      observer.observe(target)
    }
    window.addEventListener("resize", update)
    window.visualViewport?.addEventListener("resize", update)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", update)
      window.visualViewport?.removeEventListener("resize", update)
    }
  }, [narrow, open, sheetMode])

  // Nothing left to show: the panel closes, unless a detail is open on a turn that just settled.
  useEffect(() => {
    if (open && !count && view.kind === "list") {
      const active = document.activeElement
      if (active && active.closest('[data-presence-dropup],[role="dialog"],[data-presence-line]')) restoreFocus.current = true
      closePanel(false)
    }
  })

  // Roving focus inside the list; recover if the selected entry disappears during a poll.
  const focusedEntryExists = focusId !== null && optionIds.includes(focusId)
  const firstOption = optionIds[0] ?? null
  useLayoutEffect(() => {
    if (!open || view.kind !== "list") return
    const next = focusedEntryExists ? focusId : firstOption
    if (next !== focusId) setFocusId(next)
    if (next) rowRefs.current.get(next)?.focus()
  }, [open, view, focusId, focusedEntryExists, firstOption])

  const detailEntry =
    view.kind === "detail"
      ? (entries.find((entry) => entry.agentId === view.agentId) ?? lastSeen.current.get(view.agentId) ?? null)
      : null
  const detailSpecialist =
    view.kind === "specialist"
      ? (specialists.find((entry) => entry.key === view.key) ?? lastSpecialist.current.get(view.key) ?? null)
      : null
  const detailSettled =
    view.kind === "detail" && detailEntry && !entries.some((entry) => entry.agentId === view.agentId)
  if (detailSettled && !settledAt.current.has(view.agentId)) settledAt.current.set(view.agentId, Date.now())

  function onListKey(event: KeyboardEvent<HTMLDivElement>) {
    const ids = optionIds
    if (!ids.length) return
    const at = Math.max(0, ids.indexOf(focusId ?? ""))
    if (event.key === "ArrowDown") setFocusId(ids[Math.min(ids.length - 1, at + 1)])
    else if (event.key === "ArrowUp") setFocusId(ids[Math.max(0, at - 1)])
    else if (event.key === "Home") setFocusId(ids[0])
    else if (event.key === "End") setFocusId(ids[ids.length - 1])
    else if (event.key === "ArrowRight" && focusId) {
      const specialist = specialists.find((entry) => entry.key === focusId)
      if (specialist) setView({ kind: "specialist", key: specialist.key })
      else setView({ kind: "detail", agentId: focusId })
    }
    else if (event.key === "Escape") closePanel()
    else return
    event.preventDefault()
  }

  function onDetailKey(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement
    const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA"
    if (event.key === "Escape") closePanel()
    else if (!typing && (narrow || count > 1 || view.kind === "specialist" || (detailSettled && count > 0)) && (event.key === "ArrowLeft" || event.key === "Backspace")) backToList()
    else return
    event.preventDefault()
  }

  function backToList() {
    const id = view.kind === "detail" ? view.agentId : view.kind === "specialist" ? view.key : null
    setView({ kind: "list" })
    if (id && (view.kind === "specialist" ? specialists.some((entry) => entry.key === id) : entries.some((entry) => entry.agentId === id))) setFocusId(id)
    else setFocusId(optionIds[0] ?? null)
    if (!count) closePanel()
  }

  function showReply(entry: PresenceEntry) {
    const id = entry.turn ? `turn:${entry.turn.id}` : null
    closeThen(() => {
      if (!id) return
      const node = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
      node?.scrollIntoView({ block: "end", behavior: "smooth" })
    })
  }

  const list = (
    <div role="listbox" aria-label="Running agents" onKeyDown={onListKey} className="flex flex-col">
      {narrow ? <div className="flex items-center justify-between px-2 pt-0.5 pb-1">
        <span className="text-2xs text-ink-faint">
          Working · {count}
        </span>
        <button
          type="button"
          onClick={() => closePanel()}
          className="rounded-md px-1.5 py-0.5 text-2xs text-ink-faint hover:bg-hover hover:text-ink-muted"
        >
          Close
        </button>
      </div> : null}
      <div className={cn(narrow && "max-h-[calc(75dvh-3rem)] overflow-y-auto")}>
        {entries.map((entry) => {
          const step = entry.status === "quiet" ? null : currentStep(entry.turn)
          return (
            <button
              key={entry.agentId}
              ref={(node) => {
                if (node) rowRefs.current.set(entry.agentId, node)
                else rowRefs.current.delete(entry.agentId)
              }}
              type="button"
              role="option"
              aria-selected={entry.agentId === focusId}
              tabIndex={entry.agentId === focusId ? 0 : -1}
              title={entry.agent.name}
              onFocus={() => setFocusId(entry.agentId)}
              onClick={() => setView({ kind: "detail", agentId: entry.agentId })}
              className={cn(
                "presence-in flex w-full items-center gap-2 rounded-md px-2 text-left hover:bg-hover focus-visible:bg-pressed focus-visible:outline-none",
                narrow ? "min-h-11 py-1" : "h-8",
              )}
            >
              <StatusDot status={entry.status} />
              <Mark name={entry.name} className="ring-0" />
              <span className={cn("flex min-w-0 flex-1", narrow ? "flex-col" : "items-center gap-2")}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-xs text-ink">{entry.name}</span>
                  {entry.agent.role && !narrow ? (
                    <span className="shrink-0 text-2xs text-ink-faint">{entry.agent.role}</span>
                  ) : null}
                </span>
                <span className="min-w-0 truncate text-2xs text-ink-faint">
                  {entry.status === "attention"
                    ? `needs you · ${entry.note ?? "waiting"}`
                    : [narrow ? entry.agent.role : null, step].filter(Boolean).join(" · ")}
                </span>
              </span>
              <span className="shrink-0 text-2xs text-ink-faint tabular-nums">
                {entry.status === "quiet" ? (
                  (entry.note?.replace(/^no output for /, "quiet ") ?? "quiet")
                ) : entry.start ? (
                  <Elapsed start={entry.start} />
                ) : (
                  "Working…"
                )}
              </span>
              <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-ink-faint" />
            </button>
          )
        })}
        {specialists.map((entry) => (
          <button
            key={entry.key}
            ref={(node) => {
              if (node) rowRefs.current.set(entry.key, node)
              else rowRefs.current.delete(entry.key)
            }}
            type="button"
            role="option"
            aria-selected={entry.key === focusId}
            tabIndex={entry.key === focusId ? 0 : -1}
            data-presence-specialist=""
            data-presence-activation-id={entry.activation.id}
            aria-label={`${entry.dispatcher.name} › ${entry.activation.specialist} ${entry.activation.id} · ${entry.note}`}
            title={`${entry.dispatcher.name} › ${entry.activation.specialist} ${entry.activation.id} · ${entry.note}`}
            onFocus={() => setFocusId(entry.key)}
            onClick={() => setView({ kind: "specialist", key: entry.key })}
            className={cn("presence-in flex w-full items-center gap-2 rounded-md px-2 text-left hover:bg-hover focus-visible:bg-pressed focus-visible:outline-none", narrow ? "min-h-11 py-1" : "h-8")}
          >
            <StatusDot status={entry.status} />
            <Mark name={entry.activation.specialist} className="ring-0" />
            <span className="flex min-w-0 flex-1 items-baseline gap-1">
              <span className="min-w-0 truncate text-xs text-ink-muted">{entry.dispatcherLabel}</span>
              <ChevronRightIcon aria-hidden className="size-3 shrink-0 self-center text-ink-faint" />
              <span className="min-w-0 truncate text-xs font-medium text-ink">{entry.activation.specialist}</span>
              <span className="shrink-0 font-mono text-2xs text-ink-muted">{shortActivationId(entry.activation.id)}</span>
            </span>
            <span className="shrink-0 text-2xs text-ink-muted tabular-nums">
              {entry.status === "attention" ? "Needs you" : entry.status === "quiet" ? "Quiet" : entry.start ? <Elapsed start={entry.start} /> : "Active"}
            </span>
            <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-ink-faint" />
          </button>
        ))}
      </div>
    </div>
  )

  const body =
    view.kind === "specialist" && detailSpecialist ? (
      <SpecialistPresenceDetail
        key={detailSpecialist.key}
        entry={detailSpecialist}
        location={location}
        onBack={backToList}
        onOpen={() => closeThen(() => onOpenActivation(detailSpecialist.dispatcher, detailSpecialist.activation.id))}
        onKeyDown={onDetailKey}
      />
    ) : view.kind === "detail" && detailEntry ? (
      <PresenceDetail
        key={detailEntry.agentId}
        entry={detailEntry}
        compact={!narrow}
        showIdentity={narrow || count > 1 || Boolean(detailSettled && count > 0)}
        canGoBack={narrow || count > 1 || Boolean(detailSettled && count > 0)}
        settled={detailSettled ? { at: settledAt.current.get(view.agentId) ?? Date.now() } : null}
        session={session}
        host={host}
        onBack={backToList}
        onKeyDown={onDetailKey}
        onMessage={() => closeThen(() => onMessage(detailEntry.agent))}
        onOpenPane={() => closeThen(() => onOpenPane(detailEntry.agent))}
        onShowReply={() => showReply(detailEntry)}
      />
    ) : (
      list
    )

  const showSettledSummary = open && Boolean(detailSettled) && count === 0
  const compactSummary = open && !narrow && (count > 1 || view.kind === "list" || Boolean(detailSettled && count > 0))
  const needsAttention = [...entries, ...specialists].filter((entry) => entry.status === "attention").length
  const quietCount = [...entries, ...specialists].filter((entry) => entry.status === "quiet").length
  const workingCount = count - needsAttention - quietCount
  const showSummary = count > 0 || showSettledSummary
  const attached = !(narrow && sheetMode)
  useLayoutEffect(() => {
    if (!dock) return
    dock.setPresence({
      visible: showSummary,
      open: attached && showSummary && (open || Boolean(panelGeometry?.active)),
      extension: panelGeometry?.height ?? 0,
    })
  }, [dock, showSummary, attached, open, panelGeometry])
  useEffect(() => {
    if (!showSummary && restoreFocus.current) {
      restoreFocus.current = false
      lineFocused.current = false
      document.querySelector<HTMLTextAreaElement>("[data-composer-input]")?.focus()
    }
  })
  const wasVisible = useRef(showSummary)
  useLayoutEffect(() => {
    if (wasVisible.current && !showSummary && lineFocused.current) restoreFocus.current = true
    wasVisible.current = showSummary
  }, [showSummary])
  const summary = showSummary ? (
    <>
      <StatusDot status={showSettledSummary ? "waiting" : attention ? "attention" : (entries[0]?.status ?? specialists[0]?.status) === "quiet" && count === 1 ? "quiet" : "working"} />
      <Marks entries={showSettledSummary && detailEntry ? [detailEntry] : marks} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5 whitespace-nowrap text-xs">
        <span className="min-w-0 truncate text-ink-muted">
          {showSettledSummary ? `${detailEntry?.name} settled` : compactSummary && !singleSpecialist ? specialists.length ? countsLabel : `${count} active ${count === 1 ? "agent" : "agents"}` : specialists.length ? specialistSummary : (
            <>
              <span className="hidden sm:inline">{line.text}</span>
              <span className="sm:hidden">{line.short}</span>
            </>
          )}
        </span>
        {compactSummary && !singleSpecialist ? (
          <span className="min-w-0 truncate text-ink-muted">
            · {[workingCount ? `${workingCount} working` : null, quietCount ? `${quietCount} quiet` : null, needsAttention ? `${needsAttention} needs attention` : null].filter(Boolean).join(" · ")}
          </span>
        ) : (!open || narrow) && !specialists.length ? (
          line.step ? (
            <span className="min-w-0 truncate text-ink-faint"><span aria-hidden>· </span>{line.step}</span>
          ) : null
        ) : null}
        {singleSpecialist && singleSpecialist.status === "working" && singleSpecialist.start ? (
          <span className="shrink-0 text-ink-muted"><span aria-hidden>· </span><Elapsed start={singleSpecialist.start} /></span>
        ) : !specialists.length && line.since && !compactSummary ? (
          <span className="shrink-0 text-ink-muted"><span aria-hidden>· </span><Elapsed start={line.since} /></span>
        ) : (!open || narrow) && count === 1 && !specialists.length && !line.step && entries[0]?.status !== "quiet" && !attention ? (
          <span className="shrink-0 text-ink-faint">· Working…</span>
        ) : null}
      </span>
      <ChevronUpIcon aria-hidden className={cn("size-3.5 shrink-0 text-ink-faint transition-transform", open && "rotate-180")} />
    </>
  ) : null
  const triggerClassName = cn(
    "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left sm:h-7",
    showSummary ? "hover:bg-hover focus-visible:bg-hover focus-visible:outline-none" : "pointer-events-none",
  )

  return (
    <div data-presence-region="" className="relative w-full">
      {!showSummary ? null : narrow && sheetMode ? (
        <>
          {open ? (
            <div className="fixed inset-0 z-40">
              <div aria-hidden className="absolute inset-0 bg-deep/60" onClick={() => closePanel()} />
              <div
                id={panelId}
                role="dialog"
                aria-modal="true"
                aria-label="Running agents"
                onKeyDown={onLayerKey}
                className="absolute inset-x-0 bottom-0 flex max-h-[75dvh] flex-col rounded-t-[var(--thread-radius-popup)] bg-raised p-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] shadow-float"
              >
                {body}
              </div>
            </div>
          ) : null}
          <button
            ref={lineRef}
            type="button"
            data-presence-line=""
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            aria-disabled={!count || undefined}
            tabIndex={count ? 0 : -1}
            aria-label={count ? `${summaryText}. Show running agents` : undefined}
            onFocus={() => { lineFocused.current = true }}
            onBlur={() => { lineFocused.current = false }}
            onClick={() => (open ? closePanel() : openPanel())}
            className={triggerClassName}
          >
            {summary}
          </button>
        </>
      ) : (
        <ExpandPopover
          side="top"
          label={showSettledSummary ? "Settled agent activity" : count ? `${summaryText}. ${open ? "Hide" : "Show"} running agents` : "No running agents"}
          open={open}
          onOpenChange={(next, reason) => {
            if (next) openPanel()
            else closePanel(reason === "escape-key")
          }}
          triggerRef={lineRef}
          triggerProps={{
            "data-presence-line": "",
            "aria-disabled": !showSummary || undefined,
            tabIndex: showSummary ? 0 : -1,
            onFocus: () => { lineFocused.current = true },
            onBlur: () => { lineFocused.current = false },
          }}
          manageFinalFocus
          triggerClassName={triggerClassName}
          popupClassName={attached ? undefined : "presence-surface rounded-[var(--thread-radius-popup)] shadow-panel"}
          bodyClassName="p-1"
          maxHeight={view.kind === "list" ? (narrow ? 6 * 44 + 32 : 6 * 32 + 8) : undefined}
          maxViewportFraction={narrow ? 0.7 : 0.6}
          attached={attached}
          onPanelGeometry={attached ? setPanelGeometry : undefined}
          row={summary}
        >
          <div data-presence-dropup="" onKeyDown={onLayerKey}>{body}</div>
        </ExpandPopover>
      )}
      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>
    </div>
  )
}
