// Answer a permission prompt from the viewer instead of the terminal (XTRM-1192).
//
// The mapping lives here, away from the HTTP handler, so a unit test can hold it without a server or
// a tmux: which key an answer sends, and whether the pane still shows the prompt it answers. The
// dialog text is provider wording, so the keys are per provider and never free-form.
import { detectPermissionPrompt } from "./attention.ts"
import type { AgentProvider } from "../src/shared/types.ts"

export type PermissionAction = "allow" | "always" | "deny" | "stop"

export const PERMISSION_ACTIONS: readonly PermissionAction[] = ["allow", "always", "deny", "stop"]

export function isPermissionAction(value: unknown): value is PermissionAction {
  return typeof value === "string" && (PERMISSION_ACTIONS as readonly string[]).includes(value)
}

/**
 * Pi's gate (pi-guardrails) answers one letter and applies it at once:
 * `y/enter: allow · a: session · n/esc: deny · s: decline & stop`.
 */
const PI_KEYS: Record<PermissionAction, string | null> = {
  allow: "y",
  always: "a",
  deny: "n",
  stop: "s",
}

const CLAUDE_OPTION = /^\s*(?:[❯›>]\s*)?(\d)\.\s+(.*)$/

/**
 * Claude Code answers a numbered option, and the numbering says what each one does. The option text
 * is read from the prompt the pane shows, so a dialog with three options and one with four both map
 * correctly, and an option the dialog does not offer is not sent.
 */
export function claudeKeys(promptText: string): Record<PermissionAction, string | null> {
  const keys: Record<PermissionAction, string | null> = { allow: null, always: null, deny: null, stop: null }
  for (const line of promptText.split("\n")) {
    const match = CLAUDE_OPTION.exec(line)
    if (!match) continue
    const [, digit, label] = match
    if (/^no\b/i.test(label)) {
      keys.deny ??= digit
      continue
    }
    if (!/^yes\b/i.test(label)) continue
    if (/don'?t ask again|always/i.test(label)) keys.always ??= digit
    else keys.allow ??= digit
  }
  return keys
}

/** The keys one prompt offers, or null when the screen holds no prompt. */
export function answerKeys(screen: string, provider: AgentProvider): Record<PermissionAction, string | null> | null {
  const prompt = detectPermissionPrompt(screen, provider)
  if (!prompt) return null
  return provider === "claude" ? claudeKeys(prompt.text) : { ...PI_KEYS }
}

export interface AnswerCandidate {
  paneId: string
  provider: AgentProvider
}

export type AnswerPlan =
  | { ok: true; paneId: string; action: PermissionAction; key: string; argv: string[] }
  | { ok: false; code: 400 | 404 | 409; reason: string }

const PANE_ID = /^%\d+$/

/**
 * Plan one answer. The pane must be a listed agent, the screen must still show a prompt, and the
 * action must be one that prompt offers: a key is never sent to a pane whose dialog already closed,
 * because the next keystroke would land in the prompt field of a running agent.
 */
export function answerPlan(
  agents: readonly AnswerCandidate[],
  paneId: string,
  action: unknown,
  screen: string | null,
): AnswerPlan {
  const id = paneId.trim()
  if (!PANE_ID.test(id)) return { ok: false, code: 400, reason: "invalid pane id" }
  if (!isPermissionAction(action)) return { ok: false, code: 400, reason: "invalid action" }
  const agent = agents.find((entry) => entry.paneId === id)
  if (!agent) return { ok: false, code: 404, reason: "pane is not a pi or claude agent in an open tmux session" }
  if (screen === null) return { ok: false, code: 409, reason: "the pane could not be read" }
  const keys = answerKeys(screen, agent.provider)
  if (!keys) return { ok: false, code: 409, reason: "no permission prompt is open on this pane" }
  const key = keys[action]
  if (!key) return { ok: false, code: 409, reason: `this prompt has no ${action} option` }
  return { ok: true, paneId: id, action, key, argv: ["send-keys", "-t", id, "-l", "--", key] }
}
