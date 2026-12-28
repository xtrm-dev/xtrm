import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VirtualList } from "./virtual-list.tsx";

function rows(count: number) {
  return Array.from({ length: count }, (_, i) => `row-${i}`);
}

function renderList({ header }: { header?: boolean } = {}) {
  return render(
    <VirtualList
      label="Probe"
      items={rows(3)}
      rowHeight={32}
      flush
      minWidth="60rem"
      getKey={(r) => r}
      header={header ? <div data-testid="probe-header" /> : undefined}
      renderRow={(r) => <div data-testid="probe-row">{r}</div>}
    />,
  );
}

/** The scroll container the virtualizer binds to, found from a row upwards. */
function scrollerOf(row: HTMLElement): HTMLElement {
  let node = row.parentElement;
  while (node && !node.className.includes("overflow-y-auto")) node = node.parentElement;
  if (!node) throw new Error("no vertical scroller above the row");
  return node;
}

// The scrollbar is drawn by the vertical scroll container, so a header inside that container puts
// the rail through the header (XTRM-694). The header belongs above the scroller, still inside the
// horizontal one so the columns stay aligned when the table scrolls sideways.
describe("VirtualList header placement", () => {
  it("renders the header outside the vertical scroll container", () => {
    renderList({ header: true });
    const header = screen.getByTestId("probe-header");
    const scroller = scrollerOf(screen.getAllByTestId("probe-row")[0]!);
    expect(scroller.contains(header)).toBe(false);
    expect(header.parentElement?.parentElement?.parentElement).toBe(scroller.parentElement);
  });

  it("keeps the header strip at the rows' horizontal offset", () => {
    renderList({ header: true });
    const header = screen.getByTestId("probe-header");
    const strip = header.parentElement!.parentElement!;
    const scroller = scrollerOf(screen.getAllByTestId("probe-row")[0]!);
    scroller.scrollLeft = 120;
    fireEvent.scroll(scroller);
    expect(strip.scrollLeft).toBe(120);
  });

  it("renders a headerless list as one flat scroller", () => {
    renderList();
    const scroller = scrollerOf(screen.getAllByTestId("probe-row")[0]!);
    expect((scroller.firstElementChild as HTMLElement).style.minWidth).toBe("60rem");
    expect(screen.queryByTestId("probe-header")).toBeNull();
  });
});


describe("VirtualList primitive extensions (XTRM-1370)", () => {
  it("renders listElement ol inside the scroller with direct li children and item attributes", () => {
    render(
      <VirtualList
        label="Activity probe"
        items={["a", "b"]}
        rowHeight={32}
        flush
        listElement="ol"
        getKey={(item) => item}
        renderRow={(item) => <span data-testid={`probe-${item}`}>{item}</span>}
        getItemRole={(item) => (item === "a" ? "presentation" : "listitem")}
        getItemAttributes={(item) => ({ "data-activity-row-id": `row:${item}`, "data-source": "github" })}
        getItemClassName={() => "flex flex-col"}
      />,
    );
    const list = screen.getByRole("list", { name: "Activity probe" });
    expect(list.tagName).toBe("OL");
    expect(list.parentElement!.parentElement!.className).toContain("overflow-y-auto");
    const children = [...list.children] as HTMLElement[];
    expect(children).toHaveLength(2);
    expect(children.every((child) => child.tagName === "LI")).toBe(true);
    expect(children[0]!.getAttribute("role")).toBe("presentation");
    expect(children[1]!.getAttribute("role")).toBe("listitem");
    expect(children[1]!.getAttribute("data-activity-row-id")).toBe("row:b");
    expect(children[1]!.getAttribute("data-source")).toBe("github");
    expect(children[1]!.className).toContain("flex flex-col");
  });

  it("measures only rows selected for variable height and leaves their height unpinned", () => {
    render(
      <VirtualList
        label="Dynamic probe"
        items={["fixed", "expanded"]}
        rowHeight={(item) => (item === "expanded" ? 48 : 32)}
        getKey={(item) => item}
        measureRows={(item) => item === "expanded"}
        renderRow={(item) => <div data-testid={`dyn-${item}`}>{item}</div>}
      />,
    );
    const fixed = screen.getByTestId("dyn-fixed").parentElement as HTMLElement;
    const expanded = screen.getByTestId("dyn-expanded").parentElement as HTMLElement;
    expect(fixed.style.height).toBe("32px");
    expect(fixed.getAttribute("data-index")).toBeNull();
    expect(expanded.style.height).toBe("");
    expect(expanded.getAttribute("data-index")).toBe("1");
  });

  it("preserves the visible anchor row and offset when items are prepended while scrolled", () => {
    const onAtTopChange = vi.fn();
    const initial = rows(30);
    const renderProbe = (items: string[]) => (
      <VirtualList
        label="Anchor probe"
        items={items}
        rowHeight={32}
        flush
        preserveAnchor
        onAtTopChange={onAtTopChange}
        getKey={(item) => item}
        renderRow={(item) => <div data-testid={`anchor-${item}`}>{item}</div>}
      />
    );
    const { rerender } = render(renderProbe(initial));
    const scroller = scrollerOf(screen.getByTestId("anchor-row-0"));
    scroller.scrollTop = 96;
    fireEvent.scroll(scroller);
    expect(onAtTopChange).toHaveBeenLastCalledWith(false);

    const prepended = ["new-0", "new-1", "new-2", ...initial];
    rerender(renderProbe(prepended));
    expect(scroller.scrollTop).toBe(192);
    const anchorRow = screen.getAllByTestId(/^anchor-/).find((node) => node.textContent === "row-3");
    expect(anchorRow).toBeTruthy();
    expect((anchorRow!.parentElement as HTMLElement).style.top).toBe("192px");
  });
});
