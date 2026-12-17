import { useState } from "react"
import { ArrowRightIcon } from "lucide-react"

import { CopyButton, TranscriptMessageRail, TranscriptTimestamp } from "@/components/TranscriptMessageActions"
import { TranscriptMessageColumn, TranscriptMessageWrap } from "@/components/TranscriptMessageColumn"
import { AgentMark } from "@/components/AgentMark"
import { LineFold } from "@/components/LineFold"
import { StatusDot } from "@/components/StatusDot"
import { Message, MessageContent } from "@/components/ui/message"
import { fullDate, stamp } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"
import {
  specialistEventBody,
  specialistEventOpens,
  specialistEventStatus,
  specialistEventWord,
  specialistParties,
  shortActivationId,
  type SpecialistEventRow as Row,
  type SpecialistParties,
} from "@/shared/specialist-events"

/**
 * One specialist lifecycle event as an agent message (docs/design/specialist-events.md §4): the
 * agent turn's skeleton (24 px `AgentMark`, 12 px gap, `Message`/`MessageContent`) with the intercom
 * card's two-party header. A bubble appears only where the event records prose (`asked`,
 * `escalated`, `failed`); every other verb is a header and a meta row. The row sits in the thread at
 * its own timestamp and never nests inside a turn (§5).
 *
 * Two controls to one destination: the header's words open the activation read-only (§5) as a real
 * button, and so does the meta row, where the chevron lives (§4.1). Neither wraps the bubble, so the
 * fold toggle inside it is never a button inside a button. The 6 px dot is the row's only state mark.
 */

/** The lifecycle row is the specialist's message: the chip names the specialist wherever the arrow puts it. */
const SPECIALIST_ROLE = "Specialist"

const OPEN_CONTROL =
  "rounded-sm outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"

/**
 * The specialist's name in the app's chip, so the role word before it is the label and the name is the
 * subject it labels (operator, 2026-12-12). Same 16 px chip as `RoleChip`, in the ink tone: the name
 * must stay the brightest token on the line.
 */
function NameChip({ name }: { name: string }) {
  return (
    <span
      data-specialist-name=""
      data-transcript-sender=""
      title={`Specialist: ${name}`}
      className="inline-flex h-4 min-w-0 shrink items-center rounded-[4px] bg-control px-1.5 font-mono text-2xs font-semibold tracking-normal text-ink normal-case"
    >
      <span className="truncate">{name}</span>
    </span>
  )
}

/**
 * The header line (§4.1; reading order per the operator, 2026-12-12): the role word, the specialist's
 * name in the chip, the state dot, its `act:` id — then the arrow and the dispatcher. The id sits on
 * the party it identifies, never at the far end of the line.
 */
function Header({ row, parties, showTime = false }: { row: Row; parties: SpecialistParties; showTime?: boolean }) {
  return (
    <span data-specialist-header="" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
      <span data-specialist-role="" className="flex h-6 shrink-0 items-center text-ink-muted">
        {SPECIALIST_ROLE}
      </span>
      <NameChip name={parties.lead} />
      <StatusDot status={specialistEventStatus(row.verb)} label={specialistEventWord(row)} pulse={row.live === true} />
      <span className="shrink-0 font-mono text-2xs text-ink-faint" title={row.activationId}>
        {shortActivationId(row.activationId)}
      </span>
      {parties.to ? (
        <>
          <ArrowRightIcon className="size-3 shrink-0 self-center text-ink-muted" aria-hidden />
          <span className="min-w-0 truncate text-ink-muted">{parties.to}</span>
        </>
      ) : null}
      {showTime ? <TranscriptTimestamp at={row.at} data-transcript-header-time="" className="ml-auto shrink-0 text-2xs tabular text-ink-muted" /> : null}
    </span>
  )
}

/** The bubble: the event's own words, at the radius and size the app's messages render (§4.1). */
function Body({ row }: { row: Row }) {
  const text = specialistEventBody(row)
  if (!text) return null
  return (
    <TranscriptMessageColumn>
      <TranscriptMessageWrap className="transcript-specialist-wrap">
        <div
          data-specialist-bubble=""
          className={cn(
            "w-full min-w-0 rounded-lg bg-[var(--x-agent-bubble)] px-3 py-2.5 transcript-prose wrap-break-word whitespace-pre-wrap",
            row.verb === "failed" ? "text-danger" : "text-read",
          )}
        >
          <LineFold revision={row.id}>{text}</LineFold>
        </div>
      </TranscriptMessageWrap>
      <TranscriptMessageRail kind="specialist"><CopyButton text={text} label="Copy specialist message" /></TranscriptMessageRail>
    </TranscriptMessageColumn>
  )
}

