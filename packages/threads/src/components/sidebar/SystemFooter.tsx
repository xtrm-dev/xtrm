import { CheckIcon } from "lucide-react"
import { useLayoutEffect, useState } from "react"

import { ExpandPopover } from "@/shell/expand-popover"
import { Icon } from "@/shell/icon"
import {
  PALETTES,
  PLANES,
  PRESETS,
  TEXT_TONES,
  applyColours,
  coloursLabel,
  loadColours,
  paletteHint,
  paletteLabel,
  planeLabel,
  presetOf,
  saveColours,
  textToneLabel,
  type Colours,
  type Plane,
  type TextTone,
} from "@/lib/palette"
import type { ChatWidth } from "@/lib/chat-width"
import { cn } from "@/lib/utils"

const WIDTHS = ["comfortable", "wide", "full"] as const
const WIDTH_LABELS: Record<(typeof WIDTHS)[number], string> = {
  comfortable: "Comfortable",
  wide: "Wide",
  full: "Full",
}

/**
 * The sidebar's bottom popover: the console's SourceFooter shape (packages/xtrm-app
 * shell/ContextSidebar.tsx, SourceFooter) worn by the threads app's own settings. The console's
 * trigger reports the data sources; this one reports the appearance and opens the settings the top
 * bar used to carry, so the two sidebars converge when the apps merge (operator, 2026-12-01).
 *
 * One row in, one shell out: the panel grows from the trigger's edge, so it reads as the row
 * opening rather than as a second floating box beside it.
 */
export function SystemFooter({
  theme,
  onThemeChange,
  chatWidth,
  onChatWidthChange,
}: {
  theme: "light" | "dark"
  onThemeChange: (theme: "light" | "dark") => void
  chatWidth: ChatWidth
  onChatWidthChange: (width: ChatWidth) => void
}) {
  const [open, setOpen] = useState(false)
  const [colours, setColours] = useState<Colours>(() => loadColours())
  useLayoutEffect(() => applyColours(colours), [colours])

  function choose(next: Colours) {
    setColours(next)
    saveColours(next)
  }

  const preset = presetOf(colours)
  const width = chatWidth.mode === "custom" ? null : chatWidth.mode

  return (
    <div className="mt-auto px-2 pb-2" data-testid="system-footer">
      <ExpandPopover
        side="top"
        label={`Settings: ${coloursLabel(colours)}`}
        open={open}
        onOpenChange={setOpen}
        triggerClassName="flex h-7 w-full items-center gap-2 rounded-md bg-strip px-2 text-left text-xs text-strip-ink shadow-strip transition-colors hover:bg-strip-open data-[popup-open]:bg-strip-open"
        popupClassName="rounded-md bg-strip-open text-sm text-strip-ink shadow-strip-open"
        bodyClassName="flex flex-col gap-1 p-1.5"
        row={
          <span className="flex min-w-0 flex-1 items-center gap-2" data-testid="settings-trigger">
            <Icon name="settings" size="micro" className="shrink-0 text-strip-ink-faint" />
            <span className="min-w-0 flex-1 truncate">Settings</span>
            <Icon name={open ? "chevronDown" : "chevronUp"} size="micro" className="shrink-0 text-strip-ink-faint" />
          </span>
        }
      >
        <div data-testid="settings-panel" className="flex flex-col gap-2 p-1">
          <Segmented
            label="Theme"
            options={["light", "dark"] as const}
            value={theme}
            format={(value) => (value === "light" ? "Light" : "Dark")}
            onChange={onThemeChange}
          />

          <Divider />

          <div className="flex flex-col">
            <Caption>Palette</Caption>
            <div role="radiogroup" aria-label="Colours" className="flex flex-col">
              {PALETTES.map((value) => {
                const selected = preset === value
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    title={paletteHint(value) ?? undefined}
                    onClick={() => choose({ ...PRESETS[value] })}
                    className={cn(
                      "flex h-7 items-center gap-2 rounded-md px-2 text-left text-sm text-ink hover:bg-hover",
                      selected && "bg-pressed",
                    )}
                  >
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      {selected ? <CheckIcon className="size-3" /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{paletteLabel(value)}</span>
                    {paletteHint(value) ? (
                      <span className="shrink-0 text-2xs text-ink-muted" aria-hidden>
                        dark only
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>

          <Divider />

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <Caption>Mix</Caption>
              {preset ? null : <span className="text-2xs font-medium text-ink">Custom</span>}
            </div>
            <Segmented
              label="Sidebar"
              options={PLANES}
              value={colours.sidebar}
              format={planeLabel}
              onChange={(sidebar: Plane) => choose({ ...colours, sidebar })}
            />
            <Segmented
              label="Chat"
              options={PLANES}
              value={colours.chat}
              format={planeLabel}
              onChange={(chat: Plane) => choose({ ...colours, chat })}
            />
            <Segmented
              label="Text"
              options={TEXT_TONES}
              value={colours.text}
              format={textToneLabel}
              onChange={(text: TextTone) => choose({ ...colours, text })}
            />
          </div>

          <Divider />

          <Segmented
            label="Chat width"
            options={WIDTHS}
            value={width}
            format={(value) => WIDTH_LABELS[value]}
            onChange={(mode) => onChatWidthChange({ mode })}
          />

          <p className="px-1 pb-0.5 text-2xs text-ink-muted">Desktop and Soft change the dark theme only.</p>
        </div>
      </ExpandPopover>
    </div>
  )
}

function Caption({ children }: { children: string }) {
  return <span className="px-1 py-0.5 text-2xs text-ink-muted">{children}</span>
}

function Divider() {
  return <div aria-hidden className="mx-1 h-px bg-border-muted" />
}

/**
 * A label and a segmented radio group, keyboard operable with the arrow keys. The same composition
 * the top bar used: a control-coloured track with the selected entry on the palette's surface and a
 * hairline ring (Mercury's `.ml-seg`), so the panel and the top bar agree about what a choice is.
 */
function Segmented<T extends string>({
  label,
  options,
  value,
  format,
  onChange,
}: {
  label: string
  options: readonly T[]
  /** The current value, or null when the stored setting sits between the presets. */
  value: T | null
  format: (value: T) => string
  onChange: (value: T) => void
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-1">
      <span className="shrink-0 text-xs text-ink-muted">{label}</span>
      <div
        role="radiogroup"
        aria-label={label}
        className="flex shrink-0 items-center gap-0.5 rounded-sm bg-control p-0.5"
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
          event.preventDefault()
          const index = value === null ? -1 : options.indexOf(value)
          const step = event.key === "ArrowRight" ? 1 : -1
          const next = index === -1 ? (step === 1 ? 0 : options.length - 1) : (index + step + options.length) % options.length
          onChange(options[next] as T)
        }}
      >
        {options.map((option) => {
          const selected = option === value
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected || (value === null && option === options[0]) ? 0 : -1}
              onClick={() => onChange(option)}
              className={cn(
                "h-6 rounded-[4px] px-2 text-xs whitespace-nowrap transition-colors",
                selected ? "bg-segment text-ink shadow-[0_0_0_1px_var(--x-border-muted)]" : "text-ink-muted hover:text-ink",
              )}
            >
              {format(option)}
            </button>
          )
        })}
      </div>
    </div>
  )
}
