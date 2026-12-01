// One JSONL line per mutating route (design note XTRM-1078 §7, lead ruling 5): who ran what, where, and
// how it ended. The file is ~/.xtrm/state/pi-viewer/actions.jsonl; PI_VIEWER_AUDIT_FILE overrides it for
// tests and private gates. Message and prompt text are never stored (see launch.ts auditArgv).
// The path and the variable keep their pre-rename names (XTRM-1219): operator audit history written
// before the package was renamed to threads must stay readable.
import { appendFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export interface AuditLine {
  at: string
  route: string
  argv: string[]
  cwd: string | null
  /** The cwd the request named, when the route ran in another one (a launch runs in the main checkout, XTRM-1173). */
  requestedCwd?: string
  paneId: string | null
  outcome: { status: string; reason_code: string | null; summary: string; exit?: number | null }
  ms: number
}

export function auditFile(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.PI_VIEWER_AUDIT_FILE?.trim() || join(homedir(), ".xtrm", "state", "pi-viewer", "actions.jsonl")
}

/** Appends one line. A failed write is logged and never fails the action it describes. */
export async function audit(line: AuditLine, file: string = auditFile()): Promise<void> {
  try {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify(line)}\n`, "utf8")
  } catch (error) {
    console.warn(`[threads] audit write failed (${file}):`, error instanceof Error ? error.message : error)
  }
}
