import { createHash } from "node:crypto"
import type { IntercomMeta, ViewerEvent } from "../src/shared/types.ts"
import { peerLabel, resolvePeer } from "./peers.ts"

type Raw = Record<string, unknown>

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function oneLine(value: string, limit = 140): string {
  const line = value.replace(/\s+/g, " ").trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (!isRecord(part)) return ""
      return part.type === "text" && typeof part.text === "string" ? part.text : ""
    })
    .filter(Boolean)
    .join("\n")
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const match of source.matchAll(/([A-Za-z][\w-]*)\s*=\s*"([^"]*)"/g)) {
    attrs[match[1]] = match[2]
  }
  return attrs
}

function detailsOf(entry: Raw): {
  messageId?: string
  fromName?: string
  fromId?: string
  expectsReply?: boolean
  fallbackBody?: string
} {
  const details = isRecord(entry.details) ? entry.details : null
  if (!details) return {}
  const from = isRecord(details.from) ? details.from : null
  const message = isRecord(details.message) ? details.message : null
  const content = message && isRecord(message.content) ? message.content : null
  return {
    messageId:
      asString(details.messageId) ??
      (message ? asString(message.id) : undefined) ??
      (message ? asString(message.messageId) : undefined),
    fromName: from ? asString(from.name) : asString(details.from),
    fromId: from ? asString(from.id) : undefined,
    expectsReply:
      details.expectsReply === true ||
      (message ? message.expectsReply === true : false),
    fallbackBody: content ? asString(content.text) : undefined,
  }
}

function receivedMeta(input: {
  fromName?: string
  fromId?: string
  to: string
  body: string
  summary?: string
  messageId?: string
  expectsReply?: boolean
  delivery?: string
  legacy?: boolean
}): IntercomMeta {
  const from = input.fromName?.trim() || peerLabel(input.fromId) || input.fromId || "peer"
  const peer = resolvePeer(input.fromId)
  return {
    direction: "received",
    from,
    to: input.to,
    fromId: input.fromId,
    messageId: input.messageId,
    expectsReply: input.expectsReply || undefined,
    summary: input.summary?.trim() || oneLine(input.body),
    body: input.body,
    runtime: peer?.runtime,
    delivery: input.delivery ?? "received",
    legacy: input.legacy || undefined,
  }
}

/**
 * Claude Code wraps peer messages as an envelope tag, optionally behind the "Another Claude
 * session sent a message:" line and always followed by a harness note that is not part of the
 * message. Three tags exist in the transcripts: cross-session (Pi and Claude), and Claude
 * Code's team/subagent envelopes `teammate-message` (teammate_id) and `agent-message` (from).
 */
const PEER_ENVELOPE_START = /^\s*(?:Another Claude session sent a message:\s*)?<(cross-session-message|teammate-message|agent-message)\b/
const PEER_ENVELOPE_BLOCKS = /<(cross-session-message|teammate-message|agent-message)\b([^>]*)>([\s\S]*?)<\/\1>/g

