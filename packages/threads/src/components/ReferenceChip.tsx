import { useEffect, useState, type ReactNode } from "react"
import { Popover } from "@base-ui/react/popover"
import { HoverCard } from "radix-ui"
import { useReferenceRepository } from "@/components/ReferenceScope"
import { peekPullReference, resolveReference, type ResolvedReference } from "@/lib/reference-resolver"
import { issueStatusId, STATUS_LABEL } from "@/lib/issue-search"
import { formatReference, pullTarget, type ContextReference } from "@/lib/reference-syntax"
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
  const value = result?.id === id ? result.value : peekPullReference(reference, repo)
  if (reference.kind === "pr") {
    const target = pullTarget(reference.ref, repo)
    const pull = value?.kind === "pr" ? value : null
    // Bare numbers are ambiguous. A canonical repository-qualified reference can paint immediately.
    if (!target || (!pull && reference.ref.startsWith("#"))) return <>{fallback}</>
    const state = pull ? PR[pull.state === "open" && pull.draft ? "draft" : pull.state] : { icon: "prOpen" as const, tone: "text-ink-muted", label: "Unverified" }
    const identity = `${target.repository}#${target.number}`
    const href = `https://github.com/${target.repository}/pull/${target.number}`
    return <HoverCard.Root openDelay={250} closeDelay={100}>
      <HoverCard.Trigger asChild>
        <a className="thread-reference thread-pr-reference" data-reference={formatReference({ kind: "pr", ref: identity })}
          data-pr-state={pull ? state.label.toLowerCase() : "unknown"} href={href} target="_blank" rel="noreferrer noopener"
          aria-label={`Pull request ${identity} · ${state.label}${pull ? " · " + pull.title : ""}`}
          onClick={(event) => event.stopPropagation()}>
          <Icon name={state.icon} size="micro" className={state.tone} />
          <span className={`thread-reference-key ${state.tone}`}>#{target.number}</span>
        </a>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content sideOffset={6} className="z-50 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 rounded-lg bg-raised p-3 text-xs text-ink shadow-float">
          <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate font-mono text-ink-muted">{identity}</span><span className={state.tone}>{state.label}</span></div>
          <div className="text-sm font-medium wrap-break-word">{pull?.title ?? "Metadata not verified"}</div>
          {pull?.author ? <div className="text-ink-muted">{pull.author}</div> : null}
          {pull?.headBranch && pull.baseBranch ? <div className="break-all font-mono text-ink-muted">{pull.headBranch} → {pull.baseBranch}</div> : null}
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  }
  if (!value || value.kind === "pr") return <>{fallback}</>
  if (value.kind === "jira") {
    return <a className="thread-reference" data-reference={`@jira:${value.key}`} href={value.url} target="_blank" rel="noreferrer noopener"
      title={[value.key, value.summary, value.status].filter(Boolean).join(" · ")} onClick={(event) => event.stopPropagation()}>
      <span className="thread-reference-key">{value.key}</span><Icon name="open" size="micro" className="text-ink-muted" />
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
