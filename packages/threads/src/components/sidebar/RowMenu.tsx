import { ContextMenu } from "@base-ui/react/context-menu"
import { cloneElement, useRef, type ReactElement, type TouchEvent } from "react"

import { menuFor, type MenuAction, type MenuEntry, type MenuItem, type MenuTarget } from "@/lib/menus"
import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"

// Loaded lazily (lead ruling 2026-11-28, XTRM-1160): this module and Base UI form their own chunk, imported by
// MenuRow.tsx on idle, on the first pointer or focus in the sidebar, or on the first menu gesture.
//
// The console's menu anatomy (packages/xtrm-app/src/ui/menu.tsx OptionsMenu; design note XTRM-1078 §5.2):
// popup min-w-48 rounded-[var(--thread-radius-popup)] bg-raised p-1 shadow-float, items h-8 rounded-md px-2, muted ink that turns
// to ink on highlight, a 14px muted glyph, and a right-aligned faint detail. On a narrow screen the
// popup becomes a bottom sheet (styles.css, [data-row-menu]).
const POPUP = "min-w-48 max-w-[min(22rem,calc(100vw-1rem))] rounded-[var(--thread-radius-popup)] bg-raised p-1 text-sm shadow-float outline-none"
const ITEM =
  "flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-ink-muted outline-none select-none data-[disabled]:opacity-45 data-[highlighted]:bg-hover data-[highlighted]:text-ink data-[popup-open]:bg-hover"
const DETAIL = "ml-auto max-w-52 truncate pl-4 text-xs text-ink-faint"

function Item({ item, onAction }: { item: MenuItem; onAction: (action: MenuAction) => void }) {
  return (
    <ContextMenu.Item
      disabled={item.disabled}
      onClick={() => onAction(item.action)}
      className={cn(ITEM, item.danger && "text-danger data-[highlighted]:bg-danger/10 data-[highlighted]:text-danger")}
      data-menu-item={item.id}
    >
      {item.icon ? <Icon name={item.icon} size="xs" className="shrink-0 opacity-80" /> : null}
      <span className="truncate">{item.label}</span>
      {item.detail ? <span className={cn(DETAIL, item.disabled ? "" : "font-mono")}>{item.detail}</span> : null}
    </ContextMenu.Item>
  )
}

function Entries({ entries, onAction }: { entries: MenuEntry[]; onAction: (action: MenuAction) => void }) {
  return entries.map((entry, index) => {
    if (entry.type === "separator") return <ContextMenu.Separator key={`sep-${index}`} className="mx-2 my-1 h-px bg-border-muted" />
    if (entry.type === "item") return <Item key={entry.id} item={entry} onAction={onAction} />
    return (
      <ContextMenu.SubmenuRoot key={entry.id}>
        <ContextMenu.SubmenuTrigger className={ITEM} data-menu-item={entry.id}>
          {entry.icon ? <Icon name={entry.icon} size="xs" className="shrink-0 opacity-80" /> : null}
          <span className="truncate">{entry.label}</span>
          <Icon name="chevronRight" size="micro" className="ml-auto text-ink-faint" />
        </ContextMenu.SubmenuTrigger>
        <ContextMenu.Portal>
          <ContextMenu.Positioner sideOffset={4} className="z-50 outline-none">
            <ContextMenu.Popup className={POPUP} data-row-submenu="">
              <Entries entries={entry.items} onAction={onAction} />
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.SubmenuRoot>
    )
  })
}

/**
 * One row's context menu: right-click, a 500 ms long press on touch (Base UI), and Shift+F10 or the
 * ContextMenu key through `openMenuFromKeyboard`. `trigger` is the row element itself.
 */
export function RowMenu({
  target,
  trigger,
  onAction,
}: {
  target: MenuTarget
  trigger: ReactElement
  onAction: (action: MenuAction) => void
}) {
  // A long press opens the menu while the finger is down. The browser then synthesizes mousedown and click
  // from the touchend, and that click would select the row, which closes the phone's sidebar overlay and
  // the menu with it. Cancelling the touchend while the menu is open suppresses those compatibility events.
  const open = useRef(false)
  const row = cloneElement(trigger as ReactElement<{ onTouchEnd?: (event: TouchEvent<HTMLElement>) => void }>, {
    onTouchEnd: (event: TouchEvent<HTMLElement>) => {
      if (open.current && event.cancelable) event.preventDefault()
    },
  })
  return (
    <ContextMenu.Root
      onOpenChange={(next) => {
        open.current = next
      }}
    >
      <ContextMenu.Trigger render={row} />
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="z-50 outline-none" data-row-menu-positioner="">
          <ContextMenu.Popup className={POPUP} data-row-menu={target.kind}>
            <Entries entries={menuFor(target)} onAction={onAction} />
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  )
}
