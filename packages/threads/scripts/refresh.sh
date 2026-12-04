#!/usr/bin/env bash
# One command that takes the running preview from "whatever is on disk" to "the latest main, rebuilt and
# serving". The order is pull -> build -> stop -> start, never stop -> pull -> build, so a failed build
# leaves the previous server serving instead of leaving you with nothing.
#
#   scripts/refresh.sh                 pull if behind, build, restart the preview, verify
#   scripts/refresh.sh --open          the same, then open it in the browser
#   scripts/refresh.sh --no-pull       rebuild and restart the current checkout
#   scripts/refresh.sh --force         proceed even though the repo reports drift (see Drift below)
#   scripts/refresh.sh --port 5200     a different port (default 5199, the serve entry's own)
#
# Drift. Two things make a refresh unsafe rather than merely out of date, and both are override-only:
#   - a service-knowledge drift marker (`.xtrm/.service-knowledge-drift-pending`, legacy
#     `.service-skills-drift-pending`), because the checkout's docs no longer match its code;
#   - local modifications under packages/threads, because `git pull --rebase` then either autostashes
#     work you are looking at or conflicts halfway through.
# `--force` (or answering the prompt on a TTY) proceeds; a non-interactive run without `--force` stops
# and changes nothing.
#
# Verification is not "the process started": the script checks that the asset index.html references is
# the file the build just wrote, that /api/health answers with the pid of a live server whose argv is
# this checkout's `server/serve.ts`, and that the log names the tmux socket the server reads.
#
# The server is `server/serve.ts` (`npm run serve`), not `vite preview`. Vite keeps a module graph, a
# transform pipeline and esbuild's native code resident, which measured 304 MiB before a single pane
# was discovered; serve.ts mounts the same `handleApi` over `dist/` and boots at 96 MiB (XTRM-1142).
# Both answer the same routes, so the gate scripts and the health check below are unchanged. The
# preview is dev-tooling, not a supervised service, so a restart of this script is a deploy, and
# nothing restarts it if it dies later.
set -uo pipefail

PORT=5199
PULL=1
FORCE=0
OPEN=0
LOG=${THREADS_PREVIEW_LOG:-/tmp/threads-preview.log}
POLL=60 # x0.5s = 30s budget for the server to bind

HERE=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$HERE/../.." && pwd)

usage() { sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//' ; }

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT=${2:?--port needs a value}; shift 2 ;;
    --no-pull) PULL=0; shift ;;
    --force) FORCE=1; shift ;;
    --open) OPEN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "refresh: unknown argument $1" >&2; usage; exit 2 ;;
  esac
done

say() { printf '[refresh] %s\n' "$*"; }
fail() { printf '[refresh] FAILED: %s\n' "$*" >&2; exit 1; }

cd "$HERE" || fail "cannot enter $HERE"
command -v npm >/dev/null || fail "npm is not on PATH"
NPM=$(command -v npm)

# One refresh at a time: two concurrent runs would kill each other's server mid-build.
GIT_DIR=$(git -C "$REPO" rev-parse --absolute-git-dir 2>/dev/null) || fail "not a git checkout: $REPO"
exec 9>"$GIT_DIR/threads-refresh.lock" || fail "cannot open lock"
flock -n 9 || fail "another refresh holds $GIT_DIR/threads-refresh.lock"

# ---------------------------------------------------------------- drift gate

DRIFT=()
for marker in "$REPO/.xtrm/.service-knowledge-drift-pending" "$REPO/.service-skills-drift-pending" \
              "$REPO/.xtrm/.service-skills-drift-pending" "$REPO/.service-knowledge-drift-pending"; do
  [ -e "$marker" ] && DRIFT+=("drift marker present: ${marker#"$REPO"/}")
done
if [ -d "$GIT_DIR/rebase-merge" ] || [ -d "$GIT_DIR/rebase-apply" ]; then
  DRIFT+=("a rebase is already in progress")
