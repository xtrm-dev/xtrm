import { fileURLToPath } from "node:url"

import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

import { threadsApi } from "./server/plugin.ts"

const MODULE = (path: string) => fileURLToPath(new URL(`./node_modules/${path}`, import.meta.url))

/**
 * Chunking (XTRM-1067). One 766 kB chunk meant every reload of the thread view re-parsed react-dom,
 * the markdown stack and the motion library that only the resizable shell uses. Three vendor chunks
 * let the browser keep those across a deploy, and the app chunk holds only this package's code.
 */
const VENDOR_CHUNKS: [string, RegExp][] = [
  ["react", /node_modules\/(react|react-dom|scheduler)\//],
  ["markdown", /node_modules\/(react-markdown|remark-.+|unified|micromark.*|mdast.*|hast.*|unist.*|vfile.*|bail|trough|is-plain-obj|devlop|character-entities.*|decode-named-character-reference|trim-lines|space-separated-tokens|comma-separated-tokens|property-information|html-url-attributes|ccount|markdown-table|longest-streak|zwitch|estree-util-.+|html-void-elements|stringify-entities|escape-string-regexp|github-slugger|style-to-.+|web-namespaces)\//],
  ["motion", /node_modules\/(motion-panels|motion-dom|motion-utils|framer-motion|motion)\//],
  // Mermaid deliberately has NO entry here (review, 2026-12-04). A named chunk is not neutral for a
  // dynamically imported package: Vite hoists the `__vitePreload` helper INTO the chunk it serves, so
  // the entry chunk then imports the mermaid chunk statically and `<link rel="modulepreload">` puts
  // all 5.4 MB on the cold path — measured at 6.3 MB transferred for a thread with no diagram. Left
  // out of this table, Rollup keeps the dynamic-import boundary and mermaid stays a real lazy request;
  // `scripts/load-check.mjs` measures it. Do not re-add it without re-measuring the cold load.
]

export default defineConfig({
  plugins: [react(), tailwindcss(), threadsApi()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: (id) => {
          for (const [name, pattern] of VENDOR_CHUNKS) if (pattern.test(id)) return name
          return undefined
        },
      },
    },
  },
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Threads loads shared Console bodies from ../xtrm-app; resolve every bare dependency from
      // Threads' installed dependencies because CI installs packages/threads only.
      "react": MODULE("react"),
      "react-dom": MODULE("react-dom"),
      "@base-ui/react": MODULE("@base-ui/react"),
      "@tanstack/react-query": MODULE("@tanstack/react-query"),
      "@tanstack/react-router": MODULE("@tanstack/react-router"),
      "@tiptap": MODULE("@tiptap"),
      "lucide-react": MODULE("lucide-react"),
      "react-markdown": MODULE("react-markdown"),
      "remark-gfm": MODULE("remark-gfm"),
      "rehype-raw": MODULE("rehype-raw"),
      "rehype-sanitize": MODULE("rehype-sanitize"),
    },
  },
  server: { host: "127.0.0.1", port: 5199, strictPort: true, fs: { allow: [fileURLToPath(new URL(".", import.meta.url)), fileURLToPath(new URL("../xtrm-app", import.meta.url))] } },
  preview: { host: "127.0.0.1", port: 5199, strictPort: true },
})
