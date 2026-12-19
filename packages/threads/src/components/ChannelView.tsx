import type { InspectorRef } from "@/lib/inspector-overview"
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { Icon } from "@/shell/icon"
import { AgentMark } from "@/components/AgentMark"
import { ActivityRun } from "@/components/ActivityDisclosure"
import { EarlierTurns, UnreadableEarlier } from "@/components/EarlierTurns"
import { FoldToggle } from "@/components/FoldToggle"
import { SpecialistEventGroup, SpecialistEventLine } from "@/components/SpecialistEventRow"
import { ExternalSystemEvent } from "@/components/SystemEventRow"
import { IntercomCard } from "@/components/IntercomCard"
import { Markdown } from "@/components/Markdown"
import { AgentMessageHighlight } from "@/components/AgentMessageHighlight"
import { ReferenceScope } from "@/components/ReferenceScope"
import { indexIntercomAuthors } from "@/lib/intercom-author"
import { Shimmer } from "@/components/Shimmer"
import { RoleChip } from "@/components/RoleChip"
import { SkippedRecords } from "@/components/SkippedRecords"
import { StatusDot } from "@/components/StatusDot"
import { TranscriptMessageColumn, TranscriptMessageWrap } from "@/components/TranscriptMessageColumn"
import { CopyButton, ReplyButton, TranscriptMessageRail, TranscriptTimestamp } from "@/components/TranscriptMessageActions"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Message, MessageContent } from "@/components/ui/message"
import { StoppedTurn } from "@/components/presence/StoppedTurn"
import { MessageScrollerItem, useMessageScroller } from "@/components/ui/message-scroller"
import { DELIVERY_WORD, deliveryOfOptimistic, deliveryOfUser, latestReplyAt, type Delivery } from "@/lib/delivery"
import { dayKey, dayLabel, displayAgentName } from "@/lib/format"
import { Elapsed } from "@/lib/ticker"
import { splitPresence } from "@/lib/presence"
import type { ChannelItem, Turn } from "@/lib/thread"
import type { ThreadPayload } from "@/shared/types"
import { specialistIsMessage, type SpecialistEventRow } from "@/shared/specialist-events"
import { migrateLastSeen, newCount, newSinceIndex, saveLastSeen, shouldSaveLastSeen, unseenTimelineItems } from "@/lib/readstate"
import { turnBlocks } from "@/lib/fold"
import { cn } from "@/lib/utils"
import { agentInstanceKey } from "@/shared/agent-key"
import type { AgentStatus, ViewerAgent, ViewerEvent } from "@/shared/types"

export { ReplyButton } from "@/components/TranscriptMessageActions"

const DELIVERY_TITLE: Record<Delivery, string> = {
  queued: "Sending: the send request is in flight.",
  pending: "Queued: waiting for the current turn to finish.",
  typed: "Sent: the keys reached the pane. The prompt has not appeared in the transcript yet.",
  seen: "Seen: the prompt is in the agent's transcript.",
  answered: "Replied: the agent has replied since this prompt.",
  failed: "Not sent: the keys did not reach the pane.",
}

/**
 * The delivery state of the operator's newest message as a mark, not a word (operator, 2026-11-26):
 * a spinner while sending, one check when sent, two checks when seen, two accent checks when the agent
 * replied. The word stays as the accessible name and the tooltip. A failure keeps its reason as text
 * beside a danger mark, because the reason is what the operator needs to read.
 */
function DeliveryMark({ delivery, error }: { delivery: Delivery; error?: string }) {
  const title = DELIVERY_TITLE[delivery]
  if (delivery === "failed") {
    return (
      <span data-delivery="failed" role="status" title={error ?? title} className="transcript-delivery-failed">
        <span className="transcript-delivery-reason">{error ?? DELIVERY_WORD.failed}</span>
        <Icon name="circleX" size="text" className="shrink-0" />
      </span>
    )
  }
  const icon = delivery === "queued" || delivery === "pending" ? "loader" : delivery === "typed" ? "check" : "checkCheck"
  return (
    <span
      role="img"
      aria-label={DELIVERY_WORD[delivery]}
      title={title}
      data-delivery={delivery}
      className={cn("flex shrink-0 items-center", delivery === "answered" ? "text-accent-ink" : "text-ink-muted")}
    >
      <Icon
        name={icon}
        size="text"
        className={cn((delivery === "queued" || delivery === "pending") && "animate-spin motion-reduce:animate-none")}
      />
    </span>
  )
}

