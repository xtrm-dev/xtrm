import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

// tailwind-merge cannot see the viewer's own font-size steps declared in `@theme` (styles.css). Unknown
// `text-*` classes are read as colours, so a size followed by a colour was dropped: `cn("text-row
// text-read")` returned `text-read` and the row silently rendered at the inherited size. List the custom
// steps so a size and a colour survive together (XTRM-1301, operator 2026-12-15).
const merge = extendTailwindMerge({
  extend: { classGroups: { "font-size": ["text-row", "text-2xs", "text-xs"] } },
})

export function cn(...inputs: ClassValue[]) {
  return merge(clsx(inputs))
}
