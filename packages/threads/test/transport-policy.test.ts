import assert from "node:assert/strict"
import { test } from "node:test"
import { STREAM_FALLBACK_MS, viewerTransport } from "../src/lib/host-stream.ts"

// XTRM-1140 review round 4: `/api/host` answering "stream" must not be able to strand the viewer on a
// transport that never connects. Every state has to name a poll decision, a write decision and, when
// the reader is being degraded, a visible reason.

test("a live stream needs no poll and allows writes", () => {
  assert.deepEqual(viewerTransport({ supported: true, online: true, degraded: false }), {
    poll: false, writes: true, notice: null,
  })
})

test("a stream that is briefly offline says so, keeps the API reachable and does not poll yet", () => {
  const transport = viewerTransport({ supported: true, online: false, degraded: false })
  assert.equal(transport.poll, false)
  // Actions are plain HTTP requests: the stream being down is no reason to disable them, and the
  // write routes still refuse a stale generation with 409 (XTRM-1140 review round 5).
  assert.equal(transport.writes, true)
  assert.match(transport.notice ?? "", /Reconnecting/)
})

test("a stream that stays offline falls back to the polls and names the reason", () => {
  const transport = viewerTransport({ supported: true, online: false, degraded: true })
  assert.equal(transport.poll, true)
  assert.equal(transport.writes, true)
  assert.match(transport.notice ?? "", /Live updates are unavailable/)
  assert.ok(STREAM_FALLBACK_MS >= 10_000, "the fallback must outlast the first reconnect attempts")
})

test("a host without the stream protocol polls, as it always has, and keeps its controls", () => {
  assert.deepEqual(viewerTransport({ supported: false, online: false, degraded: false }), {
    poll: true, writes: true, notice: null,
  })
})

test("an unanswered probe keeps today's behaviour: no poll, controls usable", () => {
  assert.deepEqual(viewerTransport({ supported: null, online: false, degraded: false }), {
    poll: false, writes: true, notice: null,
  })
})
