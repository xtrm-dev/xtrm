import { useEffect, useState, type ReactNode } from "react"
import { Popover } from "@base-ui/react/popover"
import { HoverCard } from "radix-ui"
import { useReferenceRepository } from "@/components/ReferenceScope"
import { peekPullReference, resolveReference, type ResolvedReference } from "@/lib/reference-resolver"
import { issueStatusId, STATUS_LABEL, type IssueRow } from "@/lib/issue-search"
import { formatReference, pullTarget, type ContextReference } from "@/lib/reference-syntax"
import { Icon } from "@/shell/icon"

const PR = {
  open: { icon: "prOpen", tone: "text-pr-open", label: "Open" },
  draft: { icon: "prDraft", tone: "text-pr-draft", label: "Draft" },
  closed: { icon: "prClosed", tone: "text-pr-closed", label: "Closed" },
  merged: { icon: "prMerged", tone: "text-pr-merged", label: "Merged" },
} as const

export function ReferenceChip({ reference, fallback, onInspect }: { reference: ContextReference; fallback: ReactNode; onInspect?: (reference: ContextReference) => void }) {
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
    // Reserve the same neutral glyph/number slot even before scope or metadata arrives.
    // A bare number is not a verified PR until GitHub confirms it, so it must not link before then.
    const bare = /^#([1-9]\d*)$/.exec(reference.ref)
    const candidate = bare ? Number(bare[1]) : null
    const number = target?.number ?? candidate
    if (number === null || !Number.isSafeInteger(number) || number <= 0) return <>{fallback}</>
    const state = pull ? PR[pull.state === "open" && pull.draft ? "draft" : pull.state] : { icon: "prOpen" as const, tone: "text-ink-muted", label: "Unverified" }
    const contents = <><Icon name={state.icon} size="micro" className={state.tone} />
      <span className={`thread-reference-key ${state.tone}`}>#{number}</span></>
    if (!target || (bare && !pull)) return (
      <span className="thread-reference thread-pr-reference" data-pr-number={number} data-pr-state="unknown"
        title={target ? "Pull request not verified" : "Repository not known"}>{contents}</span>
    )
    const identity = `${target.repository}#${target.number}`
    const href = `https://github.com/${target.repository}/pull/${target.number}`
    return <HoverCard.Root openDelay={250} closeDelay={100}>
      <HoverCard.Trigger asChild>
        <a className="thread-reference thread-pr-reference" data-reference={formatReference({ kind: "pr", ref: identity })}
          data-pr-number={number} data-pr-state={pull ? state.label.toLowerCase() : "unknown"} href={href} target="_blank" rel="noreferrer noopener"
          aria-label={`Pull request ${identity} · ${state.label}${pull ? " · " + pull.title : ""}`}
          onClick={(event) => {
            event.stopPropagation()
            if (onInspect && !(event.metaKey || event.ctrlKey || event.shiftKey)) {
              event.preventDefault()
              onInspect({ kind: "pr", ref: identity })
            }
          }}
          onAuxClick={(event) => {
            if (!onInspect || event.button !== 1) return
            event.preventDefault(); event.stopPropagation(); window.open(href, "_blank", "noreferrer")
          }}>
          {contents}
        </a>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content sideOffset={6} className="z-50 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 rounded-[var(--thread-radius-popup)] bg-raised p-3 text-xs text-ink shadow-float">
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
  // Only a verified Substrate issue reaches here, so a bare `key` reference inspects
  // as the canonical issue, not as the provider-unknown prose form.
  return <SubstrateReferenceChip issue={value.issue} onInspect={onInspect} />
}

/** Same compact preview in hover and in the existing click-open read-only popover. */
function SubstratePreview({ issue }: { issue: IssueRow }) {
  const state = issueStatusId(issue)
  const tone = state === "blocked" ? "text-danger" : state === "ready" || state === "done" ? "text-success" : state === "in_progress" ? "text-accent-ink" : "text-ink-muted"
  const facts = [issue.kind, issue.priority != null ? `P${issue.priority}` : null, issue.scrutiny, issue.revision != null ? `rev ${issue.revision}` : null].filter(Boolean)
  return <>
    <div className="flex items-center justify-between gap-2">
      <span className="min-w-0 truncate font-mono text-ink-muted">{issue.locator || issue.ref}</span>
      <span className={`shrink-0 ${tone}`}>{STATUS_LABEL[state]}</span>
    </div>
    <div className="text-sm font-medium wrap-break-word">{issue.title}</div>
    {issue.locator && issue.locator !== issue.ref ? <div className="font-mono text-ink-muted">{issue.ref}</div> : null}
    {facts.length ? <div className="flex flex-wrap gap-x-2 gap-y-1 text-ink-muted">{facts.join(" · ")}</div> : null}
    {issue.parentRef ? <div className="wrap-break-word text-ink-muted">Parent: <span className="font-mono">{issue.parentRef}</span></div> : null}
    {issue.blockedBy.length ? <div className="wrap-break-word text-ink-muted">Blocked by: <span className="font-mono">{issue.blockedBy.join(", ")}</span></div> : null}
    {issue.claim && issue.claim !== "none" ? <div className="text-ink-muted">Claim: {issue.claim}</div> : null}
  </>
}

const ISSUE_PREVIEW_CLASS = "z-50 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 rounded-[var(--thread-radius-popup)] bg-raised p-3 text-xs text-ink shadow-float"

function SubstrateReferenceChip({ issue, onInspect }: { issue: IssueRow; onInspect?: (reference: ContextReference) => void }) {
  const [clicked, setClicked] = useState(false)
  const [hovered, setHovered] = useState(false)
  const label = `${issue.ref} · ${issue.title} · ${STATUS_LABEL[issueStatusId(issue)]}`
  return <Popover.Root open={clicked} onOpenChange={(open) => { if (onInspect) return; setClicked(open); setHovered(false) }}>
    <HoverCard.Root open={hovered && !clicked} onOpenChange={(open) => { if (!clicked) setHovered(open) }} openDelay={250} closeDelay={100}>
      <HoverCard.Trigger asChild>
        <Popover.Trigger type="button" className="thread-reference" data-reference={`@issue:${issue.ref}`}
          aria-label={label} onClick={(event) => { event.stopPropagation(); if (onInspect) onInspect({ kind: "issue", ref: issue.ref }) }}>
          {issue.locator && issue.locator !== issue.ref ? <span className="thread-reference-repo">{issue.locator}</span> : null}
          <span className="thread-reference-key">{issue.ref}</span>
        </Popover.Trigger>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content data-substrate-preview="" sideOffset={6} className={ISSUE_PREVIEW_CLASS}>
          <SubstratePreview issue={issue} />
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
    <Popover.Portal>
      <Popover.Positioner sideOffset={6} className="z-50">
        <Popover.Popup data-substrate-preview="" className={ISSUE_PREVIEW_CLASS}>
          <SubstratePreview issue={issue} />
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}
