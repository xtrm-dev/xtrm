import { cn } from "@/lib/utils"

/**
 * The segmented control's track and thumb, from the Mercury Library `.ml-seg` recipe
 * (`library-design-system-example.zip`, `components/bundle.css:140-143`): a control track with a 2px
 * inset and gap, and a selected thumb on the surface role with a 1px hairline and no blur.
 *
 * XTRM-1255: HalfSwitch, ViewerHeader and SystemFooter share this recipe. Geometry is the Mercury
 * track: a 24px thumb (`h-6`) inside 2px padding and gap, which makes the 28px track on the control
 * that adds `h-7` (HalfSwitch); a 4px thumb corner and a 12px label. The selected label reads at
 * weight 500, the resting label in muted ink. The entry's side padding is 6px (`px-1.5`) rather than
 * Mercury's 8px: the settings popover is one trigger wide (236px of content at the 264px sidebar), and
 * 8px pushes the Sidebar/Chat groups past its right edge at the mandated 12px label.
 * Each caller keeps its own semantic role, keyboard handling and selection state.
 */
export const SEGMENTED_TRACK = "flex items-center gap-0.5 rounded-sm bg-control p-0.5"

/** One entry of a segmented control. The selected entry carries the surface thumb and weight 500. */
export function segmentedItem(selected: boolean): string {
  return cn(
    "h-6 rounded-[4px] px-1.5 text-[12px] leading-4 font-normal whitespace-nowrap text-ink-muted outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40",
    selected && "bg-segment font-medium text-ink shadow-[0_0_0_1px_var(--x-border-muted)]",
  )
}
