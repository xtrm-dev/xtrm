#!/usr/bin/env bash
# Launch gate for the New-thread draft (XTRM-1163, XTRM-1165; design note XTRM-1078 §8 P2) on a PRIVATE tmux server.
#
#   scripts/launch-gate.sh <port> [screenshot-dir]
#
# It never touches the default tmux server, session xx or the 5199/5200 viewers:
#   1. unset TMUX TMUX_PANE; a fresh TMUX_TMPDIR; a private server on $TMUX_TMPDIR/g.sock with one
#      non-agent pane (session "probe"); a scratch repo with a local bare origin.
#   2. vite preview on <port> with PI_VIEWER_TMUX_SOCKET=<private socket> and a private audit file.
#   3. scripts/launch-gate.mjs drives the browser: (c) launches a New session and a taken branch shows the
#      failure card; b (session +), a' (Add pane beside), a (window +) and (d) Ctrl+Alt+N with a window
#      selected launch at their placement with clean @agent_* options; codex is limited with its reason; a
#      target that is gone at Enter is refused with its reason.
#   4. Cleanup, always: stop the preview, `tmux -S <private> kill-server`, remove every worktree and xt/*
#      branch the gate created in the scratch repo, then check that no pi process runs in them.
# The scratch directory is kept and printed; nothing is deleted outside it.
set -uo pipefail
PORT=${1:?usage: launch-gate.sh <port> [screenshot-dir]}
OUT=${2:-}
case "$PORT" in 5199|5200) echo "refusing the shared port $PORT" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")/.." && pwd)

unset TMUX TMUX_PANE
export TMUX_TMPDIR=$(mktemp -d /tmp/pvgate.XXXX)
SOCK=$TMUX_TMPDIR/g.sock
REPO=$TMUX_TMPDIR/repo
AUDIT=$TMUX_TMPDIR/actions.jsonl
PREVIEW_PID=""

cleanup() {
  [ -n "$PREVIEW_PID" ] && kill "$PREVIEW_PID" 2>/dev/null
  tmux -S "$SOCK" kill-server 2>/dev/null
  if [ -d "$REPO" ]; then
    git -C "$REPO" worktree list --porcelain | awk '/^worktree /{print $2}' | while read -r wt; do
      [ "$wt" = "$REPO" ] || git -C "$REPO" worktree remove --force "$wt"
    done
    git -C "$REPO" for-each-ref --format='%(refname:short)' refs/heads/xt/ | while read -r br; do git -C "$REPO" branch -D "$br" >/dev/null; done
    echo "cleanup: worktrees: $(git -C "$REPO" worktree list | wc -l) (main only = 1); xt branches: $(git -C "$REPO" for-each-ref refs/heads/xt/ | wc -l)"
  fi
  if pgrep -f "$TMUX_TMPDIR/repo/.xtrm" >/dev/null; then echo "cleanup: WARNING a process still runs in a gate worktree:"; pgrep -af "$TMUX_TMPDIR/repo/.xtrm"; fi
  echo "cleanup: private server $(tmux -S "$SOCK" ls >/dev/null 2>&1 && echo STILL RUNNING || echo stopped); scratch kept at $TMUX_TMPDIR"
}
trap cleanup EXIT

git init -q --bare "$TMUX_TMPDIR/origin.git"
git init -q -b main "$REPO"
git -C "$REPO" -c user.name=gate -c user.email=gate@localhost commit -q --allow-empty -m init
git -C "$REPO" remote add origin "$TMUX_TMPDIR/origin.git"
git -C "$REPO" push -q origin main
# The private server starts from a clean env: tmux gives its environment to every pane, and this script may
# run inside an agent whose XTMUX_AGENT_* would otherwise stamp the launched panes with its identity.
env -i HOME="$HOME" PATH="$PATH" USER="${USER:-}" LANG="${LANG:-C.UTF-8}" TMUX_TMPDIR="$TMUX_TMPDIR" tmux -S "$SOCK" new-session -d -s probe sleep 3600

cd "$HERE"
PI_VIEWER_TMUX_SOCKET=$SOCK PI_VIEWER_AUDIT_FILE=$AUDIT npx vite preview --port "$PORT" --strictPort --host 127.0.0.1 >"$TMUX_TMPDIR/preview.log" 2>&1 &
PREVIEW_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.2; done

# GATE_SCRIPT picks another browser driver on the same fixture (scripts/draft-row-gate.mjs, XTRM-1168).
PI_VIEWER_URL="http://127.0.0.1:$PORT/" GATE_SOCKET=$SOCK GATE_REPO=$REPO GATE_AUDIT=$AUDIT node "${GATE_SCRIPT:-scripts/launch-gate.mjs}" $OUT
STATUS=$?
grep -m1 'tmux socket' "$TMUX_TMPDIR/preview.log"
exit $STATUS
