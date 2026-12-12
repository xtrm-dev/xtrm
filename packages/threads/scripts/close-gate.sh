#!/usr/bin/env bash
# Close gate for Close thread… (XTRM-1172, design note XTRM-1078 §5.4, §8 P3) on a PRIVATE tmux server.
#
#   scripts/close-gate.sh <port> [screenshot-dir]
#
# It never touches the default tmux server, session xx or the 5199/5200 viewers:
#   1. unset TMUX TMUX_PANE; a fresh TMUX_TMPDIR; HOME for the agents and the preview at $TMUX_TMPDIR/home, so
#      nothing reads or writes the real ~/.pi or ~/.xtrm; a private server on $TMUX_TMPDIR/g.sock; a scratch repo with a
#      local bare origin; three pi agents launched with xt on that socket (cla, clb, clc), each in its own
#      throwaway worktree of the scratch repo.
#   2. vite preview on <port> with PI_VIEWER_TMUX_SOCKET=<private socket> and a private audit file.
#   3. scripts/close-gate.mjs drives the dialog: dirty → commit and push → close (cla); dirty → discard → a path
#      git hides behind skip-worktree, which refuses the close until the dialog clears it → close (clb); a working
#      agent turns the actions off, and a release refusal shows its blockers (clc).
#   4. Cleanup, always: stop the preview, `tmux -S <private> kill-server`, remove every worktree and xt/*
#      branch the gate created in the scratch repo, then check that no process runs in them.
set -uo pipefail
PORT=${1:?usage: close-gate.sh <port> [screenshot-dir]}
OUT=${2:-}
case "$PORT" in 5199|5200) echo "refusing the shared port $PORT" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")/.." && pwd)

unset TMUX TMUX_PANE
export TMUX_TMPDIR=$(mktemp -d /tmp/pvclose.XXXX)
SOCK=$TMUX_TMPDIR/g.sock
REPO=$TMUX_TMPDIR/repo
AUDIT=$TMUX_TMPDIR/actions.jsonl
# The agents' and the preview's HOME: pi's sessions, settings and xt's state land here, never in the real HOME.
GATE_HOME=$TMUX_TMPDIR/home
mkdir -p "$GATE_HOME"
PREVIEW_PID=""

cleanup() {
  [ -n "$PREVIEW_PID" ] && kill "$PREVIEW_PID" 2>/dev/null
  tmux -S "$SOCK" kill-server 2>/dev/null
  if [ -d "$REPO" ]; then
    git -C "$REPO" worktree list --porcelain | awk '/^worktree /{print $2}' | while read -r wt; do
      [ "$wt" = "$REPO" ] || git -C "$REPO" worktree remove --force "$wt"
    done
    git -C "$REPO" worktree prune
    git -C "$REPO" for-each-ref --format='%(refname:short)' refs/heads/xt/ | while read -r br; do git -C "$REPO" branch -D "$br" >/dev/null; done
    echo "cleanup: worktrees: $(git -C "$REPO" worktree list | wc -l) (main only = 1); xt branches: $(git -C "$REPO" for-each-ref refs/heads/xt/ | wc -l)"
  fi
  # The gate's own pi transcripts and xt state live under $GATE_HOME; remove them with the rest.
  [ -d "$GATE_HOME" ] && find "$GATE_HOME" -delete 2>/dev/null
  if pgrep -f "$TMUX_TMPDIR/repo/.xtrm" >/dev/null; then echo "cleanup: WARNING a process still runs in a gate worktree:"; pgrep -af "$TMUX_TMPDIR/repo/.xtrm"; fi
  echo "cleanup: private server $(tmux -S "$SOCK" ls >/dev/null 2>&1 && echo STILL RUNNING || echo stopped); scratch kept at $TMUX_TMPDIR"
}
trap cleanup EXIT

git init -q --bare "$TMUX_TMPDIR/origin.git"
git init -q -b main "$REPO"
mkdir -p "$REPO/src"
printf '# gate\n' >"$REPO/README.md"
printf 'export const x = 1\n' >"$REPO/src/x.ts"
# As in every xtrm repo (.gitignore: .xtrm/*): xt writes .xtrm/session-meta.json into each worktree.
printf '.xtrm/*\n' >"$REPO/.gitignore"
git -C "$REPO" add -A
git -C "$REPO" -c user.name=gate -c user.email=gate@localhost commit -q -m init
git -C "$REPO" remote add origin "$TMUX_TMPDIR/origin.git"
git -C "$REPO" push -q -u origin main
# The commits the dialog makes in the gate worktrees need an identity; the scratch repo carries its own.
git -C "$REPO" config user.name gate
git -C "$REPO" config user.email gate@localhost
# A clean env for the server and the launches: tmux gives its environment to every pane, and this script may
# run inside an agent whose XTMUX_AGENT_* would otherwise stamp the panes with its identity.
E=(env -i HOME="$GATE_HOME" PATH="$PATH" USER="${USER:-}" LANG="${LANG:-C.UTF-8}" TMUX_TMPDIR="$TMUX_TMPDIR")
"${E[@]}" tmux -S "$SOCK" new-session -d -s probe sleep 3600
cd "$REPO"
for name in cla clb clc; do
  "${E[@]}" XTRM_SESSION_SOCKET="$SOCK" xt pi "$name" --no-attach --json --new-session >/dev/null 2>&1
done
tmux -S "$SOCK" list-panes -a -F 'fixture #{session_name}:#{window_index} #{pane_id} #{@agent_branch} #{@agent_worktree}'

cd "$HERE"
HOME=$GATE_HOME PI_VIEWER_TMUX_SOCKET=$SOCK PI_VIEWER_AUDIT_FILE=$AUDIT PI_VIEWER_KEPT_TREES_FILE=$TMUX_TMPDIR/kept-trees.json node node_modules/vite/bin/vite.js preview --port "$PORT" --strictPort --host 127.0.0.1 >"$TMUX_TMPDIR/preview.log" 2>&1 &
PREVIEW_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.2; done

PI_VIEWER_URL="http://127.0.0.1:$PORT/" GATE_HOME=$GATE_HOME GATE_SOCKET=$SOCK GATE_REPO=$REPO GATE_ORIGIN=$TMUX_TMPDIR/origin.git GATE_AUDIT=$AUDIT GATE_KEPT=$TMUX_TMPDIR/kept-trees.json node scripts/close-gate.mjs $OUT
STATUS=$?
grep -m1 'tmux socket' "$TMUX_TMPDIR/preview.log"
exit $STATUS
