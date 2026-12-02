import type { ThreadPayload } from "@/shared/types"

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * A record longer than the read window cannot be shown by any window, so the reader steps over it
 * and says so here. The alternative was an empty thread with a "load previous" control that could
 * not make progress (XTRM-1225 review, B1): the operator saw nothing and had no way to learn why.
 */
export function SkippedRecords({ skipped }: { skipped?: ThreadPayload["skipped"] }) {
  if (!skipped || skipped.records <= 0) return null
  return (
    <div
      className="flex items-start gap-2 py-2 text-2xs text-ink-muted"
      data-testid="skipped-records"
      role="status"
    >
      <span className="shrink-0 rounded border border-line px-1.5 py-0.5">skipped</span>
      <span>
        {skipped.partial ? "At least " : ""}
        {skipped.records === 1 ? "1 record" : `${skipped.records} records`} of{" "}
        {skipped.partial ? "at least " : ""}
        {size(skipped.bytes)} exceeded the
        read window and could not be shown.
        {skipped.partial
          ? " Both figures are lower bounds: a gap wider than the server's scan cap is booked as one record, and a byte the server could not read leaves the count at what it proved."
          : ""}{" "}
        They are counted under cache.skipped in /api/health.
      </span>
    </div>
  )
}
