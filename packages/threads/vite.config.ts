import { fileURLToPath } from "node:url"

import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

import { threadsApi } from "./server/plugin.ts"

/**
 * Chunking (XTRM-1067). One 766 kB chunk meant every reload of the thread view re-parsed react-dom,
 * the markdown stack and the motion library that only the resizable shell uses. Three vendor chunks
 * let the browser keep those across a deploy, and the app chunk holds only this package's code.
 */
const VENDOR_CHUNKS: [string, RegExp][] = [
  ["react", /node_modules\/(react|react-dom|scheduler)\//],
  ["markdown", /node_modules\/(react-markdown|remark-.+|unified|micromark.*|mdast.*|hast.*|unist.*|vfile.*|bail|trough|is-plain-obj|devlop|character-entities.*|decode-named-character-reference|trim-lines|space-separated-tokens|comma-separated-tokens|property-information|html-url-attributes|ccount|markdown-table|longest-streak|zwitch|estree-util-.+|html-void-elements|stringify-entities|escape-string-regexp|github-slugger|style-to-.+|web-namespaces)\//],
  ["motion", /node_modules\/(motion-panels|motion-dom|motion-utils|framer-motion|motion)\//],
  // Mermaid is ~11 MB of chunks and arrives only when a reply carries a diagram (2026-12-04): one
  // named chunk keeps it out of the app chunk's import graph analysis and makes the lazy import
  // legible in the build table (docs/design/DESIGN.md §8.1).
  [
    "mermaid",
    /node_modules\/(mermaid|@mermaid-js|@braintree|@iconify|@upsetjs|cytoscape.*|dagre-d3-es|d3|d3-[a-z]+|elkjs|khroma|roughjs|dayjs|marked|dompurify|katex|chevrotain|stylis|es-toolkit|lodash-es|internmap|delaunator|robust-predicates|rw|sax|ts-dedent|uuid|vscode-languageserver-types|@types\/(d3|geojson|trusted-types|cytoscape))\//,
  ],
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
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: { host: "127.0.0.1", port: 5199, strictPort: true },
  preview: { host: "127.0.0.1", port: 5199, strictPort: true },
})
