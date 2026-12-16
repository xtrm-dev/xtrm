import {
  ArchiveIcon,
  BrainIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  InfoIcon,
  SquareTerminalIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react"
import { memo, useMemo, useState } from "react"

import { CodeBlock } from "@/components/CodeBlock"
import { Shimmer } from "@/components/Shimmer"
import { useDetail } from "@/lib/details"
import { clock, duration } from "@/lib/format"
import { groupActivity, type FoldLine } from "@/lib/fold"
import type { ActivityItem, Turn } from "@/lib/thread"
import { Elapsed } from "@/lib/ticker"
import { cn } from "@/lib/utils"

function pretty(value: string | undefined): string {
  if (!value) return ""
  try {
    return JSON.stringify(JSON.parse(value), null, 2)
  } catch {
    return value
  }
}

function iconFor(item: ActivityItem) {
  if (item.isError) return CircleAlertIcon
  if (item.kind === "thinking") return BrainIcon
  if (item.kind === "bash") return SquareTerminalIcon
  if (item.kind === "notice") return InfoIcon
  if (item.kind === "compaction") return ArchiveIcon
  return WrenchIcon
}

export function ActivityRow({
  item,
  turn,
  session,
  expanded,
  onToggle,
}: {
  item: ActivityItem
  turn: Turn
  session: string
  expanded: boolean
  onToggle: () => void
}) {
  const call = useDetail(session, turn.agentId, item.call?.seq, expanded && Boolean(item.call), item.call?.chunkEnd)
  const result = useDetail(session, turn.agentId, item.result?.seq, expanded && Boolean(item.result), item.result?.chunkEnd)
  const event = useDetail(session, turn.agentId, item.event.seq, expanded && !item.call && !item.result, item.event.chunkEnd)
  const Icon = iconFor(item)

  // Activation transcripts already contain their own events. An empty session disables pane-detail
  // fetches; never resolve a specialist sequence against the dispatcher transcript.
  const callEvent = call.event ?? (!session ? item.call : undefined)
  const resultEvent = result.event ?? (!session ? item.result : undefined)
  const detailEvent = event.event ?? (!session ? item.event : undefined)
  const callPart = callEvent?.parts?.find((part) => part.toolCallId === item.toolCallId)
  const thought =
    item.kind === "thinking"
      ? (detailEvent?.parts?.[item.partIndex ?? -1]?.text ?? item.thought)
      : undefined
  const output = resultEvent?.output ?? detailEvent?.output
  const error = item.isError
  // The active call of a running turn: a tool or command with no result yet.
  const live = turn.pending && !item.result && (item.kind === "tool" || item.kind === "bash")

  return (
    <div className="group/row flex flex-col">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={error ? `${item.label} (tool call failed)` : undefined}
        className="flex min-h-6 min-w-0 items-center gap-1.5 rounded-sm px-0.5 text-left text-xs transition-colors hover:bg-hover"
      >
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center",
            error ? "text-danger" : "text-ink-muted",
          )}
        >
          <Icon className="size-3.5" />
        </span>
        <span className={cn("shrink-0 font-medium", error ? "text-danger" : "text-ink-muted")}>
          {live ? <Shimmer>{item.label}</Shimmer> : item.label}
        </span>
        <span className="min-w-0 truncate text-ink-muted">{item.summary || "—"}</span>
        {error ? <XIcon className="size-3 shrink-0 text-danger" /> : null}
        <span className="xtrm-meta ml-auto shrink-0 pl-2 text-xs tabular text-ink-muted">
          {clock(item.at)}
        </span>
        <ChevronRightIcon
          className={cn("size-3.5 shrink-0 text-ink-muted transition-transform", expanded && "rotate-90")}
        />
      </button>
      {expanded ? (
        <div className="mt-0.5 mb-1.5 ml-7 flex flex-col gap-2 rounded-md bg-inset/40 px-3 py-2">
          {item.kind === "thinking" ? (
            thought ? (
              <div className="scrollbar-thin max-h-64 overflow-auto whitespace-pre-wrap text-xs text-ink-muted">
                {thought}
              </div>
            ) : (
              <div className="text-2xs text-ink-muted">No content recorded.</div>
            )
          ) : null}

          {item.kind === "notice" || item.kind === "compaction" ? (
            <div className="scrollbar-thin max-h-80 overflow-auto whitespace-pre-wrap text-xs text-ink-muted">
              {detailEvent?.text ?? item.summary}
            </div>
          ) : null}

          {item.kind === "tool" ? (
            <>
              {call.loading || result.loading ? (
                <div className="text-2xs text-ink-muted">Loading…</div>
              ) : null}
              {callPart?.input ? <CodeBlock text={pretty(callPart.input)} /> : null}
              {output ? <CodeBlock text={output} tone={error ? "error" : "default"} /> : null}
              {!callPart?.input && !output ? (
                <div className="text-2xs text-ink-muted">No recorded input or output.</div>
              ) : null}
            </>
          ) : null}

          {item.kind === "bash" ? (
            <>
              {event.loading ? <div className="text-2xs text-ink-muted">Loading…</div> : null}
              {detailEvent?.input ? <CodeBlock text={detailEvent.input} /> : null}
              {output ? <CodeBlock text={output} tone={error ? "error" : "default"} /> : null}
            </>
          ) : null}

          {call.error || result.error || event.error ? (
            <div className="text-2xs text-danger">{call.error ?? result.error ?? event.error}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function GroupRow({
  group,
  open,
  onToggle,
  children,
}: {
  group: Extract<ReturnType<typeof groupActivity>[number], { kind: "group" }>
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex min-h-6 min-w-0 items-center gap-1.5 rounded-sm px-0.5 text-left text-xs transition-colors hover:bg-hover"
      >
        <span className="flex size-6 shrink-0 items-center justify-center text-ink-muted">
          <WrenchIcon className="size-3.5" />
        </span>
        <span className="min-w-0 truncate text-ink-muted">
          <span className="font-medium">{group.items.length} tool calls</span> · {group.summary}
        </span>
        {group.failed ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-danger">
            <span className="size-1.5 rounded-full bg-danger" />
            {group.failed} failed
          </span>
        ) : null}
        <ChevronRightIcon
          className={cn("ml-auto size-3.5 shrink-0 text-ink-muted transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? <div className="ml-3 flex flex-col">{children}</div> : null}
    </div>
  )
}

/** The fold line of one run: its own duration, its own tool count. */
function runLine(items: ActivityItem[], start: number, end: number): FoldLine {
  const tools = items.filter((item) => item.kind === "tool" || item.kind === "bash").length
  const failed = items.filter((item) => item.isError).length
  const span = Math.max(0, end - start)
  const label =
    span >= 1000 ? `Worked for ${duration(span)}` : `${items.length} ${items.length === 1 ? "step" : "steps"}`
  return { label, detail: tools ? `${tools} ${tools === 1 ? "tool" : "tools"}` : "", steps: items.length, tools, failed }
}

/**
 * One run of steps: the work between two pieces of narration, or the whole turn when the agent
 * never narrated. Rows live under a single fold line so a run stays one line at rest.
 */
export const ActivityRun = memo(function ActivityRun({
  turn,
  items,
  session,
  start,
  end,
  pending,
}: {
  turn: Turn
  items: ActivityItem[]
  session: string
  start: number
  end: number
  pending?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  const isPending = Boolean(pending && !turn.final)
  const rows = useMemo(() => groupActivity(items), [items])
  const label = useMemo(() => runLine(items, start, end), [items, start, end])

  if (items.length === 0) {
    if (!isPending) return null
    return (
      <div className="mt-0.5 flex items-center py-1 text-xs text-ink-muted">
        <Shimmer>
          Working for <Elapsed start={turn.start} />
        </Shimmer>
      </div>
    )
  }

  const line = label

  function toggle(key: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function renderRow(item: ActivityItem) {
    return (
      <ActivityRow
        key={item.key}
        item={item}
        turn={turn}
        session={session}
        expanded={expanded.has(item.key)}
        onToggle={() => toggle(item.key)}
      />
    )
  }

  return (
    <div className="mt-0.5 pb-0.5">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="group/trace flex min-h-6 w-full items-center gap-1.5 rounded-sm px-0.5 text-left text-xs text-ink-muted tabular transition-colors hover:text-ink"
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="truncate">
          {isPending ? <span className="viewer-fade">Working</span> : line.label}
          {line.detail ? ` · ${line.detail}` : ""}
        </span>
        {line.failed ? (
          <span className="flex shrink-0 items-center gap-1 text-danger">
            <span className="size-1.5 rounded-full bg-danger" />
            {line.failed} failed
          </span>
        ) : null}
      </button>

      {open ? (
        <div className="mt-1 flex flex-col">
          {rows.map((row) =>
            row.kind === "row" ? (
              renderRow(row.item)
            ) : (
              <GroupRow
                key={row.key}
                group={row}
                open={expanded.has(row.key)}
                onToggle={() => toggle(row.key)}
              >
                {row.items.map(renderRow)}
              </GroupRow>
            ),
          )}
        </div>
      ) : null}
    </div>
  )
})

/**
 * A whole turn's steps in one fold. Kept for the surfaces that show a settled turn out of its
 * body order (a stopped turn); the channel renders per-run blocks from `turnBlocks`.
 */
export const ActivityDisclosure = memo(function ActivityDisclosure({
  turn,
  session,
  pending,
}: {
  turn: Turn
  session: string
  pending?: boolean
}) {
  const items = turn.activity.filter((item) => item.kind !== "text")
  const start = items[0]?.at ?? turn.start
  const end = items[items.length - 1]?.at ?? turn.end
  return (
    <ActivityRun
      turn={turn}
      items={items}
      session={session}
      start={start}
      end={end}
      pending={pending}
    />
  )
})
