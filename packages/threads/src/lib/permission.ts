// Answering a permission prompt from the viewer (XTRM-1192). The wording here is the operator's; the
// keys stay on the server (server/permission-answer.ts), because they are provider dialog detail.
export type PermissionAction = "allow" | "always" | "deny" | "stop"

export const PERMISSION_BUTTONS: Array<{ action: PermissionAction; label: string; title: string }> = [
  { action: "allow", label: "Allow", title: "Allow this one command" },
  { action: "always", label: "Always", title: "Allow this kind of command for the session" },
  { action: "deny", label: "Deny", title: "Deny and let the agent carry on" },
  { action: "stop", label: "Deny & stop", title: "Deny and stop the turn" },
]

/** `permission: Bash` → `Bash`; anything else is shown as the note itself. */
export function permissionTool(note: string | null | undefined): string {
  const text = (note ?? "").trim()
  const match = /^permission:\s*(.+)$/.exec(text)
  return (match ? match[1] : text) || "a command"
}

/**
 * The command the prompt is about, taken out of the captured dialog so the card can show it without
 * the terminal's frame (operator, 2026-11-30).
 *
 * The command is a BLOCK, not a line: a long command wraps over several terminal rows, and an
 * `&&` chain wraps with it. Reading the row above the question, as the first pass did, returned the
 * tail of the command — the operator saw `grep …` for a chain that began with `cd … &&`. Pi draws the
 * command between two rules; Claude Code draws it between the heading and the question.
 */
export function permissionCommand(body: string | null | undefined): string | null {
  const raw = (body ?? "").split("\n")
  const lines = raw.map((line) => line.trim())
  const question = lines.findIndex((line) => QUESTION.test(line))
  const end = question === -1 ? lines.length : question
  const start = blockStart(raw, lines, end)
  if (start === -1) return null
  const block = lines
    .slice(start, end)
    .map((line) => line.replace(/[\u2500-\u257f]/g, "").trim())
    .filter((line) => line.length > 0)
  if (block.length === 0) return null
  // Pi repeats the scroll number on every wrapped row of the command, so it comes off every row.
  const joined = block
    .map((line) => line.replace(/^\d+\.?\s+/, "").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .trim()
  return joined.length > 0 ? joined : null
}

/** Where the command block starts, or -1 when the dialog holds none. */
function blockStart(raw: string[], lines: string[], end: number): number {
  const rules = raw.map((line, index) => (isRule(line) ? index : -1)).filter((index) => index >= 0 && index < end)
  // Pi: the command sits between the last two rules before the question.
  if (rules.length >= 2) return rules[rules.length - 2] + 1
  if (rules.length === 1) return rules[0] + 1
  // No frame at all: the dialog the server stores is the prompt text alone, so the command is the
  // first line before the question that is not chrome.
  return lines.findIndex(
    (line, index) => index < end && line.length > 0 && !CHROME.some((pattern) => pattern.test(line)),
  )
}

/** A drawn horizontal rule: box-drawing runes or a long dash fill. */
function isRule(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length < 3) return false
  return /^[\u2500-\u257f]+$/.test(trimmed) || /^[-=_]{3,}$/.test(trimmed)
}

/** The question line: the command sits just above it. */
const QUESTION = /^(allow execution|do you want to proceed)\?$/i

/** Lines that describe the dialog rather than the command it asks about. */
const CHROME = [
  /^dangerous command detected$/i,
  /^this command contains/i,
  /^allow execution\?$/i,
  /^do you want to proceed\?$/i,
  /^\d+\.\s+(yes|no)\b/i,
  /^[\u276f>]\s*\d+\./,
  /^\u2191\/\u2193|^up\/down/i,
  /^(y\/enter|enter|esc)\b/i,
  /^\w+ command$/i,
]
