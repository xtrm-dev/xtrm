import { useEffect, useMemo } from "react"

import { TurnView, UserMessage } from "@/components/ChannelView"
import { EventBody } from "@/components/EventDetail"
import { ReferenceScope } from "@/components/ReferenceScope"
import { IntercomCard } from "@/components/IntercomCard"
import { MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport, useMessageScroller } from "@/components/ui/message-scroller"
import { channelTimeline } from "@/lib/thread"
import { activationBlocked, activationLive, activationStatus, shortActivationId } from "@/shared/specialists"
import type { ActivationPayload } from "@/shared/types"

function ActivationRows({ payload, raw }: { payload: ActivationPayload; raw: boolean }) {
  const { activation, events } = payload
  const live = activationLive(activation.phase)
  const { setWorking } = useMessageScroller()
  useEffect(() => setWorking(live), [live, setWorking])
  const timeline = useMemo(() => channelTimeline(events), [events])
  const state = activationStatus(activation)
  const identity = { name: activation.specialist, role: "Specialist", status: activationBlocked(activation.phase) ? "attention" as const : state.status, activationLabel: shortActivationId(activation.id) }
  if (raw) return events.map((event) => (
    <MessageScrollerItem key={event.id} messageId={event.id}><EventBody event={event} /></MessageScrollerItem>
  ))
  if (!timeline.length) return <p className="py-16 text-center text-xs text-ink-muted">No channel messages. All events contains the recorded entries.</p>
  return timeline.map((item) => (
    <MessageScrollerItem key={item.id} messageId={item.id}>
      {item.kind === "turn" ? (
        <TurnView turn={live || activationBlocked(activation.phase) ? item.turn : { ...item.turn, pending: false }}
          agent={undefined} transcriptIdentity={identity} session="" pinned />
      ) : item.kind === "user" ? (
        <UserMessage event={item.event} agentName={activation.specialist} recordedInput pinned joinsAbove={false} joinsBelow={false} />
      ) : item.kind === "intercom" ? (
        <ReferenceScope repository={item.event.intercom?.direction === "sent" ? payload.githubRepo : null}><IntercomCard event={item.event} /></ReferenceScope>
      ) : null}
    </MessageScrollerItem>
  ))
}

/** Both surfaces use the normal message envelope and scroller. Raw events remain available
 * for entries intentionally omitted from the Channel projection. No pane-target control is
 * passed into the shared rows; details resolve only against the activation payload. */
export function ActivationTranscript({ payload, raw, readKey }: { payload: ActivationPayload; raw: boolean; readKey: string }) {
  return (
    <div className="min-h-0 flex-1" data-testid="activation-transcript" data-view={raw ? "events" : "channel"}>
      <MessageScrollerProvider threadKey={`activation:${readKey}:${raw ? "events" : "channel"}`}>
        <MessageScroller>
          <MessageScrollerViewport>
            <MessageScrollerContent className="xtrm-lane-padded mx-auto w-full gap-5 px-3 pt-5 pb-8 sm:px-12">
              <ReferenceScope repository={payload.githubRepo}>
              {payload.events.length ? <ActivationRows payload={payload} raw={raw} /> : (
                <div className="py-16 text-center text-xs text-ink-muted">
                  {payload.activation.phase === "starting" ? "The activation has not written anything yet." : "No transcript entries to show."}
                </div>
              )}
              </ReferenceScope>
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton direction="end" />
        </MessageScroller>
      </MessageScrollerProvider>
    </div>
  )
}
