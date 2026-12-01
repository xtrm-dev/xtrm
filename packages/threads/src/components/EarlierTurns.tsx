export function EarlierTurns({
  count,
  loading,
  onLoad,
}: {
  count: number
  loading: boolean
  onLoad: () => void
}) {
  const label = loading
    ? "Loading previous messages…"
    : count > 0
      ? `Show ${count.toLocaleString()} earlier ${count === 1 ? "turn" : "turns"}`
      : "Load previous messages"
  return (
    <div className="flex justify-center pt-1 pb-2">
      <button
        type="button"
        onClick={onLoad}
        disabled={loading}
        className="rounded-md px-3 py-1.5 text-xs text-ink-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-wait disabled:opacity-60"
      >
        {label}
      </button>
    </div>
  )
}

/**
 * The history ends at a record larger than the server's scan cap, so nothing below it can be read.
 * Without this line the view answers "no earlier messages", which claims the transcript begins where
 * the unreadable record sits (XTRM-1225 review 6140806903, B2).
 */
export function UnreadableEarlier() {
  return (
    <div data-testid="unreadable-earlier" className="flex justify-center pt-1 pb-2 text-center text-2xs text-ink-muted">
      Earlier history is unreadable: a record in this transcript is larger than the server&rsquo;s scan cap.
    </div>
  )
}
