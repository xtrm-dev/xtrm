// A serve with no bundler in it (XTRM-1067, XTRM-1142).
//
// Until now the only way to run Threads' API was inside Vite: `threadsApi()` mounts the same
// middleware under the dev server and under `vite preview`. Vite keeps a module graph, a transform
// pipeline and esbuild's native side resident, and that floor — measured at 304 MiB before a single
// pane was discovered — put the 400 MiB host target out of reach no matter how little Threads
// itself retained. This entry serves `dist/` from disk and mounts `handleApi` directly, so the
// measurement reflects the service instead of the toolchain.
//
//   npm run build && npm run serve        # http://127.0.0.1:5199
//   PORT=0 npm run serve                  # ephemeral port, prints the bound origin

import { createServer } from "node:http"
import { createReadStream, statSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { extname, join, normalize, resolve, sep } from "node:path"

import { handleApi, INTERNAL_ERROR } from "./api.ts"
import { TMUX_SOCKET } from "./tmux.ts"

const ROOT = resolve(import.meta.dirname, "..", "dist")
const INDEX = join(ROOT, "index.html")
const PORT = Number(process.env.PORT ?? 5199)
const HOST = process.env.HOST ?? "127.0.0.1"

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
}

/** An asset name carries its content hash, so it is immutable; the shell must be revalidated. */
function cacheControl(path: string): string {
  return path.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-store"
}

function sendFile(res: ServerResponse, path: string): void {
  res.statusCode = 200
  res.setHeader("content-type", MIME[extname(path)] ?? "application/octet-stream")
  res.setHeader("cache-control", cacheControl(path))
  createReadStream(path).pipe(res)
}

/** Resolve a request path inside `dist/`, or answer the shell for an application route. */
function staticPath(pathname: string): { path: string; shell: boolean } | null {
  const decoded = decodeURIComponent(pathname)
  const relative = normalize(decoded).replace(/^([/\\])+/, "")
  if (relative && !relative.startsWith("..")) {
    const candidate = join(ROOT, relative)
    if (candidate.startsWith(ROOT + sep)) {
      try {
        if (statSync(candidate).isFile()) return { path: candidate, shell: false }
      } catch {
        // not a file: fall through to the shell
      }
    }
  }
  try {
    if (statSync(INDEX).isFile()) return { path: INDEX, shell: true }
  } catch {
    return null
  }
  return null
}

const server = createServer((req, res) => {
  handleApi(req, res)
    .then((handled) => {
      if (handled) return
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname
      const resolved = staticPath(pathname)
      if (!resolved) {
        res.statusCode = 503
        res.setHeader("content-type", "text/plain; charset=utf-8")
        res.end("no build: run npm run build")
        return
      }
      // The shell answers application routes only: a missing file is a miss, not the app.
      if (resolved.shell && extname(pathname)) {
        res.statusCode = 404
        res.setHeader("content-type", "text/plain; charset=utf-8")
        res.end("not found")
        return
      }
      sendFile(res, resolved.path)
    })
    .catch((error: unknown) => {
      console.error("[threads] serve error", error)
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader("content-type", "application/json; charset=utf-8")
      }
      res.end(JSON.stringify({ error: INTERNAL_ERROR }))
    })
})

server.listen(PORT, HOST, () => {
  const address = server.address()
  const origin = typeof address === "object" && address ? `http://${HOST}:${address.port}` : `${HOST}:${PORT}`
  console.info(`[threads] serving ${ROOT}`)
  // Same line the Vite plugin prints (server/plugin.ts), so a reader of the log learns which tmux
  // server every call names without knowing which entry is running (XTRM-1162 item 2).
  console.info(
    `[threads] tmux socket: ${TMUX_SOCKET}${process.env.PI_VIEWER_TMUX_SOCKET?.trim() ? " (PI_VIEWER_TMUX_SOCKET)" : " (default)"}`,
  )
  console.info(`READY ${origin}`)
})
