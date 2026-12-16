import { useEffect, useState, type ReactNode } from "react"
import { Popover } from "@base-ui/react/popover"
import { useReferenceRepository } from "@/components/ReferenceScope"
import { resolveReference, type ResolvedReference } from "@/lib/reference-resolver"
import { issueStatusId, STATUS_LABEL } from "@/lib/issue-search"
import { formatReference, type ContextReference } from "@/lib/reference-syntax"
import { Icon } from "@/shell/icon"

const PR = {
  open: { icon: "prOpen", tone: "text-pr-open", label: "Open" },
  draft: { icon: "prDraft", tone: "text-pr-draft", label: "Draft" },
  closed: { icon: "prClosed", tone: "text-pr-closed", label: "Closed" },
  merged: { icon: "prMerged", tone: "text-pr-merged", label: "Merged" },
} as const

export function ReferenceChip({ reference, fallback }: { reference: ContextReference; fallback: ReactNode }) {
  const repo = useReferenceRepository()
  const id = JSON.stringify([reference.kind, reference.ref, repo])
  const [result, setResult] = useState<{ id: string; value: ResolvedReference | null } | null>(null)
  useEffect(() => {
    let live = true
    void resolveReference(reference, repo).then((value) => { if (live) setResult({ id, value }) })
    return () => { live = false }
  }, [id, reference.kind, reference.ref, repo])
  const value = result?.id === id ? result.value : null
  if (!value) return <>{fallback}</>
  if (value.kind === "pr") {
    const state = PR[value.state === "open" && value.draft ? "draft" : value.state]
    return <a className="thread-reference" data-reference={formatReference({ kind: "pr", ref: `${value.repository}#${value.number}` })}
      href={value.url} target="_blank" rel="noreferrer noopener" title={`${value.repository}#${value.number} · ${state.label} · ${value.title}`}
      onClick={(event) => event.stopPropagation()}>
      <Icon name={state.icon} size="micro" className={state.tone} />
      <span className="thread-reference-key">#{value.number}</span>
      {value.repository !== repo ? <span className="thread-reference-repo">{value.repository}</span> : null}
      <span className="thread-reference-title">{value.title}</span>
    </a>
  }
  if (value.kind === "jira") {
    return <a className="thread-reference" data-reference={`@jira:${value.key}`} href={value.url} target="_blank" rel="noreferrer noopener"
      title={[value.key, value.summary, value.status].filter(Boolean).join(" · ")} onClick={(event) => event.stopPropagation()}>
      <span className="thread-reference-key">{value.key}</span><Icon name="external" size="micro" className="text-ink-muted" />
    </a>
  }
  const issue = value.issue
  const status = STATUS_LABEL[issueStatusId(issue)]
  return <Popover.Root>
    <Popover.Trigger type="button" className="thread-reference" data-reference={`@issue:${issue.ref}`}
      title={`${issue.title} · ${status}`} onClick={(event) => event.stopPropagation()}>
      {issue.locator && issue.locator !== issue.ref ? <span className="thread-reference-repo">{issue.locator}</span> : null}
      <span className="thread-reference-key">{issue.ref}</span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner sideOffset={6} className="z-50">
        <Popover.Popup className="presence-surface flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 rounded-lg border border-line p-3 shadow-float text-xs text-ink">
          <div className="flex items-center justify-between gap-2"><span className="font-mono">{issue.ref}</span><span className="text-ink-muted">{status}</span></div>
          <div className="text-sm font-medium wrap-break-word">{issue.title}</div>
          {issue.locator && issue.locator !== issue.ref ? <div className="font-mono text-ink-muted">{issue.locator}</div> : null}
          {issue.parentRef ? <div className="text-ink-muted">Parent: {issue.parentRef}</div> : null}
          {issue.blockedBy.length ? <div className="text-ink-muted">Blocked by: {issue.blockedBy.join(", ")}</div> : null}
          <div className="text-2xs text-ink-muted">Substrate · Read-only details</div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}
