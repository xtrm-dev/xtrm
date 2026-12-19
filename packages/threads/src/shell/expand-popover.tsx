import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Popover } from "@base-ui/react/popover"

import { cn } from "@/lib/utils"

/**
 * A popover that expands out of its trigger (XTRM-1099, ported from packages/xtrm-app on 2026-12-01
 * so the threads sidebar can wear the console's bottom popover before the two apps merge).
 *
 * The popup opens on the same side as a normal popover, but its positioner sits on the trigger
 * rect (`sideOffset` = -anchor height) and its width is the anchor width. The trigger row is
 * rendered again inside the popup as the panel header, so the popup box is the trigger box and the
 * panel grows out of its outer edge. One shell spans the header and the panel and carries the
 * caller's background, radius and shadow, so the open popover reads as the trigger itself growing:
 * there is no second box, no seam at the trigger edge, and the header paints no colour of its own
 * (XTRM-1136). Height
 * animates with `grid-template-rows` (no `scaleY`) and opacity in the same 180 ms ease-out;
 * `prefers-reduced-motion` removes both transitions.
 *
 * The animation itself lives in `src/styles.css` under `[data-expand-popover]`, because the
 * starting/ending values come from Base UI's `data-starting-style` / `data-ending-style`.
 *
 * There is no detached variant: the console has no collapsed icon rail (the sidebar collapses to
 * zero extent, so neither trigger is rendered), and the operator asked for an expanding popover in
 * every state the component can appear in. The threads sidebar follows the same rule.
 *
 * The header is painted over the trigger, so it must not eat the pointer: the popup box and the
 * header are `pointer-events-none` (only the panel surface is interactive). A second press on the
 * row that opened the panel therefore reaches the trigger and closes it, as it did before the
 * change. The header is `aria-hidden` (out of the accessibility tree) and `inert` (out of the tab
 * order and unfocusable, even if a caller passes a row with a control).
 */
