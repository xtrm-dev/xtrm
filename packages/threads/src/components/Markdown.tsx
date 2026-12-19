import { Children, isValidElement, memo, type ReactElement, type ReactNode } from "react"
import ReactMarkdown, { defaultUrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"

import { CodeFrame } from "@/components/CodeBlock"
import { MermaidFrame } from "@/components/Mermaid"
import { isMermaidLanguage } from "@/lib/mermaid"
import { ReferenceChip } from "@/components/ReferenceChip"
import type { InspectorRef } from "@/lib/inspector-overview"
import { githubPullUrl, referenceFromHref, remarkReferences, type ContextReference } from "@/lib/reference-syntax"

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (isValidElement(node)) return textOf((node as ReactElement<{ children?: ReactNode }>).props.children)
  return ""
}

export const Markdown = memo(function Markdown({ text, onInspectReference }: { text: string; onInspectReference?: (ref: InspectorRef) => void }) {
  // ReferenceChip emits only verified pr/issue references to onInspect; jira/gh-issue
  // and provider-unknown keys keep their external/popover behaviour.
  const inspect: ((reference: ContextReference) => void) | undefined = onInspectReference
    ? (reference) => { if (reference.kind === "pr" || reference.kind === "issue") onInspectReference({ kind: reference.kind, ref: reference.ref }) }
    : undefined
  return (
    <div className="xtrm-prose min-w-0 text-read">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkReferences]}
        urlTransform={(url) => referenceFromHref(url) ? url : defaultUrlTransform(url)}
        components={{
          a: ({ href, children }) => {
            const reference = referenceFromHref(href)
            if (reference) return <ReferenceChip reference={reference} fallback={children} onInspect={inspect} />
            const pull = href && githubPullUrl(href)
            // Preserve authored link labels. A pasted canonical GitHub URL can be enriched.
            if (pull && textOf(children) === href) return <ReferenceChip reference={{ kind: "pr", ref: `${pull.repository}#${pull.number}` }} fallback={<a href={href} target="_blank" rel="noreferrer noopener">{children}</a>} onInspect={inspect} />
            return <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
          },
          table: ({ children }) => (
            <div className="md-table scrollbar-thin">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => {
            const child = Children.toArray(children)[0]
            const className = isValidElement(child)
              ? ((child as ReactElement<{ className?: string }>).props.className ?? "")
              : ""
            const language = /language-([\w+#-]+)/.exec(className)?.[1]
            const source = textOf(children).replace(/\n$/, "")
            // A ```mermaid fence is a diagram, not source (operator, 2026-12-04).
            if (isMermaidLanguage(language)) return <MermaidFrame source={source} />
            return <CodeFrame text={source} language={language} />
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
