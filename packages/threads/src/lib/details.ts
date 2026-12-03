import { createContext, useContext, useEffect, useState } from "react"

import type { ThreadMeta, ViewerEvent } from "@/shared/types"
import { fetchEvent } from "@/lib/api"

export interface DetailState {
  event?: ViewerEvent
  loading: boolean
  error?: string
}

export const DetailIdentity = createContext<Pick<ThreadMeta, "host" | "tmuxServer" | "serverId" | "generation"> | null>(null)

export function useDetail(
  session: string | null,
  paneId: string,
  seq: number | undefined,
  enabled: boolean,
  chunkEnd?: number,
): DetailState {
  const identity = useContext(DetailIdentity)
  const host = identity?.host
  const tmuxServer = identity?.tmuxServer
  const serverId = identity?.serverId
  const generation = identity?.generation
  const key = JSON.stringify([host, tmuxServer, serverId, generation, session, paneId, seq, chunkEnd])
  const [result, setResult] = useState<{ key: string; detail: DetailState }>()

  useEffect(() => {
    if (!enabled || !session || seq === undefined) return
    let live = true
    fetchEvent(session, paneId, seq, chunkEnd, serverId === undefined ? undefined : { host, tmuxServer, serverId, generation })
      .then((event) => {
        if (live) setResult({ key, detail: { event, loading: false } })
      })
      .catch((error: unknown) => {
        if (!live) return
        setResult({ key, detail: { loading: false, error: error instanceof Error ? error.message : String(error) } })
      })
    return () => {
      live = false
    }
  }, [session, paneId, seq, enabled, chunkEnd, host, tmuxServer, serverId, generation, key])

  return result?.key === key ? result.detail : { loading: enabled && Boolean(session) && seq !== undefined }
}
