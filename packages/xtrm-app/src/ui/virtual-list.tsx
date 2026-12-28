import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "./primitives.tsx";

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined };

/**
 * Fixed-height virtualized list (`@tanstack/react-virtual`, the only virtualization library).
 * Variable-height rows opt into measurement with `measureRows`; expanded bodies are the only
 * variable height in Activity, and only a measured row grows past its estimate.
 */
export function VirtualList<T>({
  items,
  rowHeight,
  getKey,
  renderRow,
  label,
  header,
  widthClass = "max-w-5xl",
  flush,
  minWidth,
  onWidth,
  measureRows,
  preserveAnchor,
  layoutKey,
  scrollToTopSignal,
  onAtTopChange,
  getItemRole,
  getItemAttributes,
  getItemClassName,
  listElement = "div",
}: {
  items: T[];
  rowHeight: number | ((item: T, index: number) => number);
  getKey: (item: T) => string;
  renderRow: (item: T) => ReactNode;
  label: string;
  header?: ReactNode;
  widthClass?: string;
  /** Edge-to-edge rows for tables: no centring, gutters or row inset. */
  flush?: boolean;
  /** Below this width the list scrolls sideways instead of squeezing its columns. */
  minWidth?: string;
  /** Reports the content width after mount and on every resize, for column sets that depend on it. */
  onWidth?: (width: number) => void;
  /** Measure rendered row heights (variable-height content such as expanded bodies). */
  measureRows?: boolean | ((item: T) => boolean);
  /** Keep the first visible row's identity and offset across item/layout changes while scrolled. */
  preserveAnchor?: boolean;
  /** Changing this clears cached measurements and restores the anchor (for density changes). */
  layoutKey?: string | number;
  /** A changing non-initial value scrolls the list back to its top. */
  scrollToTopSignal?: number;
  onAtTopChange?: (atTop: boolean) => void;
  getItemRole?: (item: T) => "listitem" | "presentation" | "separator";
  getItemAttributes?: (item: T) => DataAttributes;
  getItemClassName?: (item: T) => string | undefined;
  /** `ol` puts the semantic list inside the scroller so Activity keeps an `<ol>` with direct `<li>` rows. */
  listElement?: "div" | "ol";
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // Read through a ref, so an inline callback cannot re-run the measuring effect on every render.
  const onWidthRef = useRef(onWidth);
  onWidthRef.current = onWidth;
  const onAtTopChangeRef = useRef(onAtTopChange);
  onAtTopChangeRef.current = onAtTopChange;
  const headerRef = useRef<HTMLDivElement>(null);
  // A vertical scrollbar narrows the rows' box, so the header strip reserves the same gutter to
  // keep its columns over the rows'.
  const [gutter, setGutter] = useState(0);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const item = items[index];
      if (item === undefined) return 0;
      return typeof rowHeight === "number" ? rowHeight : rowHeight(item, index);
    },
    overscan: 8,
    getItemKey: (i) => getKey(items[i]!),
    // jsdom and first paint have no layout; render a sensible first window.
    initialRect: { width: 960, height: 720 },
  });
  const anchorRef = useRef<{ key: string; offset: number } | null>(null);
  const atTopRef = useRef(true);
  const layoutKeyRef = useRef(layoutKey);
  const scrollSignalRef = useRef(scrollToTopSignal);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      // jsdom has no clientWidth until a test stubs it; fall back to offsetWidth so the
      // breakpoint still gets a real container width in tests and before layout settles.
      const width = el.clientWidth > 0 ? el.clientWidth : el.offsetWidth;
      setGutter(Math.max(0, el.offsetWidth - width));
      onWidthRef.current?.(width);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // The header sits above the scroller so the scrollbar starts under it; keep the two aligned
  // sideways without a re-render.
  const syncHeader = () => {
    const scroller = scrollRef.current;
    const strip = headerRef.current;
    if (scroller && strip) strip.scrollLeft = scroller.scrollLeft;
  };

  const handleScroll = () => {
    syncHeader();
    const el = scrollRef.current;
    if (!el || !preserveAnchor) return;
    const top = el.scrollTop;
    const atTop = top <= 1;
    if (atTop !== atTopRef.current) {
      atTopRef.current = atTop;
      onAtTopChangeRef.current?.(atTop);
    }
    const item = virtualizer.getVirtualItemForOffset(top);
    anchorRef.current = item === undefined ? null : { key: String(item.key), offset: top - item.start };
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (layoutKey !== undefined && layoutKey !== layoutKeyRef.current) {
      layoutKeyRef.current = layoutKey;
      virtualizer.measure();
    }
    if (scrollToTopSignal !== undefined && scrollToTopSignal !== scrollSignalRef.current) {
      scrollSignalRef.current = scrollToTopSignal;
      anchorRef.current = null;
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
      if (!atTopRef.current) {
        atTopRef.current = true;
        onAtTopChangeRef.current?.(true);
      }
      return;
    }
    if (!preserveAnchor || atTopRef.current) return;
    const anchor = anchorRef.current;
    if (anchor === null) return;
    const index = items.findIndex((item) => getKey(item) === anchor.key);
    if (index < 0) return;
    // Read the measurement start directly: getOffsetForIndex clamps to the scroll element's rendered
    // scrollHeight, which is 0 in jsdom and lags a prepend in the browser.
    const measurement = virtualizer.measurementsCache[index];
    if (measurement === undefined) return;
    const target = Math.max(0, measurement.start + anchor.offset);
    if (Math.abs(el.scrollTop - target) > 0.5) {
      el.scrollTop = target;
      // Programmatic scrollTop writes do not emit scroll in jsdom; notify the virtualizer.
      el.dispatchEvent(new Event("scroll"));
    }
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalHeight = virtualizer.getTotalSize() + (flush ? 0 : 8);
  const itemClass = (item: T) =>
    cx(
      flush ? "absolute inset-x-0" : "absolute right-2 left-2",
      getItemClassName?.(item),
    );
  const itemStyle = (v: (typeof virtualItems)[number]) => ({
    top: flush ? v.start : v.start + 4,
    height: v.size,
  });
  const renderItem = (v: (typeof virtualItems)[number]) => {
    const item = items[v.index]!;
    const role = getItemRole?.(item) ?? "listitem";
    const attrs = getItemAttributes?.(item);
    const measured = typeof measureRows === "function" ? measureRows(item) : measureRows === true;
    const common = {
      role,
      className: itemClass(item),
      style: measured ? { top: flush ? v.start : v.start + 4 } : itemStyle(v),
      ...(measured ? { ref: virtualizer.measureElement, "data-index": v.index } : {}),
      ...attrs,
    };
    if (listElement === "ol") return <li key={v.key} {...common}>{renderRow(item)}</li>;
    return <div key={v.key} {...common}>{renderRow(item)}</div>;
  };
  const contentClass = flush ? "relative w-full" : `relative mx-auto w-full ${widthClass} px-2 py-1`;

  if (listElement === "ol") {
    return (
      <div className={cx("flex min-h-0 flex-1 flex-col", flush && "min-w-0")}>
        {header && (
          <div ref={headerRef} className="overflow-x-hidden" style={{ paddingRight: gutter }}>
            <div style={{ minWidth }}>{header}</div>
          </div>
        )}
        <div ref={scrollRef} onScroll={handleScroll} className={cx("thin-scrollbar min-h-0 flex-1 overflow-y-auto", flush && "overflow-x-auto")}>
          <div style={{ minWidth }}>
            <ol
              role="list"
              aria-label={label}
              className={cx(contentClass, "m-0 list-none p-0")}
              style={{ height: totalHeight }}
            >
              {virtualItems.map(renderItem)}
            </ol>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div role="list" aria-label={label} className="flex min-h-0 flex-1 flex-col">
      {header && (
        <div ref={headerRef} className="overflow-x-hidden" style={{ paddingRight: gutter }}>
          <div style={{ minWidth }}>{header}</div>
        </div>
      )}
      <div ref={scrollRef} onScroll={handleScroll} className={cx("thin-scrollbar min-h-0 flex-1 overflow-y-auto", flush && "overflow-x-auto")}>
        <div style={{ minWidth }}>
          <div className={contentClass} style={{ height: totalHeight }}>
            {virtualItems.map(renderItem)}
          </div>
        </div>
      </div>
    </div>
  );
}