/** One neutral surface contains the sender, work runs, narration and settled reply.
 * The envelope owns its width; actions sit outside the surface. */
function AgentBubble({ children }: { children: ReactNode }) {
  return (
    <div
      data-agent-bubble=""
      className="transcript-message-surface flex w-full min-w-0 flex-col gap-2 rounded-[var(--thread-radius-agent)] bg-[var(--x-agent-bubble)]"
    >
      {children}
    </div>
  )
}

export const UserMessage = memo(function UserMessage({
  event,
  agentName,
  agentLabel,
  recordedInput = false,
  delivery,
  error,
  joinsAbove,
  joinsBelow,
  onDismiss,
}: {
  event: Pick<ViewerEvent, "text" | "at" | "summary">
  agentName: string
  agentLabel?: string
  recordedInput?: boolean
  delivery?: Delivery
  error?: string
  joinsAbove: boolean
  joinsBelow: boolean
  onDismiss?: () => void
}) {
  const body = event.text ?? event.summary
  const [expanded, setExpanded] = useState(false)
  // CSS clamps at eleven lines. Estimate from the text instead of measuring every bubble at mount:
  // the old getComputedStyle + scrollHeight pair forced one layout per operator message.
  const tall = body.length > 640 || body.split("\n").length > 12
  const folded = tall && !expanded

  return (
    <Message align="end" className="group/row">
      <MessageContent className="items-end">
        <TranscriptMessageColumn align="end" failed={delivery === "failed"}>
          <TranscriptMessageWrap>
            <Bubble variant="muted" align="end" className="w-full max-w-full">
              <BubbleContent
                data-fold-host="user"
                className={cn(
                  // The operator surface keeps its own contrasting ink in every theme.
                  "transcript-message-surface transcript-prose w-full rounded-[var(--thread-radius-operator)] border-0 bg-[var(--x-operator-bubble)]! py-3 whitespace-pre-wrap text-[var(--x-operator-ink)]!",
                  joinsAbove && "rounded-tr-sm",
                  joinsBelow && "rounded-br-sm",
                )}
              >
                <div data-transcript-recipient="" title={`To ${agentName}`} className="mb-1.5 flex min-w-0 items-center justify-end gap-1 text-xs leading-4 text-white/80">
                  {recordedInput ? <span className="mr-auto shrink-0 text-white/80">Recorded input</span> : null}
                  <span className="min-w-0 truncate">To {agentLabel ?? agentName}</span>
                </div>
                <div className={cn(folded && "xtrm-bubble-fold xtrm-fold-fade")}>
                  {body}
                </div>
                {tall ? (
                  // The fold control sits on the bubble's navy, so it takes the bubble's ink: --x-ink-muted is
                  // measured against the palette's surfaces, not this fixed fill.
                  <FoldToggle
                    className="mt-2 text-white/90! hover:text-white!"
                    expanded={expanded}
                    onToggle={() => setExpanded((value) => !value)}
                  />
                ) : null}
              </BubbleContent>
            </Bubble>
            <TranscriptTimestamp at={event.at} data-transcript-hover-time="" className="transcript-hover-time" />
          </TranscriptMessageWrap>
          <TranscriptMessageRail kind="user" persistent={delivery ? <DeliveryMark delivery={delivery} error={error} /> : null}>
            {delivery === "failed" && onDismiss ? (
              <button type="button" onClick={onDismiss} className="inline-flex size-[1.125rem] shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-hover hover:text-ink" aria-label="Dismiss failed message" title="Dismiss failed message"><Icon name="close" size="text" /></button>
            ) : null}
            {body ? <CopyButton text={body} label="Copy message" /> : null}
          </TranscriptMessageRail>
        </TranscriptMessageColumn>
      </MessageContent>
    </Message>
  )
})

