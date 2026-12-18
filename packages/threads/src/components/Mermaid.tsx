import { memo, useEffect, useRef, useState } from "react"

import { renderDiagram, watchTheme } from "@/lib/mermaid"
import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"

/**
 * A ```mermaid fence in a reply, drawn (operator, 2026-12-04).
 *
 * The block is a peer of the code frame, not a picture pasted into prose: same frame, same header
 * row, same copy action, so a diagram sits in the rhythm of the code around it. It adds one toggle
 * the code frame has no use for, fit or original size, because a wide diagram in the lane is where a
 * reader either wants the whole shape or wants legible words, and only they know which.
 *
 * Three states on top of that, and each one shows the fence's own source rather than a spinner or an
 * empty box: waiting to be near, drawing, and failed. The source is what a reader can act on in all
 * three — they can read it, copy it, or see what mermaid choked on — and the first draw is the only
 * moment a reader sees it, since a redraw keeps the previous drawing on screen.
 *
 * The library is imported on demand (`src/lib/mermaid.ts`) and the diagram is drawn only when the
 * block is near the viewport, so a long transcript with one diagram in it pays nothing up front. A
 * theme or palette change redraws it in place against the new tokens.
 */
export const MermaidFrame = memo(function MermaidFrame({ source }: { source: string }) {
  const host = useRef<HTMLDivElement | null>(null)
  const [svg, setSvg] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [near, setNear] = useState(false)
  const [drawing, setDrawing] = useState(false)
  const [fit, setFit] = useState(false)
  /** Bumped by a theme change; the draw effect below re-runs against the new tokens. */
  const [epoch, setEpoch] = useState(0)

  useEffect(() => {
    if (near) return
    const node = host.current
    if (!node || typeof IntersectionObserver === "undefined") {
      setNear(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true)
      },
      { rootMargin: "400px 0px" },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [near])

  useEffect(() => watchTheme(() => setEpoch((value) => value + 1)), [])

  useEffect(() => {
    if (!near) return
    let live = true
    setDrawing(true)
    renderDiagram(source).then(
      (drawn) => {
        if (!live) return
        setSvg(drawn)
        setFailure(null)
        setDrawing(false)
      },
      (error: unknown) => {
        if (!live) return
        setSvg(null)
        setFailure(error instanceof Error ? error.message : String(error))
        setDrawing(false)
      },
    )
    return () => {
      live = false
    }
  }, [near, source, epoch])

  return (
    <div ref={host} className="xtrm-code xtrm-diagram my-[0.7rem] overflow-hidden rounded-[var(--thread-radius-code)] leading-snug">
      <div
        data-action-row="code"
        className="flex items-center justify-between gap-2 pt-1 pr-1 pl-3 whitespace-nowrap select-none"
      >
        <span className="min-w-0 truncate font-mono text-2xs text-ink-muted">
          {/* The label carries the one line of state the frame has, so the row stays one line and the
              body stays the fence's own source until there is a drawing to show. */}
          {failure ? (
            "mermaid · not drawn"
          ) : drawing && !svg ? (
            <span className="xtrm-shimmer">mermaid</span>
          ) : (
            "mermaid"
          )}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {svg ? (
            <button
              type="button"
              onClick={() => setFit((value) => !value)}
              aria-label={fit ? "Original size" : "Fit to width"}
              aria-pressed={fit}
              className={cn(
                "rounded-sm p-1 text-ink-muted hover:bg-hover hover:text-ink",
                fit && "bg-control text-ink",
              )}
            >
              <Icon name={fit ? "shrink" : "expand"} size="text" />
            </button>
          ) : null}
          <CopySource text={source} />
        </div>
      </div>

      {svg ? (
        <div
          data-diagram="drawn"
          data-fit={fit ? "true" : "false"}
          className="scrollbar-thin overflow-x-auto px-3 pt-1 pb-3"
          // Mermaid sanitises its own output at `securityLevel: "strict"` (a DOMPurify pass), and the
          // markup is mermaid's, never the reply's. A reply CAN change rendering through a directive
          // (`%%{init: ...}%%`), including `htmlLabels: true`, which puts label text in a
          // foreignObject and lets a remote `<img src>` fetch — mermaid strips event handlers and
          // scripts, so this is a privacy leak for a hostile reply, not script execution.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre className="scrollbar-thin m-0 overflow-x-auto bg-transparent px-3 pt-1 pb-2.5 font-mono text-xs leading-relaxed text-ink">
          <code className="bg-transparent p-0 text-[inherit]">{source}</code>
        </pre>
      )}

      {failure ? (
        <p data-diagram="failed" className="m-0 border-t border-border-muted px-3 py-1.5 text-2xs text-ink-muted">
          Shown as source: {failure}
        </p>
      ) : null}
    </div>
  )
})

/** Copy takes the source, not the drawing: the source is what a reader can use again. */
function CopySource({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true)
            window.setTimeout(() => setCopied(false), 1_400)
          },
          () => undefined,
        )
      }}
      aria-label="Copy diagram source"
      className="rounded-sm p-1 text-ink-muted hover:bg-hover hover:text-ink"
    >
      <Icon name={copied ? "check" : "copy"} size="text" />
    </button>
  )
}