export function ExpandPopover({
  side,
  label,
  open,
  onOpenChange,
  row,
  triggerClassName,
  popupClassName,
  bodyClassName,
  maxHeight,
  maxViewportFraction,
  triggerRef: externalTriggerRef,
  triggerProps,
  manageFinalFocus = false,
  attached = false,
  onPanelGeometry,
  children,
}: {
  side: "top" | "bottom";
  /** Accessible name for the trigger and for the dialog. */
  label: string;
  open: boolean;
  onOpenChange: (open: boolean, reason?: string) => void;
  /** Trigger content. Rendered in the trigger and again, verbatim, as the panel header. */
  row: ReactNode | ((state: { open: boolean }) => ReactNode);
  /** The trigger element's classes; the header copy reuses them so both boxes measure identically. */
  triggerClassName: string;
  /**
   * The shell behind the header and the body: background, shadow, text colour and radius. It spans
   * the trigger row and the panel as one shape, so the caller passes a plain `rounded-*` for all
   * corners. The popup box itself is always the trigger rect.
   */
  popupClassName?: string;
  /** Classes for the content box under the header (padding, gaps). */
  bodyClassName?: string;
  /**
   * The panel's own height cap in px. The panel scrolls at the smaller of this and the room beside the
   * trigger, so a long list stays a short panel with one scroller (XTRM-1136).
   */
  maxHeight?: number;
  /** Optional fraction of viewport height, recomputed on resize. */
  maxViewportFraction?: number;
  /** Optional caller-owned trigger for focus restoration and semantic attributes. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  triggerProps?: Pick<ComponentPropsWithoutRef<"button">, "aria-disabled" | "tabIndex" | "onFocus" | "onBlur"> & {
    [key: `data-${string}`]: string | undefined;
  };
  /** Caller restores focus after dismissal or follow-up actions. */
  manageFinalFocus?: boolean;
  /**
   * Opt-in composer-dock variant: the panel is painted by the dock's shared surface instead of
   * owning a second glass plane. Geometry is reported for that surface extension.
   */
  attached?: boolean;
  onPanelGeometry?: (geometry: { active: boolean; height: number } | null) => void;
  children: ReactNode;
}) {
  const content = typeof row === "function" ? row({ open }) : row;

  const localTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? localTriggerRef;
  const [cap, setCap] = useState<number | null>(null);
  const [shellNode, setShellNode] = useState<HTMLDivElement | null>(null);
  const geometryRef = useRef(onPanelGeometry);
  geometryRef.current = onPanelGeometry;

  /**
   * Cap the panel at the room between the trigger edge and the viewport edge, so a short window
   * never pushes content off screen: the panel scrolls instead. `--available-height` (Base UI)
   * measures the floating box, which here is the trigger rect, so it overstates the room the
   * off-box surface really has.
   */
  useLayoutEffect(() => {
    // Closing keeps the last cap: the panel animates out at the height it had. Clearing it here
    // let the body grow to its full content for the 180 ms exit, which overflowed the viewport,
    // flashed the page scrollbar and nudged the sidebar width (XTRM-1136).
    if (!open) return;
    const measure = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const viewport = window.visualViewport;
      const viewportTop = viewport ? viewport.offsetTop : 0;
      const viewportHeight = viewport ? viewport.height : window.innerHeight;
      const viewportBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
      const rect = trigger.getBoundingClientRect();
      const room = side === "top" ? rect.top - viewportTop : viewportBottom - rect.bottom;
      const roomCap = Math.max(0, Math.floor(room - 8));
      const viewportCap = maxViewportFraction === undefined ? roomCap : Math.floor(viewportHeight * maxViewportFraction);
      setCap(Math.min(roomCap, maxHeight ?? roomCap, viewportCap));
    };
    measure();
    let observer: ResizeObserver | undefined;
    if (attached && typeof ResizeObserver !== "undefined") {
      const trigger = triggerRef.current;
      observer = new ResizeObserver(measure);
      const dock = trigger?.closest("[data-composer-dock]");
      const region = trigger?.closest("[data-chat-composer-region]");
      if (dock) observer.observe(dock);
      if (region) observer.observe(region);
      if (trigger) observer.observe(trigger);
    }
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [open, side, maxHeight, maxViewportFraction, attached]);

  useLayoutEffect(() => {
    if (!attached) return;
    if (!shellNode) {
      geometryRef.current?.(null);
      return;
    }
    const trigger = triggerRef.current;
    if (!trigger) return;
    const update = () => {
      const dock = trigger.closest("[data-composer-dock]");
      const anchorTop = dock ? dock.getBoundingClientRect().top : trigger.getBoundingClientRect().top;
      const shellTop = shellNode.getBoundingClientRect().top;
      geometryRef.current?.({ active: true, height: Math.max(0, anchorTop - shellTop) });
    };
    update();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      observer.observe(shellNode);
      observer.observe(trigger);
      const dock = trigger.closest("[data-composer-dock]");
      const region = trigger.closest("[data-chat-composer-region]");
      if (dock) observer.observe(dock);
      if (region) observer.observe(region);
    }
    const onResize = () => update();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
      window.visualViewport?.removeEventListener("resize", onResize);
      geometryRef.current?.(null);
    };
  }, [attached, shellNode, triggerRef]);

  const header = (
    <div
      aria-hidden="true"
      // `aria-hidden` removes the header from the accessibility tree only; `inert` also takes any
      // control a caller passes in the header row out of the tab order and out of focus.
      inert
      data-expand-popover-header=""
      // The same attribute Base UI puts on the trigger while open, so the trigger's
      // `data-[popup-open]:` classes paint the header identically.
      data-popup-open={open ? "" : undefined}
      // The shell behind it is the open colour; the trigger's own hover/open fill and shadow would
      // paint a second box over it, so the header copy keeps the row's layout and ink only.
      className={cn("pointer-events-none relative shrink-0", triggerClassName, "bg-transparent! shadow-none!")}
    >
      {content}
    </div>
  );

  /**
   * The shell: one shape from the header's inner edge to the panel's outer edge. It is absolutely
   * positioned on the popup box, so the popup stays exactly the trigger rect while the panel grows:
   * no reposition frame lags the animation, and the header cannot drift off the trigger. A spacer
   * the height of the trigger sits under the header; the panel starts at the header's outer edge.
   * Only the panel takes the pointer, so a press on the header still reaches the trigger.
   */
  const surface = (
    <div
      ref={attached ? setShellNode : undefined}
      data-expand-popover-shell=""
      className={cn(
        "pointer-events-none absolute inset-x-0 flex overflow-hidden",
        side === "top" ? "bottom-0 flex-col-reverse" : "top-0 flex-col",
        attached ? "rounded-none bg-transparent shadow-none" : popupClassName,
      )}
    >
      <div aria-hidden="true" className="h-[var(--anchor-height)] shrink-0" />
      <div data-expand-popover-surface="" className="pointer-events-auto min-h-0">
        {/* The grid row is the animated height and clips while it grows; the box inside it scrolls
            when the viewport caps the panel, so a short window never pushes content off screen. */}
        <div data-expand-popover-body="" className="min-h-0 overflow-hidden">
          <div
            data-expand-popover-scroll=""
            style={cap === null ? undefined : { maxHeight: `${cap}px` }}
            // One scroller for the whole panel: the inline cap from the layout effect above is the only
            // height limit, the repo's scrollbar treatment sits beside the overflow, and children keep
            // their height instead of compressing, so the panel scrolls rather than squashing rows.
            className={cn("thin-scrollbar overflow-y-auto overscroll-contain [&>*]:shrink-0", bodyClassName)}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <Popover.Root open={open} onOpenChange={(next, details) => onOpenChange(next, details.reason)}>
      <Popover.Trigger {...triggerProps} ref={triggerRef} aria-label={label} className={triggerClassName}>
        {content}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side={side}
          align="start"
          sideOffset={({ anchor }) => -anchor.height}
          // The popover must stay on its side and on the trigger's left edge: a flip or a shift
          // would break the header/trigger geometry the component exists for.
          collisionAvoidance={{ side: "none", align: "none", fallbackAxisSide: "none" }}
          // The positioner box also sits on the trigger rect; it must not swallow the press either.
          className="pointer-events-none z-50"
        >
          <Popover.Popup
            aria-label={label}
            initialFocus={attached ? attachedInitialFocus : undefined}
            finalFocus={manageFinalFocus ? false : undefined}
            data-expand-popover=""
            className="pointer-events-none relative w-[var(--anchor-width)] outline-none"
            onKeyDown={moveThroughRows}
          >
            {surface}
            {header}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The attached composer panel focuses its selected row (or the first control in a detail). */
function attachedInitialFocus(): HTMLElement | null {
  const dropup = document.querySelector<HTMLElement>("[data-presence-dropup]")
  if (!dropup) return null
  const selected = dropup.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
  if (selected) return selected
  return dropup.querySelector<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')
}

/**
 * Rows the arrow keys step through: the panel's controls plus any element marked
 * `data-popover-row` (the drop-up's status rows are read with the arrows, not the tab key).
 */
const ROW_SELECTOR = [
  "input:not([disabled])",
  "button:not([disabled])",
  "a[href]",
  "[role='option']",
  "[role='button']",
  "[tabindex]:not([tabindex='-1'])",
  "[data-popover-row]",
].join(",");

function moveThroughRows(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(ROW_SELECTOR)).filter(
    (node) => !node.closest('[aria-hidden="true"]') && !node.hasAttribute("disabled") && node.getAttribute("aria-disabled") !== "true",
  );
  if (rows.length === 0) return;
  event.preventDefault();
  const current = rows.indexOf(document.activeElement as HTMLElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  const next = current === -1 ? (step === 1 ? 0 : rows.length - 1) : (current + step + rows.length) % rows.length;
  rows[next]?.focus();
}