export const TurnView = memo(function TurnView({
  turn,
  agent,
  agentLabel,
  transcriptIdentity,
  session,
  senderKey,
  onReply,
  onInspectReference,
}: {
  turn: Turn
  agent: ViewerAgent | undefined
  agentLabel?: string
  transcriptIdentity?: { name: string; role: string; status: AgentStatus; activationLabel: string }
  session: string
  senderKey?: string
  onReply?: (agent: ViewerAgent) => void
  onInspectReference?: (ref: InspectorRef) => void
}) {
  if (import.meta.env.DEV) {
    const w = window as Window & { __turnRenders?: number }
    w.__turnRenders = (w.__turnRenders ?? 0) + 1
  }
  const name = transcriptIdentity?.name ?? agent?.name ?? turn.agentName
  const role = transcriptIdentity?.role ?? agent?.role
  const status = transcriptIdentity?.status ?? agent?.status ?? "unknown"
  const finalText = turn.final?.text?.trim() ?? ""
  const at = turn.final?.at ?? turn.start
  const blocks = turnBlocks(turn)

  return (
    <div className="viewer-turn group/row flex flex-col gap-4" data-transcript-agent-key={senderKey}>
      <Message align="start" className="gap-3">
        <AgentMark name={name} role={role} sender="bubble" />
        <MessageContent>
          <TranscriptMessageColumn>
            <TranscriptMessageWrap>
              {/* The whole response, tools included, in one bubble (operator, 2026-12-15): the sender's
                  name, role and dot lead it (as a peer message's do), then narration, activity runs and the
                  settled reply share one column and one left edge. */}
              <AgentBubble>
                <div className="flex min-w-0 items-center gap-2">
                  <span data-transcript-sender="" title={name} className="min-w-0 truncate text-xs font-medium text-ink">{agentLabel ?? name}</span>
                  <RoleChip role={role} />
                  {transcriptIdentity ? <span className="min-w-0 truncate font-mono text-2xs text-ink-muted" title={transcriptIdentity.activationLabel}>{transcriptIdentity.activationLabel}</span> : null}
                  <StatusDot status={transcriptIdentity ? status : turn.final ? status : "working"} pulse={!transcriptIdentity || turn.pending} />
                  <TranscriptTimestamp at={at} data-transcript-header-time="" className="ml-auto shrink-0 text-2xs tabular text-ink-muted" />
                </div>

                {blocks.map((block) =>
                  block.kind === "prose" ? (
                    <Markdown key={block.key} text={block.text} onInspectReference={onInspectReference} />
                  ) : (
                    <ActivityRun
                      key={block.key}
                      turn={turn}
                      items={block.items}
                      session={session}
                      start={block.start}
                      end={block.end}
                      pending={turn.pending && !turn.final}
                    />
                  ),
                )}

                {turn.pending && !turn.final && blocks.length === 0 ? (
                  <div className="flex items-center py-1 text-xs text-ink-muted">
                    <Shimmer>
                      {transcriptIdentity && status === "attention" ? "Needs a reply" : <>Working{turn.start > 0 ? <> for <Elapsed start={turn.start} /></> : "…"}</>}
                    </Shimmer>
                  </div>
                ) : null}

                {transcriptIdentity && !turn.pending && !turn.final ? <div className="text-xs text-ink-muted">{turn.stopped ?? (turn.local ? "Recorded activity" : "No final reply recorded")}</div> : null}
                {turn.final ? (
                  finalText ? (
                    <Markdown text={finalText} onInspectReference={onInspectReference} />
                  ) : (
                    <div className="text-xs text-ink-muted">
                      {turn.final.stopReason === "error"
                        ? "The turn ended with an error."
                        : "The turn ended without a reply."}
                    </div>
                  )
                ) : null}
              </AgentBubble>
            </TranscriptMessageWrap>
            {turn.final || (transcriptIdentity && !turn.pending) ? (
              <TranscriptMessageRail kind="agent">
                {onReply ? <ReplyButton agent={agent} name={name} onReply={onReply} /> : null}
                {finalText ? <CopyButton text={finalText} label="Copy reply" /> : null}
              </TranscriptMessageRail>
            ) : null}
          </TranscriptMessageColumn>
        </MessageContent>
      </Message>
    </div>
  )
})

