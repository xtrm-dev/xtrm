#!/usr/bin/env bash
# Move gate for the row menus' Move items (XTRM-1166, design note XTRM-1078 §8 P4) on a PRIVATE tmux server.
#
#   scripts/move-gate.sh <port> [screenshot-dir]
#
# It never touches the default tmux server, session xx or the 5199/5200 viewers:
#   1. unset TMUX TMUX_PANE; a fresh TMUX_TMPDIR; a private server on $TMUX_TMPDIR/g.sock; a scratch repo with a
#      local bare origin; three pi agents launched with xt on that socket: two in one window of session A, one
#      in session B.
#   2. vite preview on <port> with PI_VIEWER_TMUX_SOCKET=<private socket> and a private audit file.
#   3. scripts/move-gate.mjs drives the menus: move-window, join-pane, break-pane and a new session, each
#      undone (button and mod+z), with every pane's @agent_* options compared before and after each step.
#   4. Cleanup, always: stop the preview, `tmux -S <private> kill-server`, remove every worktree and xt/*
#      branch the gate created in the scratch repo, then check that no process runs in them.
set -uo pipefail
PORT=${1:?usage: move-gate.sh <port> [screenshot-dir]}
OUT=${2:-}
case "$PORT" in 5199|5200) echo "refusing the shared port $PORT" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")/.." && pwd)

unset TMUX TMUX_PANE
export TMUX_TMPDIR=$(mktemp -d /tmp/pvmove.XXXX)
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
# A clean env for the server and the launches: tmux gives its environment to every pane, and this script may
# run inside an agent whose XTMUX_AGENT_* would otherwise stamp the panes with its identity.
E=(env -i HOME="$HOME" PATH="$PATH" USER="${USER:-}" LANG="${LANG:-C.UTF-8}" TMUX_TMPDIR="$TMUX_TMPDIR")
"${E[@]}" tmux -S "$SOCK" new-session -d -s probe sleep 3600
outcome_session() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.trim().split("\n").reverse()){try{const o=JSON.parse(l);if(o.identity){console.log(o.identity.session_name);return}}catch{}}console.log("")})'; }
cd "$REPO"
A=$("${E[@]}" XTRM_SESSION_SOCKET="$SOCK" xt pi mva --no-attach --json --new-session 2>/dev/null | outcome_session)
AW=$(tmux -S "$SOCK" list-panes -t "=$A" -F '#{window_index}' | head -1)
"${E[@]}" XTRM_SESSION_SOCKET="$SOCK" xt pi mvb --no-attach --json --pane "$A:$AW" --layout tiled >/dev/null 2>&1
B=$("${E[@]}" XTRM_SESSION_SOCKET="$SOCK" xt pi mvc --no-attach --json --new-session 2>/dev/null | outcome_session)
tmux -S "$SOCK" list-panes -a -F 'fixture #{session_name}:#{window_index} #{window_id} #{pane_id} #{@agent_branch}'
[ -n "$A" ] && [ -n "$B" ] || { echo "fixture failed: sessions A=$A B=$B"; exit 1; }

cd "$HERE"
PI_VIEWER_TMUX_SOCKET=$SOCK PI_VIEWER_AUDIT_FILE=$AUDIT npx vite preview --port "$PORT" --strictPort --host 127.0.0.1 >"$TMUX_TMPDIR/preview.log" 2>&1 &
PREVIEW_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.2; done

PI_VIEWER_URL="http://127.0.0.1:$PORT/" GATE_SOCKET=$SOCK GATE_AUDIT=$AUDIT GATE_A=$A GATE_B=$B node scripts/move-gate.mjs $OUT
STATUS=$?
grep -m1 'tmux socket' "$TMUX_TMPDIR/preview.log"
exit $STATUS