/** The JSON payload Claude Code puts in a teammate-message body (an idle notification). */
function jsonObject(text: string): Raw | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{")) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * A teammate message shows its teammate_id as the sender. An idle_notification payload is a
 * message whose result is the body; showing the payload's JSON would leak the transport.
 */
function teammateMeta(attrs: Record<string, string>, body: string, agent: { name: string }): IntercomMeta {
  const payload = jsonObject(body)
  const idle = payload !== null && asString(payload.type) === "idle_notification"
  const result = idle ? (asString(payload.result) ?? asString(payload.summary)) : undefined
  return receivedMeta({
    fromName: attrs.teammate_id ?? (idle ? asString(payload.from) : undefined),
    to: agent.name,
    body: result ?? body,
    summary: attrs.summary ?? (idle ? asString(payload.summary) : undefined),
    messageId: attrs["message-id"] ?? attrs.message_id,
  })
}

const REPORT_FRAME = /The report follows:\s*\n/

/**
 * A subagent hand-back carries the harness frame before the report and indents every report
 * line. The frame is not the subagent's words: the card body is the report itself.
 */
function agentReport(raw: string): string {
  const frame = REPORT_FRAME.exec(raw)
  if (!frame) return raw
  const body = raw.slice(frame.index + frame[0].length)
  const lines = body.split("\n").map((line) => (line.startsWith("  ") ? line.slice(2) : line))
  return lines.join("\n").trim() || raw
}

function parseEnvelopes(text: string, entry: Raw, agent: { name: string }): IntercomMeta[] {
  if (!PEER_ENVELOPE_START.test(text)) return []
  const details = detailsOf(entry)
  const out: IntercomMeta[] = []
  for (const match of text.matchAll(PEER_ENVELOPE_BLOCKS)) {
    const tag = match[1]
    const attrs = parseAttrs(match[2] ?? "")
    const raw = (match[3] ?? "").trim()
    if (tag === "teammate-message") {
      out.push(teammateMeta(attrs, raw, agent))
      continue
    }
    if (tag === "agent-message") {
      out.push(
        receivedMeta({
          fromName: attrs.from ?? details.fromName,
          to: agent.name,
          body: agentReport(raw),
        }),
      )
      continue
    }
    // cross-session-message (Pi and Claude)
    const body = decodeEntities(raw)
    out.push(
      receivedMeta({
        fromName: attrs["from-name"] ?? details.fromName,
        fromId: attrs.from ?? details.fromId,
        to: agent.name,
        body: body || details.fallbackBody || "",
        messageId: attrs["message-id"] ?? details.messageId,
        expectsReply:
          attrs["expects-reply"] === "true" ||
          attrs["expects_reply"] === "true" ||
          details.expectsReply,
      }),
    )
  }
  return out
}

/** Envelopes first, then the legacy header; a record may carry several peer messages. */
function peerMessages(text: string, entry: Raw, agent: { name: string }): IntercomMeta[] {
  const envelopes = parseEnvelopes(text, entry, agent)
  if (envelopes.length) return envelopes
  const legacy = parseLegacyHeader(text, entry, agent)
  return legacy ? [legacy] : []
}

function parseLegacyHeader(text: string, entry: Raw, agent: { name: string }): IntercomMeta | null {
  const lines = text.trimStart().split("\n")
  const header = lines[0]?.trim() ?? ""
  const headerMatch = /^\*\*From ([^*]+)\*\*(?: \(([^)]*)\))?/.exec(header)
  if (!headerMatch) return null

  const metaIndex = lines.findIndex((line) => /^_id\s+/.test(line.trim()))
  if (metaIndex === -1) return null
  const metaLine = lines[metaIndex]
  const body = lines
    .slice(metaIndex + 1)
    .join("\n")
    .trim()
  const details = detailsOf(entry)
  const delivered = /broker delivered ([^·\n]+)/.exec(metaLine)?.[1]?.trim()
  const received = /receiver received ([^·\n]+)/.exec(metaLine)?.[1]?.trim()
  const injected = /injected ([^·\n]+)/.exec(metaLine)?.[1]?.trim()
  const delivery = injected ? `injected ${injected}` : received ? `received ${received}` : delivered ? `delivered ${delivered}` : "received"

  return receivedMeta({
    fromName: details.fromName ?? headerMatch[1].trim(),
    fromId: details.fromId,
    to: agent.name,
    body: body || details.fallbackBody || "",
    messageId: details.messageId ?? /_id\s+([0-9a-f-]{8,})/i.exec(metaLine)?.[1],
    expectsReply: details.expectsReply,
    delivery,
    legacy: true,
  })
}