/** Lifecycle verb/work and the activation control remain reading metadata. Prose rows put time in the header. */
function Meta({ row, opens, onActivate, showTime = true }: { row: Row; opens: boolean; onActivate?: () => void; showTime?: boolean }) {
  const content = (
    <>
      {showTime ? <>
      <span className="shrink-0" title={fullDate(row.at)}>
        {stamp(row.at)}
      </span>
      <span className="shrink-0 text-border-strong">·</span>
      </> : null}
      <span className="shrink-0">{specialistEventWord(row)}</span>
      {row.work ? <span className="shrink-0 font-mono text-[11px]">{row.work}</span> : null}
      {opens ? <Icon name="chevronRight" size="micro" className="shrink-0 text-ink-faint" /> : null}
    </>
  )
  const className = cn("xtrm-meta flex min-w-0 items-center gap-1.5 text-left text-xs tabular whitespace-nowrap text-ink-muted", specialistEventBody(row) && "px-3")
  if (!onActivate) return <div data-specialist-meta="" className={className}>{content}</div>
  return (
    <button
      type="button"
      data-specialist-meta=""
      aria-label={`${specialistEventWord(row)} ${row.specialist} ${shortActivationId(row.activationId)}`}
      onClick={onActivate}
      title="Open the activation"
      className={cn(OPEN_CONTROL, className)}
    >
      {content}
    </button>
  )
}

/**
 * One lifecycle event. Standalone it is the agent message; inside a fold (`compact`) it drops the
 * tile and the header — the group already carries both — and indents under the group's content, so
 * an opened fold reads as that activation's events, not as five more rows saying the same thing.
 */
export function SpecialistEventLine({
  row,
  onOpen,
  compact = false,
}: {
  row: Row
  onOpen?: (row: Row) => void
  compact?: boolean
}) {
  const parties = specialistParties(row)
  const activate = onOpen ? () => onOpen(row) : undefined
  const column = (
    <MessageContent className={cn("items-start gap-1.5", compact && "pl-9")}>
      {compact ? null : activate ? (
        <button
          type="button"
          aria-label={`Open ${row.specialist} ${shortActivationId(row.activationId)}`}
          onClick={activate}
          title="Open the activation"
          className={cn(OPEN_CONTROL, "min-w-0 max-w-full text-left")}
        >
          <Header row={row} parties={parties} showTime={Boolean(specialistEventBody(row))} />
        </button>
      ) : (
        <Header row={row} parties={parties} />
      )}
      <Body row={row} />
      <Meta row={row} opens={specialistEventOpens(row)} onActivate={activate} showTime={compact || !specialistEventBody(row)} />
    </MessageContent>
  )
  return (
    <div
      data-specialist-verb={row.verb}
      data-specialist-compact={compact ? "" : undefined}
      data-specialist-live={row.live ? "" : undefined}
    >
      {compact ? (
        column
      ) : (
        <Message align="start" className="gap-3" data-specialist-row="">
          <AgentMark name={row.specialist} />
          {column}
        </Message>
      )}
    </div>
  )
}

/**
 * Consecutive standalone rows of one activation (§5): the same agent message with `N events` in the
 * verb's place, opened in place. The dispatcher's in-turn tool call is never folded here; it lives
 * inside its turn.
 */
export function SpecialistEventGroup({ rows, onOpen }: { rows: Row[]; onOpen?: (row: Row) => void }) {
  const [open, setOpen] = useState(false)
  if (rows.length === 0) return null
  const first = rows[0]
  const last = rows[rows.length - 1]
  const parties = specialistParties(first)
  const label = `${rows.length} events`
  const controls = `${first.id}-rows`
  return (
    <div data-specialist-group="">
      <Message align="start" className="gap-3">
        <AgentMark name={first.specialist} />
        <MessageContent className="items-start gap-1.5">
          <Header row={last} parties={parties} />
          <button
            type="button"
            data-specialist-meta=""
            aria-expanded={open}
            aria-controls={controls}
            aria-label={open ? `Hide ${first.specialist} ${label}` : `Show ${first.specialist} ${label}`}
            onClick={() => setOpen((value) => !value)}
            className={cn(
              OPEN_CONTROL,
              "xtrm-meta flex min-w-0 items-center gap-1.5 text-left text-xs tabular whitespace-nowrap text-ink-muted",
            )}
          >
            <span className="shrink-0" title={fullDate(last.at)}>
              {stamp(last.at)}
            </span>
            <span className="shrink-0 text-border-strong">·</span>
            <span className="shrink-0">{label}</span>
            {first.work ? <span className="shrink-0 font-mono text-[11px]">{first.work}</span> : null}
            <Icon name={open ? "chevronDown" : "chevronRight"} size="micro" className="shrink-0 text-ink-faint" />
          </button>
        </MessageContent>
      </Message>
      {open ? (
        <div id={controls} className="mt-2 flex flex-col gap-2">
          {rows.map((row) => (
            <SpecialistEventLine key={row.id} row={row} onOpen={onOpen} compact />
          ))}
        </div>
      ) : null}
    </div>
  )
}
