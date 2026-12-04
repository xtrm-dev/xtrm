import type { ServerResponse } from "node:http"
import { diffHostSnapshot } from "../src/shared/host-stream.ts"
import type { SessionsPayload } from "../src/shared/types.ts"

const MAX_CONNECTIONS = 32
const HEARTBEAT_MS = 15_000
const MAX_FRAME_BYTES = 1024 * 1024
export const MAX_THREAD_FRAME_BYTES = 512 * 1024

type Frame = "snapshot" | "agents" | "thread" | "thread-fetch" | "thread-unavailable" | "heartbeat"
type Send = (event: Frame, payload: unknown) => void
export type StreamProjection<T> = (picture: T, send: Send) => void

interface Viewer<T> {
  response: ServerResponse
  project?: StreamProjection<T>
  pending?: string
}

function frame(event: Frame, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/** One bound on open responses. A slow response is closed so reconnect starts from a fresh snapshot. */
export class HostStreams<T> {
  private viewers = new Map<string | symbol, Viewer<T>>()
  private last: SessionsPayload | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private readonly onEmpty: () => void

  constructor(onEmpty: () => void) {
    this.onEmpty = onEmpty
  }

  get size(): number {
    return this.viewers.size
  }

  canOpen(viewer: string | null): boolean {
    return this.size < MAX_CONNECTIONS || (viewer !== null && this.viewers.has(viewer))
  }

  open(response: ServerResponse, viewer: string | null, snapshot: SessionsPayload, picture: T, project?: StreamProjection<T>): void {
    const key = viewer ?? Symbol()
    const old = this.viewers.get(key)
    const entry: Viewer<T> = { response, project }
    this.viewers.set(key, entry)
    old?.response.destroy()
    response.once("close", () => {
      if (this.viewers.get(key) !== entry) return
      this.viewers.delete(key)
      if (!this.size) {
        this.clearHeartbeat()
        this.last = null
        this.onEmpty()
      }
    })

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    })
    this.last ??= snapshot
    this.write(entry, frame("snapshot", snapshot))
    this.sendProjection(entry, picture)
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const entry of this.viewers.values()) {
          if (entry.response.writableNeedDrain) entry.response.destroy()
          else this.write(entry, frame("heartbeat", null))
        }
      }, HEARTBEAT_MS)
      this.heartbeat.unref()
    }
  }

  publish(snapshot: SessionsPayload, picture: T): void {
    if (!this.size) return
    const delta = this.last && diffHostSnapshot(this.last, snapshot)
    const update = delta ? frame("agents", delta) : null
    this.last = snapshot
    for (const entry of this.viewers.values()) {
      if (update) this.write(entry, update)
      this.sendProjection(entry, picture)
    }
  }

  reset(): void {
    for (const { response } of this.viewers.values()) response.end()
    this.viewers.clear()
    this.last = null
    this.clearHeartbeat()
  }

  private write(entry: Viewer<T>, data: string): void {
    const { response } = entry
    if (response.destroyed || response.writableEnded) return
    if (Buffer.byteLength(data) > MAX_FRAME_BYTES) {
      response.destroy()
      return
    }
    if (!response.writableNeedDrain) {
      response.write(data)
      return
    }
    if (entry.pending !== undefined) {
      response.destroy()
      return
    }
    entry.pending = data
    response.once("drain", () => {
      const pending = entry.pending
      entry.pending = undefined
      if (pending !== undefined) this.write(entry, pending)
    })
  }

  private sendProjection(entry: Viewer<T>, picture: T): void {
    if (entry.response.destroyed || entry.response.writableEnded) return
    try {
      entry.project?.(picture, (event, payload) => {
        const data = frame(event, payload)
        this.write(entry, event === "thread" && Buffer.byteLength(data) > MAX_THREAD_FRAME_BYTES
          ? frame("thread-fetch", { reason: "thread exceeds the stream frame budget" })
          : data)
      })
    } catch (error) {
      console.warn("[threads] stream projection failed", error)
      entry.response.destroy()
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
  }
}
