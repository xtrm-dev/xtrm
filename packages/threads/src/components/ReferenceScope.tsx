import { createContext, useContext, type ReactNode } from "react"
const Repo = createContext<string | null>(null)
export function useReferenceRepository(): string | null { return useContext(Repo) }
export function ReferenceScope({ repository, children }: { repository?: string | null; children: ReactNode }) {
  return <Repo.Provider value={repository ?? null}>{children}</Repo.Provider>
}
