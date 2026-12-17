import { useEffect, useState, type ReactNode } from "react"
import { issueContractFacts, pullBranchFact, pullCommitFact, checkLabel, reviewLabel, mergeableText, conversationUnavailable } from "../../../../xtrm-app/src/inspector/entity-facts.ts"
import type { IssueDetail, PullRequestDetail } from "../../../../xtrm-app/src/adapters/types.ts"
import { issueStatusId, STATUS_LABEL } from "@/lib/issue-search"
import { relativeAge } from "@/lib/format"
import { Icon } from "@/shell/icon"
import type { InspectorRef } from "@/lib/inspector-overview"
import { inspectorDetail, type InspectorDetail } from "./detail-api"

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="thread-inspector-detail-section"><h3>{title}</h3>{children}</section>
}
function Fields({ rows }: { rows: Array<[string, ReactNode]> }) {
  return <dl className="thread-inspector-fields">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? "Unknown"}</dd></div>)}</dl>
}
function RefLink({ target, children, onInspect }: { target: InspectorRef; children: ReactNode; onInspect: (ref: InspectorRef) => void }) {
  return <button type="button" className="thread-inspector-row" onClick={() => onInspect(target)}>{children}<Icon name="chevronRight" size="micro" className="ml-auto shrink-0 text-ink-faint" /></button>
}
function IssueBody({ issue, onInspect }: { issue: IssueDetail; onInspect: (ref: InspectorRef) => void }) {
  const state = STATUS_LABEL[issueStatusId(issue)]
  const links = issue.pullRequests.filter(p => p.repository && p.number > 0)
  return <>
    <div className="thread-inspector-detail-title"><span className="font-mono text-xs text-ink-muted">{issue.locator === issue.ref ? issue.ref : `${issue.locator} · ${issue.ref}`}</span><h2>{issue.title}</h2><span className="text-xs text-ink-muted">{state} · {issue.kind}</span></div>
    <Section title="Overview"><Fields rows={[
      ["Revision", issue.revision], ["Owner", issue.claim?.holder ?? "Unassigned"], ["Readiness", state],
      ["Dispatchable", issue.dispatchable ? "Yes" : "No"], ["Lifecycle", issue.lifecycle],
      ...(issue.reasons.length ? [["Reasons", issue.reasons.join("; ")] as [string, string]] : []),
    ]} /></Section>
    {links.length > 0 && <Section title="Linked pull requests">{links.map(p => <RefLink key={p.id} target={{ kind: "pr", ref: `${p.repository}#${p.number}` }} onInspect={onInspect}><span className="font-mono">#{p.number}</span><span className="min-w-0 flex-1 truncate">{p.title || p.repository}</span><span className="text-ink-muted">{p.relation === "created_from" ? "Delivery" : "Mentioned"}</span></RefLink>)}</Section>}
    <Section title="Contract">{issueContractFacts(issue).map(f => f.lines.length ? <div key={f.key} className="thread-inspector-contract"><h4>{f.label}</h4>{f.prose ? <p>{f.lines[0]}</p> : <ul>{f.lines.map((line, i) => <li key={i}>{line}</li>)}</ul>}</div> : null)}</Section>
    <Section title="Journal">{issue.journalError ? <p className="text-ink-muted">{issue.journalError}</p> : issue.journal.length ? issue.journal.map(j => <div key={j.id} className="thread-inspector-entry"><div className="flex items-center justify-between gap-2 text-xs text-ink-muted"><span>{j.kind} · {j.sequence}</span><time title={new Date(j.createdAt).toLocaleString()}>{relativeAge(j.createdAt)}</time></div><p>{j.unreadable ? "Entry unreadable" : j.summary || "No summary recorded"}</p></div>) : <p className="text-ink-muted">No journal entries in the loaded window.</p>}</Section>
    {(issue.parent || issue.children.length > 0 || issue.blockers.length > 0) && <Section title="Lineage">{[...(issue.parent ? [issue.parent] : []), ...issue.children, ...issue.blockers].map(link => <RefLink key={link.id} target={{ kind: "issue", ref: link.ref }} onInspect={onInspect}><span className="font-mono">{link.ref}</span><span className="min-w-0 flex-1 truncate">{link.title}</span></RefLink>)}</Section>}
    <Section title="Provenance"><Fields rows={[["Attestation", issue.provenance.attestation?.outcome ?? "Unknown"], ["Bindings", issue.provenance.bindings.length], ["Receipts", issue.provenance.receipts.length], ["Checkpoints", issue.provenance.checkpoints.length], ["Closure", issue.closure.closed ? issue.closure.outcome ?? "Closed" : "Open"]]} /></Section>
  </>
}
function PullBody({ pull, target }: { pull: PullRequestDetail; target: InspectorRef }) {
  const unavailable = new Set(pull.unavailableSections)
  const state = pull.state === "open" && pull.draft ? "Draft" : pull.state
  const safeUrl = /^https:\/\/github\.com\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/pull\/[1-9]\d*$/.test(pull.url) ? pull.url : null
  return <>
    <div className="thread-inspector-detail-title"><div className="flex items-center justify-between gap-2"><span className="font-mono text-xs text-ink-muted">{target.ref}</span>{safeUrl && <a className="text-xs text-ink-muted hover:text-ink" target="_blank" rel="noreferrer noopener" href={safeUrl}>GitHub <Icon name="open" size="micro" className="inline" /></a>}</div><h2>{pull.title}</h2><p className="text-xs text-ink-muted">{state} · {pullBranchFact(pull)}</p></div>
    <Section title="Overview"><Fields rows={[
      ["Checks", checkLabel(pull.checks)], ["Review", reviewLabel(pull.review)], ["Mergeable", mergeableText(pull.mergeable, pull.mergeableState) ?? "Unknown"],
      ["Commits", pullCommitFact(pull)], ["Author", pull.author], ["Updated", relativeAge(Date.parse(pull.updatedAt)) || "Unknown"],
      ["Files changed", pull.changedFiles ?? "Unknown"],
    ]} /></Section>
    {pull.body && <Section title="Description"><p className="whitespace-pre-wrap wrap-break-word">{pull.body}</p></Section>}
    <Section title="Reviews">{unavailable.has("reviews") ? <p className="text-ink-muted">Reviews incomplete or unavailable.</p> : pull.reviews.length ? pull.reviews.map(r => <div key={r.id} className="thread-inspector-entry"><div className="flex items-center justify-between gap-2 text-xs"><span>{r.author}</span><span className="text-ink-muted">{reviewLabel(r.state)}</span></div>{r.body && <p>{r.body}</p>}</div>) : <p className="text-ink-muted">No reviews.</p>}</Section>
    <Section title="Conversation">{conversationUnavailable(pull.unavailableSections) ? <p className="text-ink-muted">Conversation incomplete or unavailable.</p> : [...pull.conversationComments.map(c => ({ ...c, label: c.author, key: `comment:${c.id}` })), ...pull.reviewComments.map(c => ({ ...c, label: `${c.author} · ${c.path}`, key: `review:${c.id}` }))].sort((a,b) => a.createdAt.localeCompare(b.createdAt)).map(c => <div key={c.key} className="thread-inspector-entry"><span className="text-xs text-ink-muted">{c.label}</span><p>{c.body}</p></div>)}</Section>
    <Section title="Files changed">{unavailable.has("files") ? <p className="text-ink-muted">File summary incomplete or unavailable.</p> : pull.files.slice(0,30).map(f => <div key={f.filename} className="thread-inspector-row"><span className="min-w-0 flex-1 truncate font-mono text-2xs" title={f.filename}>{f.filename}</span><span className="text-diff-add">+{f.additions}</span><span className="text-diff-del">−{f.deletions}</span></div>)}{!unavailable.has("files") && pull.files.length > 30 && <p className="text-ink-muted">{pull.files.length - 30} more files on GitHub.</p>}</Section>
  </>
}
export function EntityDetails({ target, onInspect, linkedIssues }: { target: InspectorRef; onInspect: (ref: InspectorRef) => void; linkedIssues: string[] }) {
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
  if (result.detail?.kind === "issue") return <IssueBody issue={result.detail.data} onInspect={onInspect} />
  if (result.detail?.kind === "pr") return <><PullBody pull={result.detail.data} target={target} />{linkedIssues.length > 0 && <Section title="Linked Substrate issues">{linkedIssues.map(ref => <RefLink key={ref} target={{ kind: "issue", ref }} onInspect={onInspect}><span className="font-mono">{ref}</span></RefLink>)}</Section>}</>
  return null
}
