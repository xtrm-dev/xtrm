#!/usr/bin/env bash
# One-shot chain observer.
#
# `once` mode merges facts/messages/evidence/intents into ONE time-sorted
# stream and prints one-shot summaries.
#
# `tail-all` mode continuously follows the three JSONL mirrors
# (messages/evidence/intents) and interleaves them by arrival. Chain facts are
# not a file: they are entries in the durable store, so they are followed by
# `tail-forensics`.
#
# `tail-forensics` follows ONLY the chain facts, read from the durable store by
# scripts/chain-facts.ts (the name is kept: it replaces the deleted
# forensics/events.jsonl).
#
# Every fact shown here comes from the record. Per-step activity is Pi's own
# transcript under pi-agent/<execution-id>/, not a rendered fact.
#
# Usage:
#   scripts/inspect.sh                            # latest run (once)
#   scripts/inspect.sh <chain-run-id>             # specific run (once)
#   scripts/inspect.sh <chain-run-id> tail-all    # follow all streams
#   scripts/inspect.sh <chain-run-id> tail-forensics
#   scripts/inspect.sh <chain-run-id> tail        # alias for tail-forensics
#   STATE_DIR=/some/where scripts/inspect.sh      # override state dir
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${STATE_DIR:-$HOME/.cache/agentsession-sre-chain-vertical-slice}"
RUN="${1:-}"
MODE="${2:-once}"

if [[ -z "$RUN" ]]; then
  RUN=$(ls -t "$STATE_DIR" 2>/dev/null | grep -v smoke | grep -v verb | head -1 || true)
fi
if [[ -z "$RUN" || ! -d "$STATE_DIR/$RUN" ]]; then
  echo "no chain runs under $STATE_DIR" >&2
  exit 2
fi

B="$STATE_DIR/$RUN"

hdr() { printf '\n\033[1m=== %s ===\033[0m\n' "$*"; }

# ---- summary blocks -------------------------------------------------------
show_chain() {
  hdr "chain: $RUN"
  if [[ -f "$B/chain/resolved-chain.json" ]]; then
    jq -r '
      "chain_id: \(.chain_id)",
      "root_bead_id: \(.root_bead_id)",
      "created_at: \(.created_at)",
      "topology:",
      (.topology[] | "  \(.step_id | tostring)  role=\(.role)  class=\(.class)  needs=[\(.needs | join(","))]  model=\(.model)")
    ' "$B/chain/resolved-chain.json"
  else
    echo "(no resolved-chain.json)"
  fi
}

show_state() {
  hdr "state"
  if [[ -f "$B/chain/run-state.json" ]]; then
    jq -r '
      "status: \(.status)",
      "reviewer_verdict: \(.reviewer_verdict // "-")",
      "last_reduce_at: \(.last_reduce_at)",
      "steps:",
      (.steps | to_entries[] | "  \(.key): \(.value.status)  attempts=\(.value.attempts)  loops=\(.value.remediation_loops)  exec=\(.value.last_execution_id // "-")")
    ' "$B/chain/run-state.json"
  else
    echo "(no run-state.json)"
  fi
}

show_beads() {
  hdr "beads"
  if [[ -f "$B/chain/beads-map.json" ]]; then
    jq -r '
      "chain_epic_id: \(.chain_epic_id // .root_bead_id // "-")",
      "external_root_bead_ref: \(.external_root_bead_ref // "-")",
      "step children (native parent = ChainRun Epic):",
      (.step_bead_ids | to_entries[] | "  \(.key) -> \(.value)")
    ' "$B/chain/beads-map.json"
  else
    echo "(no beads-map.json)"
  fi
}

