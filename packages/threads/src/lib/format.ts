const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" })
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" })

export function clock(at: number): string {
  if (!at) return "—"
  return timeFormat.format(new Date(at))
}

export function dayLabel(at: number): string {
  const date = new Date(at)
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (sameDay(date, today)) return "Today"
  if (sameDay(date, yesterday)) return "Yesterday"
  return dayFormat.format(date)
}

export function dayKey(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  )
}

/** Compact sidebar age, t3code's compactSidebarTimeLabel shape: `now`, `5m`, `2h`, `3d`, else `Dec 3`. */
export function relativeAge(at: number, now = Date.now()): string {
  if (!at) return ""
  const minutes = Math.floor(Math.max(0, now - at) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  const seconds = Math.round(ms / 1000)
  if (seconds < 1) return "<1s"
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`
}

export function clockWithSeconds(at: number): string {
  if (!at) return "—"
  return new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
}

/**
 * The effective pane name. The launcher prefixes the name with facts the sidebar row already carries —
 * `repo-xt-provider-` (the session's repo and the provider on the row's own line). Strip that prefix when
 * it is exactly the agent's own repo and provider; anything else stays as it is.
 */
export function displayAgentName(name: string, repo?: string | null, provider?: string | null): string {
  if (!repo || !provider) return name
  const prefix = `${repo}-xt-${provider}-`
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name
}

export function monogram(name: string): string {
  const parts = name.split(/[-_.\s]+/).filter(Boolean)
  const last = parts.length > 1 ? parts[parts.length - 1] : name
  return last.replace(/[^a-zA-Z0-9]/g, "").slice(0, 2).toLowerCase() || "pi"
}

/** Full local date and time for a tooltip: `Tue 25 Nov 2026, 14:02:09`. */
export function fullDate(at: number): string {
  if (!at) return ""
  return new Date(at).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
}

/** Day-aware stamp: time for today, `Yesterday 14:02` for yesterday, `Mon 24 Nov 14:02` before that. */
export function stamp(at: number): string {
  if (!at) return "—"
  const date = new Date(at)
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (sameDay(date, today)) return timeFormat.format(date)
  if (sameDay(date, yesterday)) return `Yesterday ${timeFormat.format(date)}`
  return `${dayFormat.format(date)} ${timeFormat.format(date)}`
}
