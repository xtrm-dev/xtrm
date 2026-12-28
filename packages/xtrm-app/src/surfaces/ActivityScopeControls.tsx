import { useRef, useState } from "react";
import { Popover } from "../ui/popover.tsx";
import { Icon } from "../ui/icon.tsx";
import { TOOLBAR_CONTROL, TOOLBAR_GHOST, cx } from "../ui/primitives.tsx";
import { ToolbarFilter } from "../ui/toolbar.tsx";

export interface ScopeOption {
  value: string;
  label: string;
}

export interface ScopeOptionGroup {
  label: string;
  options: ScopeOption[];
}

type Draft = { unrestricted: boolean; values: Set<string> };

function canonicalDraft(draft: Draft, allValues: readonly string[]): string[] | null {
  if (draft.unrestricted) return null;
  const allowed = new Set(allValues);
  const chosen = [...draft.values].filter((value) => allowed.has(value)).sort((a, b) => a.localeCompare(b));
  if (allowed.size > 0 && chosen.length === allowed.size) return null;
  return chosen;
}

function sameSelection(selected: readonly string[] | null, next: readonly string[] | null): boolean {
  if (selected === null || next === null) return selected === next;
  if (selected.length !== next.length) return false;
  const set = new Set(selected);
  return next.every((value) => set.has(value));
}

function summaryOf(selected: readonly string[] | null, options: readonly ScopeOption[]): string | null {
  if (selected === null) return null;
  if (selected.length === 0) return "none";
  const labels = new Map(options.map((option) => [option.value, option.label]));
  if (selected.length <= 2) return selected.map((value) => labels.get(value) ?? value).join(", ");
  return `${selected.length} selected`;
}

/**
 * Searchable multi-select with an atomic draft: checkboxes edit local draft state only,
 * and the selection is committed once when the popover closes or Apply is pressed.
 * `null` means unrestricted; `[]` means explicitly nothing, never "everything".
 */
