import { Activity, AppWindow, ArrowUpRight, Check, CheckCheck, ChevronDown, ChevronRight, ChevronUp, ChevronsDownUp, ChevronsUpDown, CircleX, Columns2, Copy, Folder, GitMerge, GitPullRequestArrow, GitPullRequestClosed, GitPullRequestDraft, Layers, LoaderCircle, Lock, LockOpen, Maximize2, Minimize2, Monitor, Moon, MousePointer2, MoveHorizontal, Network, PanelLeft, PanelRight, Plus, Reply, RotateCcw, Server, Square, Settings, Sun, Trash2, TriangleAlert, X, type LucideIcon } from "lucide-react"

/**
 * The console's icon component, copied from packages/xtrm-app/src/ui/icon.tsx (XTRM-1044).
 * Copied, not imported: that file resolves `lucide-react` from the xtrm-app package, which has no
 * node_modules in this worktree, and the workspace has no root to hoist one. The registry holds only
 * the names the viewer shell uses; the names, glyphs, size ladder and stroke rule are the console's.
 */
const registry = {
  activity: Activity,
  check: Check,
  /** Delivery marks on the operator's newest message (operator, 2026-11-26): lucide, the console's set. */
  checkCheck: CheckCheck,
  circleX: CircleX,
  loader: LoaderCircle,
  chevronDown: ChevronDown,
  /** The breadcrumb separator (top bar, XTRM-1155). */
  chevronRight: ChevronRight,
  copy: Copy,
  /** The sidebar's settings row (operator, 2026-12-01): the gear, as the console's settings entry. */
  settings: Settings,
  /** The console registers lucide Folder too (xtrm-app src/ui/icon.tsx). */
  folder: Folder,
  /** The sidebar's host glyph (XTRM-1155): this machine, and another host. */
  monitor: Monitor,
  server: Server,
  reply: Reply,
  chevronUp: ChevronUp,
  moon: Moon,
  /** Not in the console registry: the chat-width control (XTRM-1042) is the viewer's own. */
  width: MoveHorizontal,
  sun: Sun,
  sidebar: PanelLeft,
  panelRight: PanelRight,
  lock: Lock,
  lockOpen: LockOpen,
  agents: MousePointer2,
  work: Layers,
  /** Row menus and the "+" affordances (XTRM-1160): lucide, as the design note XTRM-1078 §5.2 draws them. */
  plus: Plus,
  /** The PR state marks (XTRM-1307): t3code's pullRequestIcons glyphs, lucide. */
  prOpen: GitPullRequestArrow,
  prDraft: GitPullRequestDraft,
  prClosed: GitPullRequestClosed,
  prMerged: GitMerge,
  /** A specialist activation's controls (XTRM-1301): open, retry, stop. */
  open: ArrowUpRight,
  retry: RotateCcw,
  stop: Square,
  window: AppWindow,
  split: Columns2,
  session: Monitor,
  foldAll: ChevronsDownUp,
  unfoldAll: ChevronsUpDown,
  /** Close thread… and its dialog (XTRM-1172): the mockup's trash and alert glyphs (design note XTRM-1078 §5.4). */
  trash: Trash2,
  alert: TriangleAlert,
  /** The agent graph button and its close (XTRM-1181): lucide, as the design note's mockups draw them. */
  network: Network,
  close: X,
  /** The drawn diagram's fit toggle (2026-12-04): expand to natural size, or shrink back into the lane. */
  expand: Maximize2,
  shrink: Minimize2,
} as const satisfies Record<string, LucideIcon>

export type IconName = keyof typeof registry

/**
 * The glyph ladder in rem, the refactored console's (XTRM-1044): micro 12 inline marks, text 13 hover actions,
 * xs 14 rows and chevrons, sm and nav 16 chrome, md 18, lg 20. Main's console still shows 13px chrome.
 */
const SIZE_CLASS = {
  micro: "size-[0.75rem]",
  text: "size-[0.8125rem]",
  xs: "size-[0.875rem]",
  sm: "size-4",
  nav: "size-4",
  md: "size-[1.125rem]",
  lg: "size-5",
} as const

export type IconSize = keyof typeof SIZE_CLASS

const PX = { micro: 12, text: 13, xs: 14, sm: 16, nav: 16, md: 18, lg: 20 } as const satisfies Record<IconSize, number>

/** Lucide ships 2; the console reads better at 2.25 except at the two smallest sizes (console icon.tsx defaultStroke). */
const defaultStroke = (size: IconSize) => (size === "text" || size === "micro" ? 2 : 2.25)

export function Icon({
  name,
  size = "sm",
  strokeWidth,
  className,
}: {
  name: IconName
  size?: IconSize
  strokeWidth?: number
  className?: string
}) {
  const Comp = registry[name]
  return (
    <Comp
      size={PX[size]}
      strokeWidth={strokeWidth ?? defaultStroke(size)}
      className={className ? `${SIZE_CLASS[size]} ${className}` : SIZE_CLASS[size]}
      aria-hidden
    />
  )
}