function sentMeta(input: {
  toRaw?: string
  body: string
  messageId?: string
  toolCallId?: string
  expectsReply?: boolean
  summary?: string
  agentName: string
}): IntercomMeta {
  const peer = resolvePeer(input.toRaw)
  const to = peerLabel(input.toRaw) ?? input.toRaw ?? "peer"
  return {
    direction: "sent",
    from: input.agentName,
    to,
    fromId: undefined,
    toId: input.toRaw,
    messageId: input.messageId,
    toolCallId: input.toolCallId,
    expectsReply: input.expectsReply || undefined,
    summary: input.summary?.trim() || oneLine(input.body),
    body: input.body,
    runtime: peer?.runtime,
    delivery: "sent",
  }
}

function intercomCall(
  name: string,
  args: Raw,
  agent: { name: string },
  toolCallId?: string,
): IntercomMeta | null {
  if (name === "SendMessage") {
    const body = asString(args.message)
    if (!body) return null
    return sentMeta({
      toRaw: asString(args.to),
      body,
      messageId: asString(args.messageId),
      toolCallId,
      expectsReply: args.expect_reply === true || args.expects_reply === true,
      summary: asString(args.summary),
      agentName: agent.name,
    })
  }
  if (name !== "intercom") return null
  const action = asString(args.action)
  if (action !== "send" && action !== "reply") return null
  const body = asString(args.message)
  if (!body) return null
  return sentMeta({
    toRaw:
      asString(args.to) ??
      asString(args.recipient) ??
      asString(args.target) ??
      asString(args.name),
    body,
    messageId: asString(args.messageId),
    toolCallId,
    expectsReply: args.expectsReply === true || args.expects_reply === true,
    summary: asString(args.summary),
    agentName: agent.name,
  })
}

function assistantIntercomCalls(content: unknown, agent: { name: string }): IntercomMeta[] {
  if (!Array.isArray(content)) return []
  const out: IntercomMeta[] = []
  for (const part of content) {
    if (!isRecord(part) || part.type !== "toolCall") continue
    const name = asString(part.name)
    if (!name) continue
    let args: Raw | null = isRecord(part.arguments) ? part.arguments : null
    if (!args) {
      const raw = asString(part.arguments)
      if (raw) {
        try {
          const parsed: unknown = JSON.parse(raw)
          args = isRecord(parsed) ? parsed : null
        } catch {
          args = null
        }
      }
    }
    if (!args) continue
    const meta = intercomCall(name, args, agent, asString(part.id))
    if (meta) out.push(meta)
  }
  return out
}

function fromAssistantContent(content: unknown, agent: { name: string }): IntercomMeta | null {
  return assistantIntercomCalls(content, agent)[0] ?? null
}

function fromCustom(entry: Raw, agent: { name: string }): IntercomMeta | null {
  const customType = asString(entry.customType)
  if (customType !== "intercom_sent" && customType !== "intercom_received") return null
  const data = isRecord(entry.data) ? entry.data : null
  const message = data && isRecord(data.message) ? data.message : null
  const body = message ? asString(message.text) : undefined
  if (!body) return null

  if (customType === "intercom_sent") {
    return sentMeta({
      toRaw: data ? asString(data.to) : undefined,
      body,
      messageId: message ? asString(message.id) : undefined,
      expectsReply: message ? message.expectsReply === true : false,
      summary: message ? asString(message.summary) : undefined,
      agentName: agent.name,
    })
  }

  return receivedMeta({
    fromName: data && typeof data.from === "string" && !/^[0-9a-f]{8,}$/i.test(data.from) ? data.from : undefined,
    fromId: data ? asString(data.from) : undefined,
    to: agent.name,
    body,
    messageId: message ? asString(message.id) : undefined,
    expectsReply: message ? message.expectsReply === true : false,
    delivery: "received",
    legacy: true,
  })
}

/**
 * Recognize every peer-message shape the runtimes write:
 * - `<cross-session-message>` envelope (Pi and Claude)
 * - Claude Code team/subagent envelopes `<teammate-message>` and `<agent-message>`
 * - legacy `**From …**` header with the `_id …` metadata line
 * - legacy custom `intercom_sent` / `intercom_received`
 * - outgoing SendMessage / intercom tool calls
 */
