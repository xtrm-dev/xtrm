import { useState, type ReactNode } from "react"

import { StatusDot } from "@/components/StatusDot"
import { DISCLOSURE } from "@/components/sidebar/geometry"
import { clock } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"
import type { AgentStatus } from "@/shared/types"
import {
  groupTokens,
  specialistEventBody,
  specialistEventDetail,
  specialistEventExpandable,
  specialistEventStatus,
  specialistEventTokens,
  specialistEventWord,
  type SpecialistEventRow as Row,
  type SpecialistEventToken,
} from "@/shared/specialist-events"

/**
 * One specialist lifecycle line (docs/design/specialist-events.md §4). A line, not a card: the
 * sidebar's 14px disclosure slot holding the app's 6px StatusDot, the app's text-xs/text-2xs
 * tokens, one weight (500 on the leading name), the runtime's verb, and the row's own time. It
 * sits in the thread at its own timestamp and never nests inside a turn (§5).
 *
 * Two controls, one purpose each: a row's words open the activation read-only (§5) as a real
 * button, so the row is reachable from the keyboard, and the body chevron sits at the end where
 * §4.1's anatomy puts it. A folded group has nothing to activate: its words and chevron are one
 * toggle. The dot is decorative and lives inside the slot.
 */

const TOKEN_CLASS: Record<SpecialistEventToken["role"], string> = {
  lead: "flex-none font-medium text-ink",
  name: "flex-none text-ink",
  work: "flex-none text-2xs text-ink-muted",
  verb: "flex-none text-ink-muted",
  arrow: "flex-none text-2xs text-ink-muted",
  to: "flex-none text-2xs text-ink-muted",
}

const CONTROL =
  "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"

/** The words of a row: the tokens, then the detail or the space that keeps the time right. */
function Words({ tokens, detail }: { tokens: SpecialistEventToken[]; detail?: string }) {
  return (
    <>
      {tokens.map((token, index) => (
        <span key={`${token.role}-${index}`} className={cn(TOKEN_CLASS[token.role], token.role === "lead" && "truncate")}>
          {token.text}
        </span>
      ))}
      {detail ? (
        <span className="min-w-0 flex-1 truncate text-2xs text-ink-muted">{detail}</span>
      ) : (
        <span className="flex-1" />
      )}
    </>
  )
}

function Chevron({ open }: { open: boolean }) {
  return <Icon name="chevronDown" size="micro" className={open ? "rotate-180 transition-transform" : "transition-transform"} />
}

function Line({
  status,
  pulse,
  label,
  tokens,
  detail,
  at,
  onActivate,
  toggle,
  trailing,
  mark = true,
}: {
  status: AgentStatus
  pulse?: boolean
  label: string
  tokens: SpecialistEventToken[]
  detail?: string
  at: number
  /** The row's words open its activation, read-only: a control, not a bare div. */
  onActivate?: () => void
  /** A folded group's words and chevron toggle its rows in place. */
  toggle?: { open: boolean; onToggle: () => void; controls: string; label: string }
  trailing?: ReactNode
  /** The row marker: a group's own line is not a row (its children are). */
  mark?: boolean
}) {
  return (
    <div
      className="group/ev flex min-h-6 items-center gap-1.5 rounded-md pr-1.5 pl-2.5 text-xs leading-4"
      data-specialist-row={mark ? "" : undefined}
    >
      <span className={cn("flex flex-none items-center justify-center", DISCLOSURE)} data-specialist-slot="">
        <StatusDot status={status} label={label} pulse={pulse} decorative />
      </span>
      {toggle ? (
        <button
          type="button"
          aria-expanded={toggle.open}
          aria-controls={toggle.controls}
          aria-label={toggle.open ? `Hide ${toggle.label}` : `Show ${toggle.label}`}
          onClick={toggle.onToggle}
          className={cn(CONTROL, "justify-start")}
        >
          <Words tokens={tokens} detail={detail} />
          <Chevron open={toggle.open} />
        </button>
      ) : onActivate ? (
        <button type="button" onClick={onActivate} title="Open the activation" className={CONTROL}>
          <Words tokens={tokens} detail={detail} />
        </button>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <Words tokens={tokens} detail={detail} />
        </span>
      )}
      <span className="flex-none pl-2 text-2xs text-ink-muted tabular-nums">{clock(at)}</span>
      {trailing}
    </div>
  )
}

export function SpecialistEventLine({ row, onOpen }: { row: Row; onOpen?: (row: Row) => void }) {
  const [open, setOpen] = useState(false)
  const body = specialistEventBody(row)
  const expandable = specialistEventExpandable(row)
  return (
    <div data-specialist-verb={row.verb} data-specialist-live={row.live ? "" : undefined}>
      <Line
        status={specialistEventStatus(row.verb)}
        pulse={row.live === true}
        label={specialistEventWord(row)}
        tokens={specialistEventTokens(row)}
        detail={specialistEventDetail(row)}
        at={row.at}
        onActivate={onOpen ? () => onOpen(row) : undefined}
        trailing={
          expandable ? (
            <button
              type="button"
              aria-expanded={open}
              aria-label={open ? `Hide ${row.verb} detail` : `Show ${row.verb} detail`}
              onClick={() => setOpen((value) => !value)}
              className="grid size-3 flex-none cursor-pointer place-items-center rounded-sm text-ink-faint transition-colors hover:text-ink"
            >
              <Chevron open={open} />
            </button>
          ) : null
        }
      />
      {open && body ? (
        <div className="mt-0.5 mb-1 ml-5 border-l-2 border-border pl-2.5 text-xs leading-4 whitespace-pre-wrap text-ink-muted">
          {body}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Consecutive standalone rows of one activation (§5): `pr-reviewer XTRM-1190 → corefix 2 events`,
 * opened in place. The fold's grammar is the shared one, specialist-first without a verb
 * (`groupTokens`); it has nothing to activate, so its one control is the toggle. The dispatcher's
 * in-turn tool call is never folded here; it lives inside its turn.
 */
export function SpecialistEventGroup({ rows, onOpen }: { rows: Row[]; onOpen?: (row: Row) => void }) {
  const [open, setOpen] = useState(false)
  if (rows.length === 0) return null
  const first = rows[0]
  const last = rows[rows.length - 1]
  const label = `${rows.length} events`
  return (
    <div data-specialist-group="">
      <Line
        status={specialistEventStatus(last.verb)}
        pulse={last.live === true}
        label={`${first.specialist}: ${label}`}
        tokens={groupTokens(first)}
        detail={label}
        at={last.at}
        mark={false}
        toggle={{ open, onToggle: () => setOpen((value) => !value), controls: `${first.id}-rows`, label }}
      />
      {open ? (
        <div id={`${first.id}-rows`} className="flex flex-col">
          {rows.map((row) => (
            <SpecialistEventLine key={row.id} row={row} onOpen={onOpen} />
          ))}
        </div>
      ) : null}
    </div>
  )
}
