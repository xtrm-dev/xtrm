import { createContext, useCallback, useContext, useMemo, useState, type CSSProperties, type ReactNode } from "react"

/** Presence state the composer dock needs to place its one shared surface. */
type DockPresence = { visible: boolean; open: boolean; extension: number }

const DockContext = createContext<{ setPresence: (next: Partial<DockPresence>) => void } | null>(null)

/** Optional so PresenceLine and OperatorRequests keep working outside the dock in tests and drafts. */
export function useComposerDock() {
  return useContext(DockContext)
}

/**
 * The composer dock owns the one visible surface behind presence, operator requests and the
 * composer input. Its decorative surface is pointer-transparent and sits outside the footer's
 * measured layout height: when the portalled presence panel opens, the surface extends upward
 * by the panel's measured height while the trigger and the composer stay where they were.
 */
export function ComposerDock({
  children,
  disabled = false,
}: {
  children: ReactNode
  disabled?: boolean
}) {
  const [presence, setPresenceState] = useState<DockPresence>({ visible: false, open: false, extension: 0 })
  const setPresence = useCallback((next: Partial<DockPresence>) => {
    setPresenceState((previous) => {
      const visible = next.visible ?? previous.visible
      const open = next.open ?? previous.open
      const extension = next.extension ?? previous.extension
      return visible === previous.visible && open === previous.open && extension === previous.extension
        ? previous
        : { visible, open, extension }
    })
  }, [])
  const value = useMemo(() => ({ setPresence }), [setPresence])

  return (
    <DockContext.Provider value={value}>
      <div
        data-composer-dock=""
        data-presence-visible={presence.visible ? "true" : "false"}
        data-presence-open={presence.open ? "true" : "false"}
        data-composer-disabled={disabled ? "true" : undefined}
        style={{ "--panel-extension": `${presence.extension}px` } as CSSProperties}
        className="composer-dock relative flex min-w-0 flex-col"
      >
        <div
          data-composer-dock-surface=""
          aria-hidden="true"
          className="composer-dock-surface pointer-events-none absolute inset-x-0 bottom-0 rounded-[var(--thread-radius-composer)]"
        />
        <div data-composer-dock-body="" className="relative z-[1] flex min-w-0 flex-col">
          {children}
        </div>
      </div>
    </DockContext.Provider>
  )
}

/** The padded lane around a composer/dock in read-only views where no composer input exists. */
export function ComposerDockRegion({ children }: { children: ReactNode }) {
  return (
    <div data-composer-dock-region="" className="composer-region shrink-0 bg-canvas px-3 pb-4 sm:px-12">
      <div className="xtrm-lane relative mx-auto w-full">{children}</div>
    </div>
  )
}