export function intercomFromEntry(entry: Raw, agent: { name: string }): IntercomMeta | null {
  const type = asString(entry.type)
  if (type === "custom_message") return peerMessages(contentText(entry.content), entry, agent)[0] ?? null
  if (type === "custom") return fromCustom(entry, agent)
  if (type !== "message" || !isRecord(entry.message)) return null
  const message = entry.message
  const role = asString(message.role)
  if (role === "user") return peerMessages(contentText(message.content), entry, agent)[0] ?? null
  if (role === "assistant") return fromAssistantContent(message.content, agent)
  return null
}

export function isIntercomTool(name: string | undefined): boolean {
  return name === "SendMessage" || name === "intercom"
}

/** All peer messages carried by one entry, in call order. */
export function intercomsFromEntry(entry: Raw, agent: { name: string }): IntercomMeta[] {
  const type = asString(entry.type)
  if (type === "message" && isRecord(entry.message)) {
    const message = entry.message
    const role = asString(message.role)
    if (role === "assistant") return assistantIntercomCalls(message.content, agent)
    if (role === "user") return peerMessages(contentText(message.content), entry, agent)
  }
  if (type === "custom_message") return peerMessages(contentText(entry.content), entry, agent)
  const one = intercomFromEntry(entry, agent)
  return one ? [one] : []
}

/**
 * Attach the SendMessage/intercom tool result to the sent card it belongs to.
 * A failed send is still a real event: keep it in the thread and mark it red.
 */
function applyResult(
  event: ViewerEvent,
  meta: IntercomMeta,
  result: { isError: boolean; output: string } | undefined,
): { event: ViewerEvent; meta: IntercomMeta } {
  if (!result) return { event, meta }
  if (result.isError) {
    return {
      event: {
        ...event,
        isError: true,
        summary: `${event.summary.replace(/\s*· failed$/, "")} · failed`,
      },
      meta: {
        ...meta,
        failed: true,
        delivery: "failed",
        error: oneLine(result.output || "delivery failed", 240),
      },
    }
  }
  const confirmed = /(?:message|reply)\s+sent|delivered|injected|queued|accepted/i.test(result.output)
  return {
    event,
    meta: { ...meta, failed: false, delivery: confirmed ? "delivered" : meta.delivery },
  }
}

export function applyIntercomResults(events: ViewerEvent[]): ViewerEvent[] {
  const results = new Map<string, { isError: boolean; output: string }>()
  for (const event of events) {
    if (event.kind !== "meta" || !isIntercomTool(event.toolName) || !event.toolCallId) continue
    results.set(event.toolCallId, {
      isError: event.isError === true,
      output: event.output ?? "",
    })
  }
  if (!results.size) return events

  return events.map((event) => {
    if (event.intercoms?.length) {
      let failed = false
      let summary = event.summary
      const intercoms = event.intercoms.map((meta) => {
        if (meta.direction !== "sent" || !meta.toolCallId) return meta
        const applied = applyResult(event, meta, results.get(meta.toolCallId))
        if (applied.meta.failed) {
          failed = true
          summary = applied.event.summary
        }
        return applied.meta
      })
      return failed ? { ...event, summary, isError: true, intercoms } : { ...event, intercoms }
    }

    const meta = event.intercom
    if (!meta || meta.direction !== "sent" || !meta.toolCallId) return event
    const applied = applyResult(event, meta, results.get(meta.toolCallId))
    return { ...applied.event, intercom: applied.meta }
  })
}

/** Body identity for the All-events paired marker; survives the 160-char display cut. */
export function intercomPairKey(body: string): string {
  const normalized = body.replace(/\s+/g, " ").trim()
  return `${normalized.length}:${createHash("sha1").update(normalized).digest("hex").slice(0, 16)}`
}