export function MultiSelectControl({
  label,
  selected,
  options,
  groups,
  onChange,
  searchable = true,
  testId,
}: {
  label: string;
  selected: readonly string[] | null;
  options: readonly ScopeOption[];
  groups?: readonly ScopeOptionGroup[];
  onChange: (next: string[] | null) => void;
  searchable?: boolean;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const allValues = options.map((option) => option.value);
  const initialDraft = (): Draft =>
    selected === null
      ? { unrestricted: true, values: new Set(allValues) }
      : { unrestricted: false, values: new Set(selected) };
  const [draft, setDraftState] = useState<Draft>(initialDraft);
  const draftRef = useRef<Draft>(draft);

  const setDraft = (next: Draft) => {
    draftRef.current = next;
    setDraftState(next);
  };

  const commit = () => {
    const next = canonicalDraft(draftRef.current, allValues);
    if (!sameSelection(selected, next)) onChange(next);
  };

  const close = (focus = true) => {
    setOpen(false);
    if (focus) queueMicrotask(() => triggerRef.current?.focus());
  };

  const handleOpenChange = (next: boolean) => {
    if (next) {
      const fresh = initialDraft();
      draftRef.current = fresh;
      setDraftState(fresh);
      setQuery("");
      setOpen(true);
      return;
    }
    commit();
    setOpen(false);
  };

  const toggle = (value: string) => {
    const current = draftRef.current;
    if (current.unrestricted) {
      const values = new Set(allValues);
      values.delete(value);
      setDraft({ unrestricted: false, values });
      return;
    }
    const values = new Set(current.values);
    if (values.has(value)) values.delete(value);
    else values.add(value);
    setDraft({ unrestricted: false, values });
  };

  const q = query.trim().toLowerCase();
  const matches = (option: ScopeOption) =>
    q === "" || option.label.toLowerCase().includes(q) || option.value.toLowerCase().includes(q);
  const visibleOptions = options.filter(matches);
  const selectedCount = draft.unrestricted ? options.length : [...draft.values].filter((value) => allValues.includes(value)).length;
  const summary = summaryOf(selected, options);
  const isChecked = (value: string) => draft.unrestricted || draft.values.has(value);
  const renderedGroups: ScopeOptionGroup[] = groups
    ? groups.map((group) => ({ ...group, options: group.options.filter(matches) })).filter((group) => group.options.length > 0)
    : [];

  const optionClass =
    "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-ink-muted outline-none hover:bg-hover hover:text-ink focus-visible:bg-hover focus-visible:text-ink";
  const option = (item: ScopeOption) => {
    const checked = isChecked(item.value);
    return (
      <button
        key={item.value}
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={item.label}
        data-value={item.value}
        onClick={() => toggle(item.value)}
        className={optionClass}
      >
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center" aria-hidden>
          {checked && <Icon name="check" size="micro" />}
        </span>
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      </button>
    );
  };

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        ref={triggerRef}
        aria-label={summary === null ? `${label} filter` : `${label} filter: ${summary}`}
        data-testid={testId}
        className={cx(TOOLBAR_CONTROL, TOOLBAR_GHOST)}
      >
        {label}
        {summary !== null && (
          <>
            : <span className="font-medium text-ink">{summary}</span>
          </>
        )}
        <Icon name="chevronDown" size="micro" className="text-ink-faint" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={4} className="z-50">
          <Popover.Popup
            role="dialog"
            aria-label={`${label} options`}
            className="w-72 rounded-lg bg-raised text-sm shadow-float outline-none"
          >
            {searchable && (
              <div className="flex h-9 items-center gap-2 border-b border-border-muted px-2.5">
                <Icon name="search" size="xs" className="text-ink-faint" />
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`Search ${label.toLowerCase()}`}
                  aria-label={`Search ${label.toLowerCase()}`}
                  className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-faint"
                />
              </div>
            )}
            <div className="thin-scrollbar max-h-60 overflow-y-auto p-1" role="group" aria-label={`${label} options`}>
              {groups ? (
                renderedGroups.length === 0 ? (
                  <div className="px-2 py-2 text-xs text-ink-faint">No matches</div>
                ) : (
                  renderedGroups.map((group) => (
                    <div key={group.label} role="group" aria-label={group.label} className="mb-1 last:mb-0">
                      <div className="px-2 pt-1 pb-0.5 text-2xs font-medium tracking-wide text-ink-faint uppercase">{group.label}</div>
                      {group.options.map(option)}
                    </div>
                  ))
                )
              ) : visibleOptions.length === 0 ? (
                <div className="px-2 py-2 text-xs text-ink-faint">No matches</div>
              ) : (
                visibleOptions.map(option)
              )}
            </div>
            <div className="flex items-center gap-2 border-t border-border-muted px-2 py-1.5">
              <span className="text-xs text-ink-faint" data-testid={testId ? `${testId}-count` : undefined}>
                {selectedCount} selected
              </span>
              <button
                type="button"
                onClick={() => setDraft({ unrestricted: true, values: new Set(allValues) })}
                className="ml-auto rounded-sm px-1.5 py-0.5 text-xs text-ink-muted outline-none hover:bg-hover hover:text-ink focus-visible:bg-hover"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => {
                  commit();
                  close();
                }}
                className="rounded-md bg-hover px-2 py-0.5 text-xs font-medium text-ink outline-none hover:bg-pressed focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                Apply
              </button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function TimePresetControl({ value, onChange }: { value: "24h" | "7d" | "30d" | "all"; onChange: (next: "24h" | "7d" | "30d" | "all") => void }) {
  return (
    <ToolbarFilter
      label="Time"
      value={value}
      options={[
        { value: "24h", label: "Last 24h" },
        { value: "7d", label: "Last 7d" },
        { value: "30d", label: "Last 30d" },
        { value: "all", label: "All available" },
      ]}
      onChange={(next) => onChange((next as "24h" | "7d" | "30d" | "all" | null) ?? "24h")}
    />
  );
}
