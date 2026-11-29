#!/usr/bin/env bash
# Agent graph gate (XTRM-1181, design note docs/design/xtrm-1181-agent-graph.md §5.3) on a PRIVATE tmux server.
#
#   scripts/graph-gate.sh <port> [screenshot-dir]
#
# It never touches the default tmux server, session xx or the 5199/5200 viewers:
#   1. Refuses to start when load1 > 15, MemAvailable < 4 GB or the CPU pressure (PSI some avg10) > 10. A
#      watchdog aborts the run (stops the driver, then the normal cleanup) when MemAvailable drops below 3 GB.
#   2. unset TMUX TMUX_PANE; a fresh TMUX_TMPDIR; HOME under it; a private server on $TMUX_TMPDIR/g.sock; a
#      scratch repo with a local bare origin; four pi agents launched with xt on that socket:
#        gate:   lead (new session), worker (a pane beside the lead)
#        gate-2: child (new session), stray (a pane beside a plain shell pane in session probe)
#      Each worker-side launch runs with TMUX_PANE=<its parent pane>. The gate then prints what xt wrote and
#      overwrites every dispatch option it asserts on with `set-option -p` on the private server (see below).
#   3. vite preview on <port> with PI_VIEWER_TMUX_SOCKET=<private socket>, HOME=<scratch home>.
#   4. scripts/graph-gate.mjs checks the edges, the button, Esc, Ctrl+Alt+G, the URL, opening a thread, and
#      takes the screenshots at 1440 and 390 in both themes.
#   5. Cleanup, always: stop the preview, `tmux -S <private> kill-server`, remove every worktree and xt/*
#      branch the gate created in the scratch repo, then check that no process runs in them.
set -uo pipefail
PORT=${1:?usage: graph-gate.sh <port> [screenshot-dir]}
OUT=${2:-}
case "$PORT" in 5199|5200) echo "refusing the shared port $PORT" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "$OUT" ]; then mkdir -p "$OUT" && OUT=$(cd "$OUT" && pwd); fi

LOAD=$(cut -d' ' -f1 /proc/loadavg)
MEM_KB=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
PSI=$(awk '/^some/{split($2,a,"=");print a[2]}' /proc/pressure/cpu 2>/dev/null || echo 0)
if awk -v l="$LOAD" -v p="$PSI" 'BEGIN{exit !(l > 15 || p > 10)}' || [ "$MEM_KB" -lt 4000000 ]; then
  echo "refusing to start: load1=$LOAD MemAvailable=${MEM_KB}kB cpu-psi-avg10=$PSI (need load1 <= 15, >= 4 GB, psi <= 10)" >&2
  exit 3
fi
echo "start: load1=$LOAD MemAvailable=${MEM_KB}kB cpu-psi-avg10=$PSI"


unset TMUX TMUX_PANE
export TMUX_TMPDIR=$(mktemp -d /tmp/pvgraph.XXXX)
SOCK=$TMUX_TMPDIR/g.sock
REPO=$TMUX_TMPDIR/repo
GATE_HOME=$TMUX_TMPDIR/home
mkdir -p "$GATE_HOME"
PREVIEW_PID=""
WATCH_PID=""
DRIVER_PID=""