function DayDivider({ at }: { at: number }) {
  return (
    <div className="flex items-center justify-center">
      <span className="text-2xs tracking-wide text-ink-muted uppercase">{dayLabel(at)}</span>
    </div>
  )
}

function NewDivider({ count }: { count: number }) {
  return (
    <div className="flex items-center gap-3" role="separator" aria-label={`${count} new since you looked`}>
      <span className="h-px flex-1 bg-border" />
      <span className="text-2xs tracking-wide text-ink-muted uppercase tabular">
        New{count > 0 ? ` · ${count}` : ""}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  )
}

export function ChannelView({
  timeline,
  agents,
  session,
  readKey,
  legacyReadKeys = [],
  onDismissOptimistic,
  hasEarlier = false,
  earlierTurns = 0,
  earlierLoading = false,
  unreadableEarlier = false,
  skipped,
  onLoadEarlier,
  onReply,
  onOpenActivation,
  onInspectReference,
}: {
  /** Built once in App: the channel, inline cards, operator rows and optimistic rows. */
  timeline: ChannelItem[]
  agents: ViewerAgent[]
  session: string
  /** Stable identity of the scope, prefixed with the tmux server id. */
  readKey: string
  /** Pre-migration keys (server-less scope key, old session:agentIds key). */
  legacyReadKeys?: string[]
  onDismissOptimistic: (id: string) => void
  hasEarlier?: boolean
  earlierTurns?: number
  earlierLoading?: boolean
  /** The history ends at a record larger than the server's scan cap, not at the transcript's start. */
  unreadableEarlier?: boolean
  /** Records the server had to step over because no window can hold them. */
  skipped?: ThreadPayload["skipped"]
  onLoadEarlier?: () => void
  /** Aims the composer at an agent and focuses it (XTRM-1045). Absent: no Reply action. */
  onReply?: (agent: ViewerAgent) => void
  /** Opens a specialist activation read-only (docs/design/specialist-events.md §5). */
  onOpenActivation?: (paneId: string, activationId: string) => void
  onInspectReference?: (ref: InspectorRef) => void
}) {
  // Running turns live in the presence line above the composer (XTRM-1035): the thread shows
  // settled work, and a turn whose agent stopped shows as a stopped row.
  // Delivery reads the unsplit timeline (`channel`); rows render from the split one (`items`).
  const channel = timeline
  const [moreActivity, setMoreActivity] = useState(false)
  const hasSecondary = channel.some(item => item.kind === "system" && item.system.secondary)
  const items = useMemo(() => splitPresence(channel, agents).timeline.filter(item => moreActivity || item.kind !== "system" || !item.system.secondary), [channel, agents, moreActivity])
  const newest = useMemo(() => items.reduce((max, item) => Math.max(max, item.at), 0), [items])
  const byId = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents])
  const intercomAuthor = useMemo(() => indexIntercomAuthors(agents), [agents])
  // Display only the launcher prefix that is actually known. Keep full labels when short
  // names collide inside this channel; routing, replies and delivery retain the real identity.
  const agentLabels = useMemo(() => {
    const labels = agents.map((agent) => [agent, displayAgentName(agent.name, agent.repo, agent.provider)] as const)
    const counts = new Map<string, number>()
    for (const [, label] of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
    return new Map(labels.map(([agent, label]) => [agent.id, counts.get(label) === 1 ? label : agent.name]))
  }, [agents])
  const replyTimes = useMemo(() => latestReplyAt(channel), [channel])
  const openActivation = useMemo(
    () =>
      onOpenActivation
        ? (row: SpecialistEventRow) => onOpenActivation(row.paneId, row.activationId)
        : undefined,
    [onOpenActivation],
  )

  // The scroller glides smoothly only while an agent in this thread works.
  const { setWorking, reportNew, atBottom, ready } = useMessageScroller()
  const anyWorking = agents.some((agent) => agent.status === "working")
  useEffect(() => setWorking(anyWorking), [anyWorking, setWorking])

  // Rows that arrived while the reader was scrolled away from the end, for the scroll pill.
  // Only rows after the leave point count: a "Load earlier" prepend is older, not new.
  const seenIds = useRef<Set<string>>(new Set(items.map((item) => item.id)))
  const leftAt = useRef(newest)
  const wasAtBottom = useRef(atBottom)
  useEffect(() => {
    if (atBottom) {
      seenIds.current = new Set(items.map((item) => item.id))
      reportNew(0)
    } else {
      if (wasAtBottom.current) leftAt.current = newest
      reportNew(unseenTimelineItems(items, seenIds.current, leftAt.current, atBottom))
    }
    wasAtBottom.current = atBottom
  }, [atBottom, items, newest, reportNew])

  // "New since you looked": the baseline is the last-read time of this scope when it was opened.
  // It stays frozen for the visit, so the divider does not walk away while the reader reads.
  // Reading localStorage is a mount-path layout hazard; load it after the first paint.
  const [baseline, setBaseline] = useState<number | null>(null)
  const legacyKey = legacyReadKeys.join("|")
  useEffect(() => {
    setBaseline(migrateLastSeen(readKey, legacyReadKeys))
  }, [readKey, legacyKey])
  const dividerAt = baseline == null ? -1 : newSinceIndex(items, baseline)
  const unread = baseline == null ? 0 : newCount(items, baseline)
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    const onChange = () => setVisible(!document.hidden)
    document.addEventListener("visibilitychange", onChange)
    return () => document.removeEventListener("visibilitychange", onChange)
  }, [])
  useEffect(() => {
    // The scroll provider has applied (or given up on) the remembered position by now.
    if (shouldSaveLastSeen({ ready, atBottom, visible, newest })) saveLastSeen(readKey, newest)
  }, [ready, atBottom, visible, newest, readKey])

  // Rows that arrive after the first paint fade in; the rows present at mount never animate.
  const known = useRef<Set<string> | null>(null)
  const isFresh = (id: string) => known.current !== null && !known.current.has(id)
  useEffect(() => {
    if (!items.length) return
    known.current ??= new Set()
    for (const item of items) known.current.add(item.id)
  }, [items])

  if (!items.length) {
    return (
      <div className="flex flex-col items-center gap-2 py-24 text-center">
        <div className="text-sm text-ink-muted">No messages in this session yet.</div>
        <div className="text-xs text-ink-muted">Send a prompt below to start the thread.</div>
      </div>
    )
  }

  let lastDay = ""
  const isOperator = (index: number) =>
    index >= 0 && index < items.length && (items[index].kind === "user" || items[index].kind === "optimistic")
  // Lifecycle lines are one stack, not one card each: consecutive rows sit closer than turns.
  const isSpecialist = (index: number) => {
    const item = items[index]
    return item?.kind === "system" || item?.kind === "specialist-group" || (item?.kind === "specialist" && !specialistIsMessage(item.row))
  }

  return (
    <>
      <SkippedRecords skipped={skipped} />
      {unreadableEarlier ? <UnreadableEarlier /> : null}
      {hasEarlier && onLoadEarlier ? (
        <EarlierTurns count={earlierTurns} loading={earlierLoading} onLoad={onLoadEarlier} />
      ) : null}
      {hasSecondary ? <button type="button" className="mx-auto text-xs text-ink-muted hover:text-ink rounded-sm focus-visible:outline-2 focus-visible:outline-accent" aria-pressed={moreActivity} onClick={() => setMoreActivity(value => !value)}>{moreActivity ? "Less activity" : "More activity"}</button> : null}
      {items.map((item, index) => {
        const key = dayKey(item.at)
        const divider = key !== lastDay
        lastDay = key
        const joinsAbove = isOperator(index - 1) && !divider
        const joinsBelow = isOperator(index + 1)
        const stacked = isSpecialist(index) && isSpecialist(index - 1) && !divider
        // A received peer message belongs to its verified sender, never to the recording pane.
        const peerAuthor = item.kind === "intercom" ? intercomAuthor(item.event) : undefined
        const author = item.kind === "turn" ? byId.get(item.turn.agentId) : item.kind === "stopped" ? byId.get(item.agentId) : peerAuthor
        const senderKey = item.kind === "turn"
          ? (author ? `agent:${agentInstanceKey(author)}` : `name:${item.turn.agentName.trim().toLowerCase()}`)
          : item.kind === "intercom"
            ? (peerAuthor ? `agent:${agentInstanceKey(peerAuthor)}` : `name:${(item.event.intercom?.from ?? "").trim().toLowerCase()}`)
            : undefined
        return (
          <MessageScrollerItem
            key={item.id}
            messageId={item.id}
            className={cn("flex flex-col gap-5", stacked && "-mt-1.5", isFresh(item.id) && "xtrm-fade-in")}
          >
            {divider ? <DayDivider at={item.at} /> : null}
            {index === dividerAt ? <NewDivider count={unread} /> : null}
            <ReferenceScope repository={author?.githubRepo}>
              {item.kind === "turn" ? (
                <TurnView
                  turn={item.turn}
                  agent={byId.get(item.turn.agentId)}
                  agentLabel={agentLabels.get(item.turn.agentId)}
                  session={session}
                  senderKey={senderKey}
                  onReply={onReply}
                  onInspectReference={onInspectReference}
                />
              ) : item.kind === "stopped" ? (
                <StoppedTurn item={item} agent={byId.get(item.agentId)} session={session} />
              ) : item.kind === "user" ? (
                <UserMessage
                  event={item.event}
                  agentName={byId.get(item.agentId)?.name ?? item.agentName}
                  agentLabel={agentLabels.get(item.agentId)}
                  delivery={deliveryOfUser(item, replyTimes)}

                  joinsAbove={joinsAbove}
                  joinsBelow={joinsBelow}
                />
              ) : item.kind === "intercom" ? (
                <IntercomCard event={item.event} senderRole={peerAuthor?.role} sender={peerAuthor} senderKey={senderKey} onReply={onReply} onInspectReference={onInspectReference} />
              ) : item.kind === "specialist" ? (
                <SpecialistEventLine row={item.row} onOpen={openActivation} dispatcher={byId.get(item.row.paneId)} onReply={onReply} onInspectReference={onInspectReference} />
              ) : item.kind === "specialist-group" ? (
                <SpecialistEventGroup rows={item.rows} onOpen={openActivation} onInspectReference={onInspectReference} />
              ) : item.kind === "system" ? (
                <ExternalSystemEvent event={item.system} onInspect={onInspectReference} />
              ) : (
                <UserMessage
                  event={{ text: item.message.text, at: item.message.at, summary: item.message.text }}
                  agentName={item.message.agentName}
                  agentLabel={agentLabels.get(item.agentId)}
                  delivery={deliveryOfOptimistic(item.message.status)}
                  error={item.message.error}

                  joinsAbove={joinsAbove}
                  joinsBelow={joinsBelow}
                  onDismiss={() => onDismissOptimistic(item.message.id)}
                />
              )}
            </ReferenceScope>
          </MessageScrollerItem>
        )
      })}
      <AgentMessageHighlight scopeKey={readKey} />
    </>
  )
}

