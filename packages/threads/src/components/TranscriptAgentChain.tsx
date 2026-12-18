import { useEffect, useLayoutEffect, useRef, useState } from "react"

import { isShortcutSuppressed } from "@/shell/layout"

const ELBOW_RADIUS = 8

interface ChainGeometry {
  key: string
  points: number
  spine: string
  branches: string[]
  radius: number
}

function messageKey(el: Element | null): string | null {
  const root = el?.closest<HTMLElement>("[data-transcript-agent-key]")
  return root?.dataset.transcriptAgentKey ?? null
}

function messageSurface(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  const root = target.closest<HTMLElement>("[data-transcript-agent-key]")
  if (!root) return null
  const surface = target.closest(".transcript-bubble-wrap, .transcript-message-rail, [data-slot='agent-mark']")
  return surface && root.contains(surface) ? root : null
}

function interactive(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest("a, button, input, textarea, select, summary, [role='button'], [role='link'], [contenteditable='true']")
}

function sameGeometry(a: ChainGeometry, b: ChainGeometry): boolean {
  return a.key === b.key && a.points === b.points && a.spine === b.spine && a.radius === b.radius && a.branches.length === b.branches.length && a.branches.every((path, index) => path === b.branches[index])
}

function measureChain(content: HTMLElement, key: string): ChainGeometry | null {
  const contentBox = content.getBoundingClientRect()
  const marks: Array<{ left: number; centerY: number; width: number; height: number; run: number }> = []
  for (const root of Array.from(content.querySelectorAll<HTMLElement>("[data-transcript-agent-key]"))) {
    if (root.dataset.transcriptAgentKey !== key) continue
    const mark = root.querySelector<HTMLElement>('[data-slot="agent-mark"]')
    if (!mark) continue
    const box = mark.getBoundingClientRect()
    const bubble = root.querySelector<HTMLElement>(".transcript-bubble-wrap")?.getBoundingClientRect()
    const left = box.left - contentBox.left
    // The branch runs left by the avatar width, capped by the rendered distance to the bubble.
    const bubbleLeft = bubble ? bubble.left - contentBox.left : left + box.width + 12
    const run = Math.min(bubbleLeft - left, box.width)
    if (box.width <= 0 || box.height <= 0 || !Number.isFinite(run) || run <= 0) continue
    marks.push({ left, centerY: box.top - contentBox.top + box.height / 2, width: box.width, height: box.height, run })
  }
  marks.sort((a, b) => a.centerY - b.centerY)

  if (marks.length < 2) return null

  const minLeft = Math.min(...marks.map((mark) => mark.left))
  const railX = Math.max(0, Math.min(...marks.map((mark) => mark.left - mark.run)))
  const span = minLeft - railX
  const radius = Math.max(1, Math.min(ELBOW_RADIUS, span / 3))
  const elbowX = railX + radius
  const branch = (mark: (typeof marks)[number]) => {
    const joinY = mark.centerY - radius
    return `M ${railX.toFixed(2)} ${joinY.toFixed(2)} Q ${railX.toFixed(2)} ${mark.centerY.toFixed(2)} ${elbowX.toFixed(2)} ${mark.centerY.toFixed(2)} L ${mark.left.toFixed(2)} ${mark.centerY.toFixed(2)}`
  }
  const spine = `M ${railX.toFixed(2)} ${(marks[0].centerY - radius).toFixed(2)} L ${railX.toFixed(2)} ${(marks[marks.length - 1].centerY - radius).toFixed(2)}`
  return { key, points: marks.length, spine, branches: marks.map(branch), radius }
}

/**
 * Hovering an agent message draws a dashed thread between every loaded message from that sender.
 * The SVG is measured from the rendered agent marks, so it follows the transcript across wraps,
 * folds, resize and earlier-history loads. Clicking a bubble pins the chain.
 */