cleanup() {
  [ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null
  [ -n "$DRIVER_PID" ] && kill "$DRIVER_PID" 2>/dev/null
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

# The watchdog: below 3 GB available, stop the run; the EXIT trap then stops the private server only.
(
  while sleep 2; do
    if [ "$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)" -lt 3000000 ]; then
      echo "ABORT: MemAvailable below 3 GB; stopping the gate" >&2
      kill -TERM $$ 2>/dev/null
      exit 0
    fi
  done
) &
WATCH_PID=$!
trap 'echo "gate aborted" >&2; exit 4' TERM

git init -q --bare "$TMUX_TMPDIR/origin.git"
git init -q -b main "$REPO"
git -C "$REPO" -c user.name=gate -c user.email=gate@localhost commit -q --allow-empty -m init
git -C "$REPO" remote add origin "$TMUX_TMPDIR/origin.git"
git -C "$REPO" push -q origin main
# A clean env: tmux gives its environment to every pane, and this script may run inside an agent whose
# XTMUX_AGENT_* would otherwise stamp the panes with its identity. HOME is the gate's own.
E=(env -i HOME="$GATE_HOME" PATH="$PATH" USER="${USER:-}" LANG="${LANG:-C.UTF-8}" TMUX_TMPDIR="$TMUX_TMPDIR")
"${E[@]}" tmux -S "$SOCK" new-session -d -s probe -n shell sleep 3600
SHELL_PANE=$(tmux -S "$SOCK" list-panes -t "=probe" -F '#{pane_id}' | head -1)
cd "$REPO"
launch() { "${E[@]}" XTRM_SESSION_SOCKET="$SOCK" "$@" >"$TMUX_TMPDIR/launch-$2.log" 2>&1; }
pane_of() { tmux -S "$SOCK" list-panes -a -F '#{@agent_branch} #{pane_id}' | awk -v b="xt/$1" '$1==b{print $2}'; }
launch xt pi lead --no-attach --json --new-session
LEAD=$(pane_of lead)
LEAD_SESSION=$(tmux -S "$SOCK" display-message -p -t "$LEAD" '#{session_name}' 2>/dev/null)
LEAD_WINDOW=$(tmux -S "$SOCK" display-message -p -t "$LEAD" '#{window_index}' 2>/dev/null)
"${E[@]}" TMUX_PANE="$LEAD" XTRM_SESSION_SOCKET="$SOCK" xt pi worker --no-attach --json --pane "$LEAD_SESSION:$LEAD_WINDOW" >"$TMUX_TMPDIR/launch-worker.log" 2>&1
WORKER=$(pane_of worker)
"${E[@]}" TMUX_PANE="$WORKER" XTRM_SESSION_SOCKET="$SOCK" xt pi child --no-attach --json --new-session >"$TMUX_TMPDIR/launch-child.log" 2>&1
CHILD=$(pane_of child)
"${E[@]}" TMUX_PANE="$SHELL_PANE" XTRM_SESSION_SOCKET="$SOCK" xt pi stray --no-attach --json --pane "probe:shell" >"$TMUX_TMPDIR/launch-stray.log" 2>&1
STRAY=$(pane_of stray)
[ -n "$LEAD" ] && [ -n "$WORKER" ] && [ -n "$CHILD" ] && [ -n "$STRAY" ] || {
  echo "fixture failed: lead=$LEAD worker=$WORKER child=$CHILD stray=$STRAY"; tail -n 3 "$TMUX_TMPDIR"/launch-*.log; exit 1; }

# What xt recorded by itself, then the dispatch identity the gate asserts on, written on the private server.
# Observed 2026-11-29: xt sets @agent_holder to the launch name, does not set @agent_parent_pane from TMUX_PANE,
# and stamps @agent_dispatcher with the name of the agent that runs this script even under env -i (the
# ancestor leak of design note XTRM-1078 §3.4, core CORE-2827). The gate therefore overwrites every option it
# asserts on, and prints what xt had written.
opt() { tmux -S "$SOCK" show-options -p -v -t "$1" "$2" 2>/dev/null; }
force() {
  local pane=$1 name=$2 value=$3 had
  had=$(opt "$pane" "$name")
  tmux -S "$SOCK" set-option -p -t "$pane" "$name" "$value"
  echo "fixture: $pane $name=$value (xt had written: ${had:-nothing})"
}
unset_opt() {
  local pane=$1 name=$2 had
  had=$(opt "$pane" "$name")
  tmux -S "$SOCK" set-option -p -u -t "$pane" "$name"
  echo "fixture: $pane $name unset (xt had written: ${had:-nothing})"
}
force "$LEAD" @agent_holder gate-lead
force "$LEAD" @agent_role lead
unset_opt "$LEAD" @agent_dispatcher
force "$WORKER" @agent_holder gate-worker
force "$WORKER" @agent_parent_pane "$LEAD"
force "$WORKER" @agent_dispatcher gate-lead
force "$WORKER" @agent_issue GATE-2
force "$CHILD" @agent_parent_pane "$WORKER"
force "$CHILD" @agent_dispatcher gate-worker
force "$CHILD" @agent_issue GATE-3
force "$STRAY" @agent_parent_pane "$SHELL_PANE"
unset_opt "$STRAY" @agent_dispatcher
tmux -S "$SOCK" list-panes -a -F 'fixture #{session_name}:#{window_name} #{pane_id} #{pane_current_command} parent=#{@agent_parent_pane} dispatcher=#{@agent_dispatcher} holder=#{@agent_holder}'

cd "$HERE"
HOME="$GATE_HOME" PI_VIEWER_TMUX_SOCKET=$SOCK npx vite preview --port "$PORT" --strictPort --host 127.0.0.1 >"$TMUX_TMPDIR/preview.log" 2>&1 &
PREVIEW_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.2; done

PI_VIEWER_URL="http://127.0.0.1:$PORT/" GATE_SOCKET=$SOCK GATE_LEAD=$LEAD GATE_WORKER=$WORKER GATE_CHILD=$CHILD GATE_STRAY=$STRAY GATE_SHELL=$SHELL_PANE \
  node scripts/graph-gate.mjs $OUT &
DRIVER_PID=$!
wait "$DRIVER_PID"
STATUS=$?
DRIVER_PID=""
grep -m1 'tmux socket' "$TMUX_TMPDIR/preview.log"
exit $STATUS
