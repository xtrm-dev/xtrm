import { usePull } from "../app/queries.ts";
import { parsePullRef, usePrLinkedRefs } from "./pr.ts";
import { ReferenceActionsProvider } from "../refs/references.tsx";
import { useShell } from "../shell/context.tsx";
import { EmptyState, ErrorState, LoadingState } from "../ui/primitives.tsx";
import { PullPanelBody } from "./PullPanelBody.tsx";

/** PR drawer panel: overview, checks, reviews, conversation, files-changed summary, linked Substrate issues. */
export function PullPanel({ refValue, follow }: { refValue: string; follow: boolean }) {
  const { inspect } = useShell();
  const parsed = parsePullRef(refValue);
  const pull = usePull(parsed?.fullName ?? "", parsed?.number ?? null, follow);
  // Called before the early returns so the hook order never depends on the query state.
  const refs = usePrLinkedRefs(pull.data ?? null);

  if (!parsed) return <EmptyState icon="pull" title="Not a pull request reference" />;
  if (pull.isPending) return <LoadingState rows={6} label="Loading pull request" />;
  if (pull.isError) return <ErrorState title={`Could not read ${refValue}`} error={pull.error} />;
  const p = pull.data;

  return (
    <ReferenceActionsProvider open={(r) => inspect(r)} repo={parsed.fullName}>
      <PullPanelBody pull={p} refs={refs} />
    </ReferenceActionsProvider>
  );
}