# ---- unified event stream -------------------------------------------------
merge_stream() {
  local tmp
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' RETURN

  # chain facts, from the durable store (there is no activity log)
  bun run "$HERE/chain-facts.ts" --state-dir "$STATE_DIR" --run "$RUN" --json 2>/dev/null | \
    jq -c '{ts, source:"fact", kind, who:(.role // .participant_id // "-"), detail:(.detail // "")}' >> "$tmp" 2>/dev/null || true

  # channel messages
  if [[ -f "$B/channels/messages.jsonl" ]]; then
    jq -c '
      {
        ts: .created_at,
        source: "msg",
        kind: .kind,
        who: .author.participant_role,
        detail: (
          "#" + (.id|tostring)
          + "  targets=[" + ((.audience.action_targets // []) | join(",")) + "]"
          + "  " + ((((if (.body | type) == "object" then (.body.summary // "") else (.body | tostring) end)) | tostring)[0:120])
          + (if ((.evidence_refs // []) | length) > 0
             then "  refs=[" + ((.evidence_refs // []) | join(",")) + "]"
             else "" end)
        )
      }' "$B/channels/messages.jsonl" >> "$tmp"
  fi

  # evidence envelopes
  if [[ -f "$B/evidence/index.jsonl" ]]; then
    jq -c '
      {
        ts: .created_at,
        source: "ev",
        kind: .kind,
        who: .producer_role,
        detail: (.evidence_id + "  " + ((.summary // "")[0:120]))
      }' "$B/evidence/index.jsonl" >> "$tmp"
  fi

  # scheduler intents (no ts of their own; use file order)
  if [[ -f "$B/chain/scheduler-intents.jsonl" ]]; then
    awk 'BEGIN{i=0} {i++; printf "%s\n", $0}' "$B/chain/scheduler-intents.jsonl" | \
      jq -c '
        {
          ts: "",
          source: "intent",
          kind: .kind,
          who: .participant_id,
          detail: (.step_id + "  attempt=" + (.attempt|tostring) + "  key=" + .idempotency_key)
        }' >> "$tmp" 2>/dev/null || true
  fi

  jq -sc 'sort_by(.ts)[]' "$tmp"
}

render() {
  jq -r '
    def pad(n): tostring | if length < n then . + (" " * (n - length)) else .[0:n] end;
    def col(c; s): "[" + c + "m" + s + "[0m";
    def src_col:
      if .source == "fact"     then "36"
      elif .source == "msg"    then "33"
      elif .source == "ev"     then "32"
      elif .source == "intent" then "35"
      else "0" end;
    def kind_short:
      if   .kind == "step.satisfied"   then "SAT  "
      elif .kind == "step.start"       then "START"
      elif .kind == "step.done"        then "DONE "
      elif .kind == "step.failed"      then "FAIL "
      elif .kind == "step.ready"       then "READY"
      elif .kind == "reviewer.verdict" then "VERD "
      elif .kind == "chain.close"      then "CLOSE"
      elif .kind == "escalation"       then "ESCLT"
      elif .kind == "message.rejected" then "MRJCT"
      elif .kind == "dispatch"         then "DISP "
      else .kind end;
    "\(((.ts // "") | if length >= 19 then .[11:19] else "--:--:--" end))  \(col(src_col; (.source | pad(6))))  \(kind_short | pad(24))  \((.who // "-") | pad(22))  \(.detail // "")"
  '
}

show_stream() {
  hdr "unified event stream (fact | msg | ev | intent) — time-sorted"
  merge_stream | render
}

show_evidence() {
  hdr "evidence bodies (summaries)"
  if [[ -f "$B/evidence/index.jsonl" ]]; then
    jq -r '"\(.evidence_id)  [\(.kind)]  by \(.producer_role) @ \(.step_id)\n  -> \(.summary)"' \
      "$B/evidence/index.jsonl"
  else
    echo "(none)"
  fi
}

show_messages() {
  hdr "messages (full summaries)"
  if [[ -f "$B/channels/messages.jsonl" ]]; then
    jq -r '"#\(.id) \(.kind)  by \(.author.participant_role)  targets=[\((.audience.action_targets // []) | join(","))]\n  summary: \((((if (.body | type) == "object" then (.body.summary // "-") else (.body | tostring) end)) | tostring)[0:220])\n  refs: [\((.evidence_refs // []) | join(","))]"' \
      "$B/channels/messages.jsonl"
  else
    echo "(none)"
  fi
}

show_paths() {
  hdr "artifact paths"
  find "$B" -maxdepth 2 -type f | sort
}

# ---- driver ---------------------------------------------------------------
case "$MODE" in
  tail|tail-forensics)
    show_chain; show_state; show_beads
    show_stream
    hdr "following chain facts from the durable store (Ctrl+C to stop)"
    bun run "$HERE/chain-facts.ts" --state-dir "$STATE_DIR" --run "$RUN" --json --follow | \
      jq -c --unbuffered '{ts, source:"fact", kind, who:(.role // .participant_id // "-"), detail:(.detail // "")}' | \
      render
    ;;
  tail-all)
    show_chain; show_state; show_beads
    show_stream
    hdr "following messages/evidence/intents (chain facts: use tail-forensics)"
    # Concurrently tail the three mirrors into a shared normalized envelope
    # stream, then render. Streams are interleaved by arrival order — each
    # stream keeps its own append order; there is no global reordering. Chain
    # facts are followed by `tail-forensics`, which reads the record.
    tail -F -n 0 -q \
      "$B/channels/messages.jsonl" \
      "$B/evidence/index.jsonl" \
      "$B/chain/scheduler-intents.jsonl" 2>/dev/null | \
      jq -c '
        if .kind == null then empty
        elif has("author") then
          { ts: .created_at, source:"msg", kind, who:.author.participant_role,
            detail: ("#" + (.id|tostring) + "  targets=[" + ((.audience.action_targets // []) | join(",")) + "]") }
        elif has("evidence_id") then
          { ts: .created_at, source:"ev", kind, who:.producer_role,
            detail: (.evidence_id + "  " + ((.summary // "")[0:120])) }
        elif has("idempotency_key") then
          { ts: "", source:"intent", kind, who:.participant_id,
            detail: (.step_id + "  attempt=" + (.attempt|tostring)) }
        else
          empty
        end
      ' | render
    ;;
  *)
    show_chain
    show_state
    show_beads
    show_stream
    show_evidence
    show_messages
    show_paths
    ;;
esac
