import { Children, isValidElement, memo, type ReactElement, type ReactNode } from "react"
import ReactMarkdown, { defaultUrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"

import { CodeFrame } from "@/components/CodeBlock"
import { MermaidFrame } from "@/components/Mermaid"
import { isMermaidLanguage } from "@/lib/mermaid"
import { ReferenceChip } from "@/components/ReferenceChip"
import { githubPullUrl, referenceFromHref, remarkReferences } from "@/lib/reference-syntax"

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (isValidElement(node)) return textOf((node as ReactElement<{ children?: ReactNode }>).props.children)
  return ""
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="xtrm-prose min-w-0 text-read">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkReferences]}
        urlTransform={(url) => referenceFromHref(url) ? url : defaultUrlTransform(url)}
        components={{
          a: ({ href, children }) => {
            const reference = referenceFromHref(href)
            if (reference) return <ReferenceChip reference={reference} fallback={children} />
            const pull = href && githubPullUrl(href)
            // Preserve authored link labels. A pasted canonical GitHub URL can be enriched.
            if (pull && textOf(children) === href) return <ReferenceChip reference={{ kind: "pr", ref: `${pull.repository}#${pull.number}` }} fallback={<a href={href} target="_blank" rel="noreferrer noopener">{children}</a>} />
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
