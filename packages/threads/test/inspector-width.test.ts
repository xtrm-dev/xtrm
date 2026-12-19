import { test } from "node:test"
import assert from "node:assert/strict"
import { clampInspectorWidth, inspectorWidthMax, persistInspectorWidth, restoreInspectorWidth, INSPECTOR_WIDTH, LAYOUT_STORAGE_KEY } from "../src/shell/layout.ts"

function storage(initial: Record<string, string> = {}) {
  const values = { ...initial }
  return {
    values,
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => { values[key] = value },
  }
}

test("clamp honours min, max and 60% of the frame", () => {
  assert.equal(clampInspectorWidth(10), INSPECTOR_WIDTH.min)
  assert.equal(clampInspectorWidth(10_000), INSPECTOR_WIDTH.max)
  assert.equal(clampInspectorWidth(10_000, 1000), 600)
  assert.equal(clampInspectorWidth(400, 1000), 400)
  assert.equal(inspectorWidthMax(300), INSPECTOR_WIDTH.min)
  // A detail-wide drag never goes below the column width.
  assert.equal(clampInspectorWidth(300, 2000, 400), 400)
  assert.equal(clampInspectorWidth(Number.NaN), INSPECTOR_WIDTH.min)
})

test("restore validates and clamps the stored width, defaults otherwise", () => {
  assert.equal(restoreInspectorWidth(storage()), INSPECTOR_WIDTH.default)
  assert.equal(restoreInspectorWidth(storage({ [LAYOUT_STORAGE_KEY]: "not json" })), INSPECTOR_WIDTH.default)
  assert.equal(restoreInspectorWidth(storage({ [LAYOUT_STORAGE_KEY]: JSON.stringify({ inspectorWidth: "wide" }) })), INSPECTOR_WIDTH.default)
  assert.equal(restoreInspectorWidth(storage({ [LAYOUT_STORAGE_KEY]: JSON.stringify({ inspectorWidth: 5000 }) })), INSPECTOR_WIDTH.max)
  assert.equal(restoreInspectorWidth(storage({ [LAYOUT_STORAGE_KEY]: JSON.stringify({ inspectorWidth: 12 }) })), INSPECTOR_WIDTH.min)
  assert.equal(restoreInspectorWidth(storage({ [LAYOUT_STORAGE_KEY]: JSON.stringify({ inspectorWidth: 333 }) })), 333)
  assert.equal(restoreInspectorWidth({ getItem: () => { throw new Error("denied") } }), INSPECTOR_WIDTH.default)
})

test("persist writes a clamped width and keeps the sidebar fields", () => {
  const store = storage({ [LAYOUT_STORAGE_KEY]: JSON.stringify({ sidebarOpen: false, sidebarWidth: 300 }) })
  persistInspectorWidth(5000, store)
  const written = JSON.parse(store.values[LAYOUT_STORAGE_KEY]!)
  assert.equal(written.inspectorWidth, INSPECTOR_WIDTH.max)
  assert.equal(written.sidebarOpen, false)
  assert.equal(written.sidebarWidth, 300)
  assert.doesNotThrow(() => persistInspectorWidth(400, { getItem: () => { throw new Error("denied") }, setItem: () => undefined }))
})
