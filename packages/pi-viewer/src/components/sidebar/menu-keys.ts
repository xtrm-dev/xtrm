import type { KeyboardEvent } from "react"

/**
 * Shift+F10 and the ContextMenu key open the row's menu at its bottom-left (t3code contextMenuSource.ts).
 * Returns true when it handled the key.
 */
export function openMenuFromKeyboard(event: KeyboardEvent<HTMLElement>): boolean {
  if (!(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return false
  event.preventDefault()
  event.stopPropagation()
  const target = event.currentTarget
  const rect = target.getBoundingClientRect()
  target.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 12, clientY: rect.bottom - 2, button: 2 }),
  )
  return true
}
