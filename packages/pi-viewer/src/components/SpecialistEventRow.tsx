import { useState, type ReactNode } from "react"

import { StatusDot } from "@/components/StatusDot"
import { DISCLOSURE } from "@/components/sidebar/geometry"
import { clock } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"
import type { AgentStatus } from "@/shared/types"
import {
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
 * sidebar's 14px disclosure slot, a 6px StatusDot, the app's text-xs/text-2xs tokens, one weight
 * (500 on the leading name), the runtime's verb, and the row's own time. It sits in the thread at
 * its own timestamp and never nests inside a turn (§5). Clicking it opens the activation.
 */

const TOKEN_CLASS: Record<SpecialistEventToken["role"], string> = {
  lead: "flex-none font-medium text-ink",
  name: "flex-none text-ink",
  work: "flex-none text-2xs text-ink-muted",
  verb: "flex-none text-ink-muted",
  arrow: "flex-none text-2xs text-ink-muted",
  to: "flex-none text-2xs text-ink-muted",
}

function Slot() {
  return <span className={cn("flex flex-none items-center justify-center", DISCLOSURE)} />
}

function Line({
  status,
  pulse,
  label,
  tokens,
  detail,
  at,
  leading,
  trailing,
  mark = true,
}: {
  status: AgentStatus
  pulse?: boolean
  label: string
  tokens: SpecialistEventToken[]
  detail?: string
  at: number
  leading?: ReactNode
  trailing?: ReactNode
  /** The row marker: a group's own line is not a row (its children are). */
  mark?: boolean
}) {
  return (
    <div
      className="group/ev flex min-h-6 items-center gap-1.5 rounded-md pr-1.5 pl-2.5 text-xs leading-4"
      data-specialist-row={mark ? "" : undefined}
    >
      {leading ?? <Slot />}
      <StatusDot status={status} label={label} pulse={pulse} decorative />
      {tokens.map((token, index) => (
        <span key={`${token.role}-${index}`} className={cn(TOKEN_CLASS[token.role], token.role === "lead" && "truncate")}>
          {token.text}
        </span>
      ))}
      {detail ? <span className="min-w-0 flex-1 truncate text-2xs text-ink-muted">{detail}</span> : <span className="flex-1" />}
      {trailing}
      <span className="ml-auto flex-none pl-2 text-2xs text-ink-muted tabular-nums">{clock(at)}</span>
    </div>
  )
}

export function SpecialistEventLine({ row, onOpen }: { row: Row; onOpen?: (row: Row) => void }) {
  const [open, setOpen] = useState(false)
  const body = specialistEventBody(row)
  const detail = specialistEventDetail(row)
  const expandable = specialistEventExpandable(row)
  const word = specialistEventWord(row)
  const tokens = specialistEventTokens(row)
  const openRow = onOpen ? () => onOpen(row) : undefined
  return (
    <div>
      <div
        className={cn("rounded-md", openRow && "cursor-pointer")}
        onClick={openRow}
        data-specialist-verb={row.verb}
        data-specialist-live={row.live ? "" : undefined}
      >
        <Line
          status={specialistEventStatus(row.verb)}
          pulse={row.live === true}
          label={word}
          tokens={tokens}
          detail={detail}
          at={row.at}
          leading={
            <span className={cn("flex flex-none items-center justify-center", DISCLOSURE)}>
              {expandable ? (
                <button
                  type="button"
                  aria-expanded={open}
                  aria-label={open ? `Hide ${row.verb} detail` : `Show ${row.verb} detail`}
                  onClick={(event) => {
                    event.stopPropagation()
                    setOpen((value) => !value)
                  }}
                  className="grid size-full cursor-pointer place-items-center rounded-sm text-ink-muted transition-colors hover:text-ink"
                >
                  <Icon name="chevronDown" size="micro" className={open ? "rotate-180 transition-transform" : "transition-transform"} />
                </button>
              ) : null}
            </span>
          }
        />
      </div>
      {open && body ? (
        <div className="mt-0.5 mb-1 ml-5 border-l-2 border-border pl-2.5 text-xs leading-4 whitespace-pre-wrap text-ink-muted">
          {body}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Consecutive standalone rows of one activation (§5): `pr-reviewer · 3 events`, opened in place.
 * The dispatcher's in-turn tool call is never folded here; it lives inside its turn.
 */
export function SpecialistEventGroup({ rows, onOpen }: { rows: Row[]; onOpen?: (row: Row) => void }) {
  const [open, setOpen] = useState(false)
  if (rows.length === 0) return null
  const first = rows[0]
  const last = rows[rows.length - 1]
  const label = `${rows.length} events`
  return (
    <div data-specialist-group="">
      <div className={cn("rounded-md", onOpen && "cursor-pointer")} onClick={() => setOpen((value) => !value)}>
        <Line
          status={specialistEventStatus(last.verb)}
          pulse={last.live === true}
          label={`${first.specialist}: ${label}, ${open ? "hide" : "show"}`}
          tokens={[
            { role: "lead", text: first.specialist },
            ...(first.work ? [{ role: "work" as const, text: first.work }] : []),
            ...(first.dispatcher
              ? [
                  { role: "arrow" as const, text: "→" },
                  { role: "to" as const, text: first.dispatcher },
                ]
              : []),
          ]}
          detail={label}
          at={last.at}
          mark={false}
          trailing={
            <button
              type="button"
              aria-expanded={open}
              aria-controls={`${first.id}-rows`}
              aria-label={open ? `Hide ${label}` : `Show ${label}`}
              onClick={(event) => {
                event.stopPropagation()
                setOpen((value) => !value)
              }}
              className="grid size-3 flex-none cursor-pointer place-items-center rounded-sm text-ink-faint transition-colors hover:text-ink"
            >
              <Icon name="chevronDown" size="micro" className={open ? "rotate-180 transition-transform" : "transition-transform"} />
            </button>
          }
        />
      </div>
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