export function TranscriptAgentChain({ scopeKey }: { scopeKey: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const [pinned, setPinned] = useState<string | null>(null)
  const [geometry, setGeometry] = useState<ChainGeometry | null>(null)
  const active = hovered ?? pinned

  useEffect(() => {
    setHovered(null)
    setPinned(null)
  }, [scopeKey])

  useEffect(() => {
    const content = rootRef.current?.parentElement
    if (!content) return
    const onOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return
      const root = messageSurface(event.target)
      setHovered(root ? messageKey(root) : null)
    }
    const clearHover = () => setHovered(null)
    let pressedWithSelection = false
    const onPointerDown = (event: PointerEvent) => {
      const root = messageSurface(event.target)
      const selection = window.getSelection()
      pressedWithSelection = !!(root && selection && !selection.isCollapsed && selection.toString().trim() && selection.anchorNode && selection.focusNode && root.contains(selection.anchorNode) && root.contains(selection.focusNode))
    }
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      const root = messageSurface(target)
      if (!root) {
        pressedWithSelection = false
        setPinned(null)
        return
      }
      if (interactive(target)) return
      if (pressedWithSelection) {
        pressedWithSelection = false
        return
      }
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed && selection.toString().trim() && selection.anchorNode && root.contains(selection.anchorNode)) return
      const key = messageKey(root)
      if (key) setPinned((previous) => (previous === key ? null : key))
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isShortcutSuppressed(event.target)) return
      setPinned(null)
    }
    content.addEventListener("pointerover", onOver)
    content.addEventListener("pointerleave", clearHover)
    content.addEventListener("pointercancel", clearHover)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("click", onClick)
    document.addEventListener("keydown", onKey)
    return () => {
      content.removeEventListener("pointerover", onOver)
      content.removeEventListener("pointerleave", clearHover)
      content.removeEventListener("pointercancel", clearHover)
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("click", onClick)
      document.removeEventListener("keydown", onKey)
    }
  }, [scopeKey])

  useLayoutEffect(() => {
    const content = rootRef.current?.parentElement
    if (!content || !active) {
      setGeometry(null)
      return
    }
    let frame = 0
    const measure = () => {
      frame = 0
      setGeometry((previous) => {
        const next = measureChain(content, active)
        return previous && next && sameGeometry(previous, next) ? previous : next
      })
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()

    const resize = new ResizeObserver(schedule)
    const observed = new Set<Element>()
    const observeMessages = () => {
      for (const root of content.querySelectorAll<HTMLElement>("[data-transcript-agent-key]")) {
        if (observed.has(root)) continue
        observed.add(root)
        resize.observe(root)
        const mark = root.querySelector('[data-slot="agent-mark"]')
        if (mark && !observed.has(mark)) {
          observed.add(mark)
          resize.observe(mark)
        }
      }
    }
    observeMessages()
    resize.observe(content)

    const mutation = new MutationObserver((entries) => {
      if (!entries.some((entry) => !rootRef.current?.contains(entry.target))) return
      observeMessages()
      schedule()
    })
    mutation.observe(content, { childList: true, subtree: true, characterData: true })
    window.addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      mutation.disconnect()
      window.removeEventListener("resize", schedule)
    }
  }, [active, scopeKey])

  const shown = active && geometry?.key === active ? geometry : null
  return (
    <div
      ref={rootRef}
      className="transcript-agent-chain"
      data-testid="transcript-agent-chain"
      data-agent-key={active ?? undefined}
      data-agent-points={shown?.points ?? undefined}
      data-agent-chain-radius={shown?.radius ?? undefined}
      data-pinned={active && pinned === active ? "true" : undefined}
      aria-hidden="true"
    >
      {shown ? (
        <svg className="transcript-agent-chain-svg" width="100%" height="100%" focusable="false" aria-hidden="true">
          <g className="transcript-agent-chain-stroke" data-agent-chain-key={active}>
            {shown.branches.map((d, index) => <path key={index} data-agent-chain-branch="" d={d} />)}
            <path data-agent-chain-spine="" d={shown.spine} />
          </g>
        </svg>
      ) : null}
    </div>
  )
}
