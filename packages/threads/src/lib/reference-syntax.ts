// The same parser as Console; no dependency on its React shell.
export { formatReference, remarkReferences, referenceFromHref, type ContextReference } from "../../../xtrm-app/src/refs/reference-syntax.ts"

export const REPO = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/
export const ISSUE = /^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$/
export const JIRA = /^[A-Z][A-Z0-9_]+-\d+$/

export function pullTarget(ref: string, repo: string | null): { repository: string; number: number } | null {
  const match = /^(.*?)#([1-9]\d*)$/.exec(ref)
  if (!match) return null
  const repository = match[1] || repo
  const number = Number(match[2])
  return repository && repository.length <= 201 && REPO.test(repository) && Number.isSafeInteger(number) ? { repository: repository.toLowerCase(), number } : null
}

/** Only an actual github.com origin establishes a GitHub identity. No credentials in the projection. */
export function githubOrigin(value: string): string | null {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^?#\s]+)$/i.exec(value.trim())
  if (!m) return null
  const repo = m[1].replace(/\/$/, "").replace(/\.git$/i, "")
  return REPO.test(repo) && repo.length <= 201 ? repo.toLowerCase() : null
}

export function githubPullUrl(value: string): { repository: string; number: number } | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/.exec(value)
  return m ? pullTarget(`${m[1]}#${m[2]}`, null) : null
}
