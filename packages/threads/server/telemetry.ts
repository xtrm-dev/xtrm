/**
 * Where the process spends its own CPU, so the warm-discovery budget can be argued with numbers
 * instead of with `top` on a shared host (XTRM-1142 predicate 1).
 *
 * `process.cpuUsage()` counts user and system time of the whole process, so a label wrapped around a
 * function attributes everything that function and its children in-process did. Time is accumulated,
 * never sampled, and the counters never reset: a reader takes two snapshots and subtracts.
 */

export interface CpuLabel {
  /** Calls measured since the process started. */
  count: number
  /** Accumulated user plus system microseconds. */
  micros: number
}

const counters = new Map<string, CpuLabel>()

export function recordCpu(label: string, micros: number): void {
  const current = counters.get(label)
  if (current) {
    current.count += 1
    current.micros += micros
  } else {
    counters.set(label, { count: 1, micros })
  }
}

export function cpuSince(): { user: number; system: number } {
  const usage = process.cpuUsage()
  return { user: usage.user, system: usage.system }
}

/** Attribute everything `fn` does to `label`, and return what it returned. */
export async function measureCpu<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
  const before = process.cpuUsage()
  try {
    return await fn()
  } finally {
    const spent = process.cpuUsage(before)
    recordCpu(label, spent.user + spent.system)
  }
}

export function cpuSnapshot(): { labels: Record<string, CpuLabel>; totalMicros: number } {
  const labels: Record<string, CpuLabel> = {}
  let totalMicros = 0
  for (const [label, value] of counters) {
    labels[label] = { count: value.count, micros: value.micros }
    totalMicros += value.micros
  }
  return { labels, totalMicros }
}

export function resetCpu(): void {
  counters.clear()
}

/** Microseconds of user plus system time spent since `before`. */
export function elapsedCpu(before: { user: number; system: number }): number {
  const spent = process.cpuUsage(before)
  return spent.user + spent.system
}

/**
 * External commands are the expensive part of a pass: every `tmux` invocation is a fresh process, and
 * its CPU never shows up in this process's own usage. Counting them makes the cost visible per minute.
 */
const spawns = new Map<string, number>()

export function bumpSpawn(label: string): void {
  spawns.set(label, (spawns.get(label) ?? 0) + 1)
}

export function spawnSnapshot(): Record<string, number> {
  return Object.fromEntries(spawns)
}