fi
SELF=packages/threads/scripts/refresh.sh
DIRTY=$(git -C "$REPO" status --porcelain -- packages/threads | grep -v -F "$SELF" | wc -l)
[ "$DIRTY" -gt 0 ] && DRIFT+=("$DIRTY uncommitted change(s) under packages/threads")

if [ ${#DRIFT[@]} -gt 0 ]; then
  for reason in "${DRIFT[@]}"; do say "drift: $reason"; done
  if [ "$FORCE" -eq 1 ]; then
    say "drift accepted by --force; continuing"
  elif [ -t 0 ]; then
    printf '[refresh] proceed anyway? [y/N] '
    read -r answer
    case "$answer" in
      y|Y|yes|YES) say "drift accepted at the prompt; continuing" ;;
      *) fail "stopped on drift (nothing changed). Re-run with --force to override." ;;
    esac
  else
    fail "stopped on drift (nothing changed). Re-run with --force to override."
  fi
fi

# ---------------------------------------------------------------- pull

BEFORE=$(git -C "$REPO" rev-parse HEAD)
if [ "$PULL" -eq 1 ]; then
  say "fetching origin/main"
  git -C "$REPO" fetch --quiet origin main || fail "git fetch failed"
  BEHIND=$(git -C "$REPO" rev-list --count HEAD..origin/main)
  if [ "$BEHIND" -eq 0 ]; then
    say "already up to date at ${BEFORE:0:9}"
  else
    say "pulling $BEHIND commit(s)"
    git -C "$REPO" pull --rebase --quiet origin main || fail "git pull failed; the checkout is unchanged or mid-rebase, resolve it by hand"
    AFTER=$(git -C "$REPO" rev-parse HEAD)
    git -C "$REPO" log --oneline --no-decorate "$BEFORE..$AFTER" | sed 's/^/           /'
  fi
else
  say "pull skipped (--no-pull)"
fi

# A dependency change is the only reason to reinstall, and it must happen before the build.
AFTER=$(git -C "$REPO" rev-parse HEAD)
if [ ! -d node_modules ]; then
  say "node_modules missing; npm ci"
  "$NPM" ci --no-audit --no-fund >/dev/null 2>&1 || fail "npm ci failed"
elif [ "$BEFORE" != "$AFTER" ] &&
     ! git -C "$REPO" diff --quiet "$BEFORE" "$AFTER" -- packages/threads/package-lock.json; then
  say "package-lock.json changed; npm ci"
  "$NPM" ci --no-audit --no-fund >/dev/null 2>&1 || fail "npm ci failed"
fi

# ---------------------------------------------------------------- build (old server still serving)

say "building"
BUILD_LOG=$(mktemp "${TMPDIR:-/tmp}/threads-build.XXXXXX")
if ! "$NPM" run build >"$BUILD_LOG" 2>&1; then
  tail -30 "$BUILD_LOG" >&2
  rm -f "$BUILD_LOG"
  fail "build failed; the previous preview is still serving"
fi
rm -f "$BUILD_LOG"
NEW_ASSET=$(ls dist/assets/index-*.js 2>/dev/null | head -1 | xargs -r basename)
[ -n "$NEW_ASSET" ] || fail "build produced no dist/assets/index-*.js"

# ---------------------------------------------------------------- stop

server_pids() { ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u; }

