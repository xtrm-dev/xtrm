/** Provider-authored requests are distinct from normal prompts. A terminal capture is
 * an observation, not an authoritative full tool input. A question's id is its tool call id. */
export type PermissionAction = "allow" | "always" | "deny" | "stop"

export interface PermissionOption {
  action: PermissionAction
  label: string
}

export interface PermissionRequest {
  kind: "permission"
  /** Fingerprint of the observed dialog and choices, not a provider-issued request id. */
  id: string
  tool: string
  options: PermissionOption[]
  truncated: boolean
}

export interface QuestionOption {
  label: string
  description: string
}

export interface OperatorQuestion {
  header: string
  question: string
  multiSelect: boolean
  options: QuestionOption[]
}

export interface QuestionRequest {
  kind: "question"
  id: string
  questions: OperatorQuestion[]
}

export type OperatorRequest = PermissionRequest | QuestionRequest

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Reject an incomplete/oversized form rather than silently dropping an option. */
export function questionRequest(id: unknown, input: unknown): QuestionRequest | null {
  if (typeof id !== "string" || !id || id.length > 256 || !record(input) ||
      !Array.isArray(input.questions) || !input.questions.length || input.questions.length > 16) return null
  const questions: OperatorQuestion[] = []
  let size = 0
  for (const q of input.questions) {
    if (!record(q) || typeof q.question !== "string" || !q.question.trim() ||
        typeof q.header !== "string" || typeof q.multiSelect !== "boolean" ||
        !Array.isArray(q.options) || !q.options.length || q.options.length > 32) return null
    const options: QuestionOption[] = []
    size += q.header.length + q.question.length
    for (const o of q.options) {
      if (!record(o) || typeof o.label !== "string" || !o.label.trim() || typeof o.description !== "string") return null
      size += o.label.length + o.description.length
      if (size > 32_000) return null
      options.push({ label: o.label, description: o.description })
    }
    questions.push({ header: q.header, question: q.question, multiSelect: q.multiSelect, options })
  }
  return { kind: "question", id, questions }
}

/** Keep the provider's label and its actual numbered action; no invented choices. */
export function claudePermissionChoices(text: string): Array<PermissionOption & { key: string }> {
  const result: Array<PermissionOption & { key: string }> = []
  for (const line of text.split("\n")) {
    const m = /^\s*(?:[❯›>]\s*)?(\d)\.\s+(.*)$/.exec(line)
    if (!m) continue
    const [, key, label] = m
    const action = /^no\b/i.test(label) ? "deny" :
      /^yes\b/i.test(label) && /don[’\']?t ask again|always|allow all .* (?:this|the) session/i.test(label) ? "always" :
      /^yes\s*[.!]?$/i.test(label.trim()) ? "allow" : null
    if (action && !result.some((option) => option.action === action)) result.push({ action, key, label })
  }
  return result
}

export function piPermissionChoices(hint: string): PermissionOption[] {
  const options: PermissionOption[] = []
  if (/y\/enter:\s+allow/i.test(hint)) options.push({ action: "allow", label: "Allow once" })
  if (/\ba:\s+session/i.test(hint)) options.push({ action: "always", label: "Allow for this session" })
  if (/n\/esc:\s+deny/i.test(hint)) options.push({ action: "deny", label: "Deny" })
  if (/\bs:\s+decline\s*&\s*stop/i.test(hint)) options.push({ action: "stop", label: "Deny & stop" })
  return options
}
