import { useEffect, useRef, useState } from "react"

import { isShortcutSuppressed } from "@/shell/layout"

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

/**
 * Clicking an agent message accent-highlights it and every other loaded message from the
 * same sender (XTRM-1350, replacing the far-left chain lines), so the sender's messages
 * stay findable while scrolling. Clicking the same sender again, clicking outside any
 * message, or Escape clears. Hover highlights nothing.
 */
export function AgentMessageHighlight({ scopeKey }: { scopeKey: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [pinned, setPinned] = useState<{ key: string; root: HTMLElement } | null>(null)

  useEffect(() => {
    setPinned(null)
  }, [scopeKey])

  useEffect(() => {
    const content = rootRef.current?.parentElement
    if (!content) return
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
      if (key) setPinned((previous) => (previous?.key === key ? null : { key, root }))
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isShortcutSuppressed(event.target)) return
      setPinned(null)
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("click", onClick)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("click", onClick)
      document.removeEventListener("keydown", onKey)
    }
  }, [scopeKey])

  useEffect(() => {
    const content = rootRef.current?.parentElement
    if (!content) return
    const apply = () => {
      for (const root of content.querySelectorAll<HTMLElement>("[data-agent-highlight]")) {
        if (!pinned || !root.isConnected || root.dataset.transcriptAgentKey !== pinned.key) delete root.dataset.agentHighlight
      }
      if (!pinned) return
      for (const root of content.querySelectorAll<HTMLElement>("[data-transcript-agent-key]")) {
        if (root.dataset.transcriptAgentKey !== pinned.key) continue
        // Identity, not position: the selected marker stays on the clicked element
        // even when earlier history prepends rows above it.
        root.dataset.agentHighlight = root === pinned.root ? "selected" : "matched"
      }
    }
    apply()
    if (!pinned) return
    const mutation = new MutationObserver(apply)
    mutation.observe(content, { childList: true, subtree: true })
    return () => {
      mutation.disconnect()
      for (const root of content.querySelectorAll<HTMLElement>("[data-agent-highlight]")) delete root.dataset.agentHighlight
    }
  }, [pinned, scopeKey])

  return (
    <div
      ref={rootRef}
      data-testid="agent-message-highlight"
      data-agent-key={pinned?.key ?? undefined}
      data-pinned={pinned ? "true" : undefined}
      aria-hidden="true"
    />
  )
}