OLD=$(server_pids | tr '\n' ' ' | sed 's/ *$//')
if [ -n "${OLD// /}" ]; then
  say "stopping the server on :$PORT (pid ${OLD// /,})"
  for pid in $OLD; do say "  TERM $pid"; kill -TERM "$pid" 2>/dev/null; done
  for _ in $(seq 1 20); do [ -z "$(server_pids)" ] && break; sleep 0.25; done
  for pid in $(server_pids); do say "  KILL $pid"; kill -KILL "$pid" 2>/dev/null; done
  # A `vite preview` started from this checkout keeps a parent outside the listening pid, and that
  # parent is port-scoped in its argv, so match it by port only. A serve has no such parent, and the
  # bare "$HERE/server/serve.ts" pattern that used to sit here matched any process whose argv merely
  # mentioned the path — a second checkout, an editor holding it — and TERMed it with no log line.
  # Everything this script starts is found through the port above; anything else is not ours to kill.
  pgrep -f "$HERE/node_modules/.bin/vite preview --port $PORT" | while read -r pid; do
    say "  TERM $pid (vite parent on :$PORT)"
    kill -TERM "$pid" 2>/dev/null
  done
  for _ in $(seq 1 20); do [ -z "$(server_pids)" ] && break; sleep 0.25; done
  [ -z "$(server_pids)" ] || fail "port $PORT is still held after stop"
else
  say "no server on :$PORT; starting a fresh one"
fi

# ---------------------------------------------------------------- start

# `npm run preview` hardcodes `--port 5199` (package.json) and vite.config.ts sets strictPort, so the
# package script cannot be moved and ignores --port. Run the serve entry directly with PORT instead;
# `npm run serve` is the same command with the default port.
SERVE="$HERE/server/serve.ts"
[ -f "$SERVE" ] || fail "$SERVE is missing; this checkout predates the serve entry"
NODE=$(command -v node) || fail "node is not on PATH"

: >"$LOG"
# 9>&- : the child must not inherit the refresh lock, or the lock outlives this run and the next
# refresh is refused while the server it started is still serving.
setsid nohup env PORT="$PORT" HOST=127.0.0.1 "$NODE" "$SERVE" >"$LOG" 2>&1 9>&- &
say "started serve on :$PORT (log $LOG)"

STATUS=""
for _ in $(seq 1 "$POLL"); do
  STATUS=$(curl -sf -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" 2>/dev/null)
  [ "$STATUS" = "200" ] && break
  sleep 0.5
done
[ "$STATUS" = "200" ] || { tail -20 "$LOG" >&2; fail "serve did not answer on :$PORT; see $LOG"; }

# ---------------------------------------------------------------- verify the new bytes are what serves

API=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/health" 2>/dev/null)
SERVED=$(curl -s "http://127.0.0.1:$PORT/" | grep -o "assets/index-[A-Za-z0-9_-]*\.js" | head -1 | xargs -r basename)
NEW_PID=$(curl -s "http://127.0.0.1:$PORT/api/health" | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')
HEAD_NOW=$(git -C "$REPO" rev-parse --short HEAD)

[ "$SERVED" = "$NEW_ASSET" ] || fail "index.html serves $SERVED, build wrote $NEW_ASSET; restart did not take"
[ "$API" = "200" ] || fail "/api/health answered $API"
[ -n "$NEW_PID" ] || fail "/api/health reported no pid"
# argv, not `ps -o args=`: ps pads and truncates to the terminal width, so a narrow COLUMNS cut the
# path off and failed a healthy run. /proc/<pid>/cmdline is the bytes the kernel has, and the needle
# is the absolute serve path of this checkout, so another checkout's serve cannot match it.
[ -r "/proc/$NEW_PID/cmdline" ] || fail "/api/health reports pid $NEW_PID, which is not running"
tr '\0' '\n' <"/proc/$NEW_PID/cmdline" | grep -qxF "$SERVE" ||
  fail "/api/health reports pid $NEW_PID, which is not $SERVE"

say "serving $HEAD_NOW, asset $SERVED, api ok, pid $NEW_PID"
if grep -m1 'tmux socket' "$LOG" | sed 's/^/           /'; then
  :
else
  # The header promises this check, so it fails rather than warns: without the line a reader cannot
  # tell which tmux server the preview reads, which is the question the line exists to answer.
  fail "$LOG names no tmux socket; restart did not report which server it reads"
fi

if [ "$OPEN" -eq 1 ]; then
  xdg-open "http://127.0.0.1:$PORT/" >/dev/null 2>&1 &
  say "opened http://127.0.0.1:$PORT/"
fi
