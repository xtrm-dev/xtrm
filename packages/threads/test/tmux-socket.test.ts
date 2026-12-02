import assert from "node:assert/strict"
import test from "node:test"

import { discoverySockets, resolveTmuxSocket, tmuxArgs } from "../server/tmux.ts"

test("PI_VIEWER_TMUX_SOCKET wins", () => {
  assert.equal(resolveTmuxSocket({ PI_VIEWER_TMUX_SOCKET: "/run/x/s.sock", TMUX_TMPDIR: "/t" }, 1000), "/run/x/s.sock")
})

test("default socket comes from TMUX_TMPDIR, else /tmp", () => {
  assert.equal(resolveTmuxSocket({ TMUX_TMPDIR: "/var/t" }, 1000), "/var/t/tmux-1000/default")
  assert.equal(resolveTmuxSocket({}, 1000), "/tmp/tmux-1000/default")
  assert.equal(resolveTmuxSocket({ TMUX_TMPDIR: "  " }, 7), "/tmp/tmux-7/default")
})

test("an inherited $TMUX is never followed", () => {
  // A viewer started inside an agent pane on another server must still use its own socket.
  assert.equal(resolveTmuxSocket({ TMUX: "/tmp/other/priv.sock,123,0" }, 1000), "/tmp/tmux-1000/default")
})

test("every tmux call names its server first", () => {
  assert.deepEqual(tmuxArgs(["send-keys", "-t", "%3", "Escape"], "/s.sock"), ["-S", "/s.sock", "send-keys", "-t", "%3", "Escape"])
})

test("configured discovery sockets extend the primary socket in order", () => {
  const primary = "/tmux/default"
  assert.deepEqual(discoverySockets(primary), [primary])
  assert.deepEqual(discoverySockets(primary, '["/tmux/default","/tmux/second","/tmux/./second"]'), [primary, "/tmux/second"])
  assert.throws(() => discoverySockets(primary, '["relative/socket"]'), /absolute socket paths/)
  assert.throws(() => discoverySockets(primary, "{}"), /JSON array/)
  assert.throws(() => discoverySockets(primary, "invalid"), /JSON array/)
})
