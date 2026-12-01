/**
 * Preference storage (XTRM-1219). The app was renamed from pi-viewer to threads, so every preference
 * now lives under a `threads-` key. A value written before the rename is read from its legacy
 * `pi-viewer-` key once and copied to the new key, so theme, palette, colours, chat width, sidebar
 * folds and the graph toggle survive the rename. The legacy key stays in place: the console reads it
 * for its own settings migration (packages/xtrm-app/src/lib/settings/migrate.ts), and a downgrade
 * still finds it.
 */
export const PREFIX = "threads-"
export const LEGACY_PREFIX = "pi-viewer-"
/** The theme is written here by App.tsx and read by the boot script in index.html. */
export const THEME_KEY = `${PREFIX}theme`

type ReadStore = Pick<Storage, "getItem">
type WriteStore = Pick<Storage, "setItem">

/** The pre-rename key for a `threads-` key, e.g. `threads-theme` -> `pi-viewer-theme`. */
export function legacyKey(key: string): string {
  return LEGACY_PREFIX + key.slice(PREFIX.length)
}

/** The stored value for a `threads-` key, falling back once to its legacy key and copying it forward. */
export function readStored(key: string, storage?: ReadStore): string | null {
  let store: ReadStore & Partial<WriteStore>
  try {
    store = storage ?? window.localStorage
  } catch {
    return null
  }
  let legacy: string | null = null
  try {
    const current = store.getItem(key)
    if (current !== null) return current
    legacy = store.getItem(legacyKey(key))
    if (legacy === null) return null
  } catch {
    return null
  }
  try {
    store.setItem?.(key, legacy)
  } catch {
    // A read-only or full store still serves this page from the legacy value.
  }
  return legacy
}

/** Writes a preference under its `threads-` key; blocked storage leaves the choice for this page only. */
export function writeStored(key: string, value: string, storage?: WriteStore): void {
  try {
    ;(storage ?? window.localStorage).setItem(key, value)
  } catch {
    // Storage can be blocked; the choice then lasts for this page only.
  }
}
