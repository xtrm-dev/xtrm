import { useEffect, useState } from "react"
import type { IssueDetail, PullRequestDetail } from "../../../../xtrm-app/src/adapters/types.ts"
import { PullPanelBody } from "../../../../xtrm-app/src/github/PullPanelBody.tsx"
import { extractIssueKeys } from "../../../../xtrm-app/src/github/pr.ts"
import { IssueViewBody, type IssueViewActions } from "../../../../xtrm-app/src/issues/IssueViewBody.tsx"
import { ReferenceHostProvider, type ReferenceChipProps } from "../../../../xtrm-app/src/refs/references.tsx"
import { ReferenceChip as ThreadsReferenceChip } from "@/components/ReferenceChip"
import { ReferenceScope } from "@/components/ReferenceScope"
import { formatReference, type ContextReference } from "@/lib/reference-syntax"
import type { InspectorRef } from "@/lib/inspector-overview"
import { inspectorDetail, type InspectorDetail } from "./detail-api"

const READ_ONLY = async () => { throw new Error("Read-only Substrate view") }
const READ_ONLY_ACTIONS = {
  setTitle: READ_ONLY, setPriority: READ_ONLY, setScrutiny: READ_ONLY,
  patchContract: READ_ONLY, setLifecycle: READ_ONLY, addNote: READ_ONLY,
} as unknown as IssueViewActions

function ConsoleReference({ reference, fallback, unresolved, onInspect }: ReferenceChipProps & { onInspect: (ref: InspectorRef) => void }) {
  return <ThreadsReferenceChip
    reference={reference as ContextReference}
    fallback={unresolved ?? fallback ?? formatReference(reference)}
    onInspect={(next) => { if (next.kind === "pr" || next.kind === "issue") onInspect({ kind: next.kind, ref: next.ref }) }}
  />
}

function IssueBody({ issue, onInspect, repository }: { issue: IssueDetail; onInspect: (ref: InspectorRef) => void; repository?: string | null }) {
  return <IssueViewBody
    issue={issue}
    canWrite={false}
    variant="panel"
    nav={{
      onOpenIssue: (ref) => onInspect({ kind: "issue", ref }),
      onOpenPull: (ref) => onInspect({ kind: "pr", ref }),
    }}
    actions={READ_ONLY_ACTIONS}
    jira={null}
    repo={repository ?? ""}
  />
}

function PullBody({ pull, linkedIssues }: { pull: PullRequestDetail; linkedIssues: string[] }) {
  const refs = [...new Set([...extractIssueKeys(pull.title, pull.headBranch, pull.body), ...linkedIssues])]
  return <PullPanelBody pull={pull} refs={refs} />
}

export function EntityDetails({ target, onInspect, linkedIssues, repository }: { target: InspectorRef; onInspect: (ref: InspectorRef) => void; linkedIssues: string[]; repository?: string | null }) {
  const identity = `${target.kind}:${target.ref}`
  const [result, setResult] = useState<{ identity: string; detail?: InspectorDetail; error?: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    void inspectorDetail(target).then(detail => { if (live) setResult({ identity, detail }) }, error => { if (live) setResult({ identity, error: error instanceof Error ? error.message : "Source unavailable" }) })
    return () => { live = false }
  }, [identity, target.kind, target.ref, attempt])
  if (result?.identity !== identity) return <p className="thread-inspector-loading" role="status">Loading {target.kind === "pr" ? "pull request" : "issue"}…</p>
  if (result.error) return <div className="thread-inspector-loading" role="status"><p>{result.error}</p><button className="thread-inspector-plain" type="button" onClick={() => { setResult(null); setAttempt(n => n + 1) }}>Retry</button></div>
  if (!result.detail) return null
  const scope = target.kind === "pr" ? target.ref.split("#")[0] : repository
  return <ReferenceScope repository={scope}>
    <ReferenceHostProvider render={(props) => <ConsoleReference {...props} onInspect={onInspect} />}>
      {result.detail.kind === "issue"
        ? <IssueBody issue={result.detail.data} onInspect={onInspect} repository={repository} />
        : <PullBody pull={result.detail.data} linkedIssues={linkedIssues} />}
    </ReferenceHostProvider>
  </ReferenceScope>
}
