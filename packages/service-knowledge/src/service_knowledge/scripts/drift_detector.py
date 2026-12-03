#!/usr/bin/env python3
import fnmatch
import json
import os
import sys
from collections.abc import Iterator
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, cast

# bootstrap.py is a sibling in this consolidated scripts/ dir (no cross-skill hop).
sys.path.insert(0, str(Path(__file__).parent))
from bootstrap import RootResolutionError, _gitnexus_repo_name, find_service_for_path, get_project_root, get_registry_path, get_service, is_gitnexus_available, load_registry, run_gitnexus_json, save_registry  # type: ignore[import-not-found]  # noqa: E402

# Hard cap on per-item gitnexus enrichment: beyond this many drifted candidates the scan
# falls back to mtime instead of fanning out a gitnexus subprocess per file (which OOMs the
# host on a broad/unfiltered territory — xtrm-08i0b). Override via DRIFT_MAX_ENRICH.
MAX_ENRICH_CANDIDATES = int(os.environ.get("DRIFT_MAX_ENRICH", "200"))

# Drift-cause tags (B4 — shared with the drift CLI and the post-merge/post-checkout/
# post-rewrite hooks; hooks own their copies, this module must not import them).
# ``initial-sync-needed`` marks a catalogued-but-never-verified service; ``ref-range``
# marks committed drift decided by ``last_sync_ref..HEAD`` (ref wins over wall-clock);
# ``mtime-heuristic`` is the timestamp/uncommitted fallback; ``range-unknown`` is the
# fallback when a recorded ref cannot be resolved by git (rewritten/gc'd history).
REASON_INITIAL_SYNC = "initial-sync-needed"
REASON_REF_RANGE = "ref-range"
REASON_MTIME = "mtime-heuristic"
REASON_RANGE_UNKNOWN = "range-unknown"


class UnverifiableHistory(RuntimeError):
    """scan_drift refuses because sync history is unknown for these services (fail closed).

    ``service_ids`` lets callers (CI, CLI) list EVERY affected service structurally instead of
    relying on the human message, which any log line may truncate."""

    def __init__(self, message: str, service_ids: list[str]) -> None:
        super().__init__(message)
        self.service_ids = list(service_ids)

def check_drift(file_path: str, project_root: str | None = None) -> dict:
    if project_root is None:
        try: project_root = get_project_root()
        except RootResolutionError: return {"drift": False, "reason": "Cannot resolve project root"}
    project_root = cast(str, project_root)
    fp = Path(file_path)
    if fp.is_absolute():
        try: file_path = str(fp.relative_to(project_root))
        except ValueError: pass
    service_id = find_service_for_path(file_path, project_root)
    if not service_id: return {"drift": False, "reason": "No service owns this file"}
    service = get_service(service_id, project_root)
    if not service: return {"drift": False, "reason": "Service not found in registry"}
    return {"drift": True, "service_id": service_id, "service_name": service.get("name", service_id), "skill_path": service.get("skill_path"), "last_sync": service.get("last_sync", ""), "file_path": file_path, "message": f"[Skill Sync]: Implementation drift detected in '{service_id}'. File '{file_path}' was modified."}

def check_drift_from_hook_stdin() -> None:
    try: data = json.load(sys.stdin)
    except (json.JSONDecodeError, EOFError): sys.exit(0)
    file_path = data.get("tool_input", {}).get("file_path", "")
    if not file_path: sys.exit(0)
    result = check_drift(file_path)
    if result.get("drift"): print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": result["message"]}}))
    sys.exit(0)

def _print_missing_registry_hint(project_root: str | None = None) -> None:
    if project_root is None:
        try: project_root = get_project_root()
        except RootResolutionError: project_root = "."
    project_root = cast(str, project_root)
    root = Path(project_root)
    # Diagnostic only: lists the registry search order. The .claude/skills entry
    # is the legacy Claude-view read (back-compat); the canonical home is .xtrm packs.
    print(f"Registry not found. Expected one of: {root / 'service-registry.json'}, {root / '.claude/skills/service-registry.json (legacy view)'}, {root / '.xtrm/skills/*/service-registry.json'}", file=sys.stderr)

def update_sync_time(service_id: str, project_root: str | None = None) -> bool:
    try:
        registry = load_registry(project_root)
    except Exception:
        return False
    if "services" not in registry or service_id not in registry["services"]:
        return False
    registry["services"][service_id]["last_sync"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    registry["services"][service_id].pop("last_sync_ref_derived", None)  # a real stamp supersedes a derived ref
    try:
        # Resolve the root the same way load_registry does. On the CLI path
        # (`drift_detector.py sync <id>`) project_root is None; passing that straight to
        # _git_head ran `git -C None ...`, which raised and silently stored an empty ref —
        # so scan could never tier semantically (no_ref -> mtime fallback) for any service.
        resolved_root = project_root if project_root is not None else get_project_root()
        registry["services"][service_id]["last_sync_ref"] = _git_head(resolved_root)
    except Exception:
        registry["services"][service_id]["last_sync_ref"] = ""
    try:
        save_registry(registry, project_root)
        return True
    except Exception:
        return False

def _classify_tier(symbols: list[str], processes: list[str], changed_files: list[str]) -> str:
    if processes or len(symbols) >= 2 or len(changed_files) >= 3:
        return "high"
    if symbols or changed_files:
        return "medium"
    return "cosmetic"

def _extract_cross_territory(file_path: str, service_id: str, project_root: str) -> list[str]:
    registry = load_registry(project_root)
    text = (Path(project_root) / file_path).read_text(encoding="utf-8", errors="ignore")
    out = []
    for other_id, service in registry.get("services", {}).items():
        if other_id == service_id:
            continue
        for pattern in service.get("territory", []):
            base = pattern.replace("/**/*", "").replace("/**", "").rstrip("/")
            if base and base in text:
                out.append(f"cross-territory drift signal: {other_id}")
                break
    return out

def _git_head(project_root: str) -> str:
    import subprocess
    result = subprocess.run(["git", "-C", project_root, "rev-parse", "HEAD"], capture_output=True, text=True, check=False)
    return result.stdout.strip()


def _git_tracked_files(project_root: str) -> set[str] | None:
    """Set of git-tracked file paths (relative, POSIX), or None if git is unavailable.

    Territory globs match the FILESYSTEM, so build/vendor/cache trees (rust ``target/``,
    ``__pycache__``, ``node_modules``) get swept into the drift candidate set even though
    they are gitignored. Filtering candidates to tracked files is the primary defense
    against the OOM fan-out (xtrm-08i0b)."""
    import subprocess
    try:
        result = subprocess.run(["git", "-C", project_root, "ls-files", "-z"],
                                capture_output=True, text=True, check=False, timeout=10)
    except Exception:
        return None
    if result.returncode != 0:
        return None
    return {p for p in result.stdout.split("\0") if p}


def _git_diff_files(project_root: str, base_ref: str | None) -> list[str]:
    import subprocess
    if not base_ref:
        return []
    result = subprocess.run(["git", "-C", project_root, "diff", "--name-only", f"{base_ref}..HEAD"], capture_output=True, text=True, check=False)
    if result.returncode != 0:
        return []
    return [line.strip() for line in result.stdout.splitlines() if line.strip()]


def _normalize_detect_output(output: Any) -> list[str]:
    if isinstance(output, dict):
        raw = output.get("output", "")
    else:
        raw = output
    if not isinstance(raw, str):
        return []
    return [line.strip() for line in raw.splitlines() if line.strip()]


def _resolve_base_ref(base_ref: str | None, project_root: str) -> str | None:
    if base_ref:
        return base_ref
    import subprocess
    result = subprocess.run(["git", "-C", project_root, "rev-parse", "HEAD^1"], capture_output=True, text=True, check=False)
    candidate = result.stdout.strip()
    return candidate or None


def _gitnexus_compare(base_ref: str | None, repo_name: str, timeout: float = 2.0) -> tuple[str, list[str]]:
    if not base_ref:
        return "no_ref", []
    output = run_gitnexus_json(["detect_changes", "--scope", "compare", "--base-ref", base_ref], timeout, repo_name)
    if output is None:
        return "cli_error", []
    lines = _normalize_detect_output(output)
    return "ok", lines


def _enrich_item(item: dict, project_root: str, repo_name: str, base_ref: str | None) -> dict:
    resolved_base_ref = _resolve_base_ref(base_ref, project_root)
    status, lines = _gitnexus_compare(resolved_base_ref, repo_name)
    changed_files = _git_diff_files(project_root, resolved_base_ref)
    symbols = [line for line in lines if item["file_path"] in line]
    processes = []
    if status == STATUS_OK and changed_files and item["file_path"] in changed_files:
        processes.append("compare-range")
    item["gitnexus_status"] = status
    item["tier_source"] = "gitnexus" if status == STATUS_OK else "mtime"
    item["symbols"] = list(dict.fromkeys(symbols))
    item["processes"] = list(dict.fromkeys(processes))
    item["cross_territory"] = _extract_cross_territory(item["file_path"], item["service_id"], project_root)
    item["tier"] = _classify_tier(item["symbols"], item["processes"], changed_files)
    if item["tier_source"] != "gitnexus":
        item["tier"] = "unknown"
    return item

def _service_last_sync_ref(service: dict[str, Any]) -> str | None:
    value = service.get("last_sync_ref")
    return value if isinstance(value, str) and value else None


def _territory_base(pattern: str) -> str:
    """Base dir of a territory glob (pure path math, no filesystem scan)."""
    return pattern.replace("/**/*", "").replace("/**", "").replace("/*", "").rstrip("/")


def _path_in_territory(path: str, patterns: list[str]) -> bool:
    """Pure path match (no filesystem scan): fnmatch + base-prefix fallback.

    Same contract as the drift hooks and the index ranker — kept local (not
    imported) so this vendored script stays hook-independent (B4 NON_GOALS).
    """
    for pattern in patterns:
        if not isinstance(pattern, str) or not pattern:
            continue
        try:
            if fnmatch.fnmatch(path, pattern):
                return True
        except Exception:
            continue
        base = _territory_base(pattern)
        if base and (path == base or path.startswith(base + "/")):
            return True
    return False


def _is_valid_ref(ref: str, project_root: str) -> bool:
    """True when git can resolve ``ref`` to a commit (handles gc/rewritten history)."""
    import subprocess

    try:
        result = subprocess.run(
            ["git", "-C", project_root, "cat-file", "-e", f"{ref}^{{commit}}"],
            capture_output=True, text=True, check=False, timeout=10,
        )
    except Exception:
        return False
    return result.returncode == 0


def _git_out(project_root: str, *args: str) -> str | None:
    """stdout of ``git -C root args`` (stripped), or None on any failure."""
    import subprocess

    try:
        result = subprocess.run(["git", "-C", project_root, *args], capture_output=True, text=True, check=False, timeout=15)
    except Exception:
        return None
    return result.stdout.strip() if result.returncode == 0 else None


def _is_ancestor(project_root: str, older: str, newer: str) -> bool:
    import subprocess

    try:
        return subprocess.run(["git", "-C", project_root, "merge-base", "--is-ancestor", older, newer],
                              capture_output=True, check=False, timeout=15).returncode == 0
    except Exception:
        return False


def _older_commit(project_root: str, a: str, b: str) -> str | None:
    """The more conservative (older) of two commits: the ancestor, else their merge base."""
    if a == b or _is_ancestor(project_root, a, b):
        return a
    if _is_ancestor(project_root, b, a):
        return b
    return _git_out(project_root, "merge-base", a, b)


def migrate_legacy_refs(project_root: str | None = None, apply: bool = False) -> list[dict[str, Any]]:
    """Derive a CONSERVATIVE ``last_sync_ref`` for services that have ``last_sync`` but no usable ref.

    ``scan_drift`` fails closed on those (legacy registries predate refs). The derivation is an
    estimate, so it errs towards an OLDER commit (a ref that is too old over-reports drift; one
    that is too new would hide it).

      * ``registry-stamp-parent`` is the ANCHOR and is required: the parent of the OLDEST commit
        that introduced this exact ``last_sync`` string into any ``<registry>`` file (pickaxe on the
        bare value, over every path the registry has had, so formatting and a moved registry do not
        matter). The stamp was written after the verified state, so its parent is topologically
        at or after it, and nothing the derivation returns is ever newer than it.
      * ``rev-list-before`` (``git rev-list -1 --first-parent --before=<last_sync> HEAD``) is
        selected by commit DATE along the main line only (a branch commit dated before the sync but
        merged after it is not on the first-parent chain, so it cannot be returned), and it can only
        LOWER the anchor: the result is the older of the two, or their merge base when
        they diverge. Every outcome is an ancestor of the anchor.

    "Main line" means HEAD's first-parent chain, so run ``drift migrate`` on the integration branch.
    Known limit (git cannot distinguish them): a MAIN-LINE commit dated before ``last_sync`` whose
    stamp was committed only later looks the same as a commit made during the sync; such a change
    is treated as already verified. Review ``drift migrate`` output (dry-run) before ``--apply``.

    Refuses (per service, with a named reason) on a shallow clone, a ``last_sync`` in the future,
    a ``last_sync`` that no committed registry history contains (nothing to anchor on), or a
    stamp commit with no parent. Dry-run unless ``apply``; ``apply`` writes
    ``last_sync_ref`` and ``last_sync_ref_derived: true`` (cleared by any real sync/reconcile stamp).
    Never-synced services are skipped: they need an initial verified sync, not a migration."""
    root = project_root if project_root is not None else get_project_root()
    registry = load_registry(root)
    registry_rel = os.path.relpath(get_registry_path(root), root)
    shallow = _git_out(root, "rev-parse", "--is-shallow-repository") == "true"
    now = datetime.now(timezone.utc)
    results: list[dict[str, Any]] = []
    changed = False
    for service_id, service in registry.get("services", {}).items():
        raw = service.get("last_sync", "")
        try:
            sync_time = datetime.fromisoformat(raw.replace("Z", "+00:00")) if raw else None
        except ValueError:
            sync_time = None
        if sync_time is None:
            continue
        if sync_time.tzinfo is None:
            sync_time = sync_time.replace(tzinfo=timezone.utc)
        ref = _service_last_sync_ref(service)
        if ref and _is_valid_ref(ref, root):
            continue  # already verifiable
        item: dict[str, Any] = {"service_id": service_id, "last_sync": raw, "previous_ref": ref, "candidates": {}}
        results.append(item)
        if shallow:
            item.update(status="refused", reason="shallow clone: history is incomplete (git fetch --unshallow first)")
            continue
        if sync_time > now:
            item.update(status="refused", reason="last_sync is in the future")
            continue
        candidates: dict[str, str] = {}
        registry_name = os.path.basename(registry_rel)
        stamps = _git_out(root, "log", "--reverse", "--format=%H", "-S", raw, "--",
                          registry_rel, f":(glob)**/{registry_name}", registry_name)
        stamp = stamps.splitlines()[0] if stamps else None
        if not stamp:
            item.update(status="refused", reason="no commit in the registry history introduced this last_sync "
                        "(uncommitted or hand-edited stamp): nothing to anchor a conservative ref on")
            continue
        parent = _git_out(root, "rev-parse", f"{stamp}^")
        if not parent or not _is_valid_ref(parent, root):
            item.update(status="refused", reason="the commit that introduced this last_sync has no parent commit")
            continue
        candidates["registry-stamp-parent"] = parent
        before = _git_out(root, "rev-list", "-1", "--first-parent", f"--before={sync_time.isoformat()}", "HEAD")
        if not before or not _is_valid_ref(before, root):
            # Nothing on the first-parent chain at or before last_sync: the stamp date predates the
            # history we can see (clone/graft/rewritten), so the anchor alone is not trustworthy.
            item.update(status="refused", reason="no commit on the current branch's first-parent history at or "
                        "before last_sync (history older than the stamp is missing or rewritten)")
            continue
        candidates["rev-list-before"] = before
        item["candidates"] = candidates
        chosen: str | None = None
        for sha in candidates.values():
            chosen = sha if chosen is None else _older_commit(root, chosen, sha)
            if chosen is None:
                break
        if not chosen or not _is_valid_ref(chosen, root):
            item.update(status="refused", reason="candidate commits diverged and share no usable ancestor")
            continue
        item.update(status="derived", ref=chosen)
        if apply:
            service["last_sync_ref"] = chosen
            service["last_sync_ref_derived"] = True
            changed = True
    if apply and changed:
        save_registry(registry, root)
    return results


def _ref_changed_in_territory(project_root: str, ref: str, territory: list[str]) -> list[str] | None:
    """Committed files in ``ref..HEAD`` that match the service territory.

    Returns None when git cannot answer (bad ref / git failure) so the caller
    fails closed instead of trusting a timestamp.
    """
    import subprocess

    patterns = [p for p in (territory or []) if isinstance(p, str) and p]
    if not patterns:
        return []
    if not _is_valid_ref(ref, project_root):
        return None
    try:
        result = subprocess.run(
            # Include both endpoints of renames, including moves out of a territory.
            ["git", "-C", project_root, "diff", "--no-renames", "--name-only", "-z", f"{ref}..HEAD"],
            capture_output=True, text=True, check=False, timeout=15,
        )
    except Exception:
        return None
    if result.returncode != 0:
        return None
    changed = [path for path in result.stdout.split("\0") if path]
    return [f for f in changed if _path_in_territory(f, patterns)]


def _working_tree_changed_files(project_root: str) -> set[str] | None:
    """Tracked working-tree modifications vs HEAD (staged + unstaged, no mtime).

    Returns None when git cannot answer so the caller falls back to mtime.
    Untracked files are intentionally excluded: the tracked-files filter below
    already drops them (xtrm-08i0b), so including them would only add noise.
    """
    import subprocess

    try:
        result = subprocess.run(
            ["git", "-C", project_root, "diff", "--name-only", "HEAD"],
            capture_output=True, text=True, check=False, timeout=15,
        )
    except Exception:
        return None
    if result.returncode != 0:
        return None
    return {line.strip() for line in result.stdout.splitlines() if line.strip()}


def territory_gitignore_report(project_root: str | None = None) -> list[dict]:
    """Per (service, territory pattern), report filesystem-glob matches that are NOT git-tracked
    — i.e. gitignored build/vendor/cache files a glob sweeps in (xtrm-br179).

    Read-only. Returns one entry per pattern with a nonzero ignored-delta (empty if git is
    unavailable or no registry). These files are already dropped at scan time by the
    ``_git_tracked_files`` filter (xtrm-08i0b), so this is an advisory lint: a flagged pattern is
    matching the filesystem rather than git and should be narrowed (e.g. ``dir/**/*`` ->
    ``dir/**/*.py``) so the territory tracks only real source.
    """
    if project_root is None:
        try:
            project_root = get_project_root()
        except RootResolutionError:
            return []
    project_root = cast(str, project_root)
    root = Path(project_root)
    if not get_registry_path(project_root).exists():
        return []
    tracked = _git_tracked_files(project_root)
    if tracked is None:
        return []
    registry = load_registry(project_root)
    report: list[dict] = []
    for service_id, service in registry.get("services", {}).items():
        for pattern in service.get("territory", []):
            fs = [str(p.relative_to(root)) for p in root.glob(pattern) if p.is_file()]
            if not fs:
                continue
            ignored = sorted(f for f in fs if f not in tracked)
            if ignored:
                report.append({
                    "service_id": service_id, "pattern": pattern, "fs": len(fs),
                    "tracked": len(fs) - len(ignored), "ignored": len(ignored),
                    "samples": ignored[:3],
                })
    return report


# Availability reasons come from bootstrap.is_gitnexus_available(); statuses are what a
# drift item reports. Named because "the operator turned it off" and "the binary is not
# installed" are different facts that used to collapse onto one string.
REASON_DISABLED = "disabled by GITNEXUS_DISABLE"
REASON_ABSENT = "absent"

STATUS_OK = "ok"
STATUS_DISABLED = "disabled"
STATUS_ABSENT = "absent"
STATUS_NO_REF = "no_ref"
STATUS_CLI_ERROR = "cli_error"


def graph_status_for(reason: str, last_sync_ref: str | None) -> str:
    """Map an availability reason to the item's gitnexus_status.

    Disabled and absent stay distinct: a reader must be able to tell an operator decision
    from a missing binary. Anything else is either no ref to compare against or a real CLI
    failure.
    """
    if reason == REASON_DISABLED:
        return STATUS_DISABLED
    if reason == REASON_ABSENT:
        return STATUS_ABSENT
    if not last_sync_ref:
        return STATUS_NO_REF
    return STATUS_CLI_ERROR


def apply_graph_availability(item: dict, reason: str) -> dict:
    """Stamp one drift item when the graph could not enrich it.

    The single place that decides an item's graph status; a test can therefore guard the
    wiring, not only the mapping.
    """
    item["gitnexus_status"] = graph_status_for(reason, item.get("last_sync_ref"))
    item["tier_source"] = "mtime"
    item["tier"] = "unknown"
    return item


def _territory_files(root: Path, patterns: list[str]) -> Iterator[Path]:
    for pattern in patterns:
        # Python 3.12 pathlib globs ending in ** or / yield directories, not files.
        if pattern.endswith("/"):
            pattern += "**/*"
        elif pattern == "**" or pattern.endswith("/**"):
            pattern += "/*"
        for path in root.glob(pattern):
            if path.is_file():
                yield path


def scan_drift(project_root: str | None = None, enrich_with_gitnexus: bool = False, use_gitnexus: bool = True) -> list[dict]:
    if project_root is None:
        try:
            project_root = get_project_root()
        except RootResolutionError:
            return []
    project_root = cast(str, project_root)
    root = Path(project_root)
    if not get_registry_path(project_root).exists():
        _print_missing_registry_hint(project_root)
        return []
    registry = load_registry(project_root)
    drifted = []
    unverifiable: list[tuple[str, Any]] = []
    for service_id, service in registry.get("services", {}).items():
        last_sync_str = service.get("last_sync", "")
        try:
            sync_time = datetime.fromisoformat(last_sync_str.replace("Z", "+00:00")) if last_sync_str else None
            # A date-only `last_sync` ("YYYY-MM-DD") parses to a TZ-NAIVE datetime, while every
            # mtime comparison below uses `datetime.fromtimestamp(..., tz=timezone.utc)`. Comparing
            # the two raised `TypeError: can't compare offset-naive and offset-aware datetimes`
            # and took the whole scan (and the CI gate on it) down for every service (XTRM-772).
            if sync_time is not None and sync_time.tzinfo is None:
                sync_time = sync_time.replace(tzinfo=timezone.utc)
        except ValueError:
            sync_time = None
        # A service with no (or unparseable, e.g. the "never" sentinel) last_sync has been
        # CATALOGUED but never verified-synced. Surface its WHOLE territory as drift (needs an
        # initial verified sync) instead of skipping — skipping is exactly how a bulk
        # timestamp-less catalog masked real drift: the mtime pre-filter returned 0 and every
        # service looked clean (xtrm-008tr). Compare against the epoch so every tracked file
        # counts; the git-tracked filter + enrichment cap below keep the candidate set bounded.
        # Tagged initial-sync-needed (B4) so markers never misattribute it to a merge.
        never_synced = sync_time is None
        territory = service.get("territory", [])
        ref = _service_last_sync_ref(service)
        if never_synced:
            floor = datetime.fromtimestamp(0, tz=timezone.utc)
            for fp in _territory_files(root, territory):
                if datetime.fromtimestamp(fp.stat().st_mtime, tz=timezone.utc) > floor:
                    drifted.append({"service_id": service_id, "service_name": service.get("name", service_id), "file_path": str(fp.relative_to(root)), "last_sync": last_sync_str, "last_sync_ref": ref, "never_synced": True, "reason": REASON_INITIAL_SYNC})
            continue
        # B4 ref-vs-timestamp precedence (pairs with Layer 1): when a valid ref exists,
        # committed drift is decided by ref..HEAD — never by wall-clock. mtime lies under
        # clock skew and cherry-picks (rewritten committer dates, preserved mtimes), but
        # the ref range is the source of truth. Working-tree edits are decided by git
        # working-tree state, also without mtime. Only uncommitted-state failures may
        # fall back to mtime; missing or unavailable required history must fail closed.
        if ref:
            committed = _ref_changed_in_territory(str(project_root), ref, territory)
            if committed is not None:
                for rel in committed:
                    drifted.append({"service_id": service_id, "service_name": service.get("name", service_id), "file_path": rel, "last_sync": last_sync_str, "last_sync_ref": ref, "never_synced": False, "reason": REASON_REF_RANGE})
                committed_set = set(committed)
                working = _working_tree_changed_files(str(project_root))
                if working is not None:
                    for rel in sorted(working):
                        if rel not in committed_set and _path_in_territory(rel, territory):
                            drifted.append({"service_id": service_id, "service_name": service.get("name", service_id), "file_path": rel, "last_sync": last_sync_str, "last_sync_ref": ref, "never_synced": False, "reason": REASON_MTIME})
                else:
                    # Git could not report working-tree state: mtime fallback for
                    # uncommitted edits only (committed drift already covered by the ref).
                    floor = sync_time if sync_time is not None else datetime.fromtimestamp(0, tz=timezone.utc)
                    for fp in _territory_files(root, territory):
                        rel = str(fp.relative_to(root))
                        if rel in committed_set:
                            continue
                        if datetime.fromtimestamp(fp.stat().st_mtime, tz=timezone.utc) > floor:
                            drifted.append({"service_id": service_id, "service_name": service.get("name", service_id), "file_path": rel, "last_sync": last_sync_str, "last_sync_ref": ref, "never_synced": False, "reason": REASON_MTIME})
                continue
        # Fail closed, but keep scanning so ONE error names every affected service
        # (a legacy registry usually has several) instead of one per retry.
        unverifiable.append((service_id, ref))
    if unverifiable:
        listed = ", ".join(f"'{sid}' (last_sync_ref={r!r})" for sid, r in unverifiable)
        raise UnverifiableHistory(
            f"Cannot verify required history for {len(unverifiable)} service(s): {listed}. "
            "Legacy registry (last_sync without last_sync_ref)? Run `service-knowledge drift migrate` "
            "(dry-run; add --apply) to derive a conservative ref from each last_sync, or after verifying "
            "a service record a ref once with `drift_detector.py sync <service_id>`; "
            "otherwise restore the missing git history.",
            [sid for sid, _ in unverifiable],
        )
    if not drifted:
        return []
    # Ref-range paths were tracked in history, including deletions absent from ls-files.
    # Filter filesystem candidates to tracked files before enrichment (xtrm-08i0b).
    tracked = _git_tracked_files(project_root)
    if tracked is not None:
        before = len(drifted)
        drifted = [d for d in drifted if d["reason"] == REASON_REF_RANGE or d["file_path"] in tracked]
        dropped = before - len(drifted)
        if dropped:
            # Advisory: a territory glob is matching gitignored build/vendor/cache files. They are
            # safely excluded here (xtrm-08i0b), but the pattern should be narrowed (xtrm-br179).
            print(f"drift_detector: dropped {dropped} gitignored candidate(s) swept in by territory "
                  f"globs; run 'drift_detector.py validate-territories' to find which to narrow.",
                  file=sys.stderr)
        if not drifted:
            return []
    # Hard cap: an unbounded candidate set fans out one gitnexus subprocess per file and OOMs
    # the host. Beyond the cap, fall back to mtime and warn loudly (xtrm-08i0b).
    if use_gitnexus and len(drifted) > MAX_ENRICH_CANDIDATES:
        print(f"drift_detector: {len(drifted)} drifted candidates exceed "
              f"DRIFT_MAX_ENRICH={MAX_ENRICH_CANDIDATES}; skipping gitnexus enrichment "
              f"(mtime-only). Narrow the service territory globs or raise DRIFT_MAX_ENRICH.",
              file=sys.stderr)
        use_gitnexus = False
    if not use_gitnexus:
        for item in drifted:
            item["gitnexus_status"] = STATUS_DISABLED
            item["tier_source"] = "mtime"
            item["tier"] = "unknown"
        return drifted
    ok, reason = is_gitnexus_available(timeout=2.0)
    if not ok:
        for item in drifted:
            apply_graph_availability(item, reason)
        print(f"gitnexus enrichment skipped: {reason}", file=sys.stderr)
        return drifted
    out = []
    for item in drifted:
        try:
            out.append(_enrich_item(item, project_root, _gitnexus_repo_name(project_root), item.get("last_sync_ref")))
        except Exception as exc:
            item["gitnexus_status"] = STATUS_CLI_ERROR
            item["tier_source"] = "mtime"
            item["tier"] = "unknown"
            print(f"gitnexus enrichment skipped for {item['file_path']}: {exc}", file=sys.stderr)
            out.append(item)
    return out

def main() -> None:
    args = sys.argv[1:]
    if not args:
        sys.exit(1)
    enrich = "--enrich-with-gitnexus" in args
    no_gitnexus = "--no-gitnexus" in args
    cmd = args[0]
    if cmd == "check-hook":
        check_drift_from_hook_stdin()
    elif cmd == "check" and len(args) > 1:
        r = check_drift(args[1])
        print(r["message"] if r.get("drift") else f"No drift: {r.get('reason', 'OK')}")
    elif cmd == "sync" and len(args) > 1:
        sys.exit(0 if update_sync_time(args[1]) else 1)
    elif cmd == "migrate":
        apply = "--apply" in args
        results = migrate_legacy_refs(apply=apply)
        if not results:
            print("Nothing to migrate: every synced service already has a resolvable last_sync_ref.")
            return
        for r in results:
            print(f"  {r['service_id']}: {r['status']}"
                  + (f" -> {r['ref'][:12]}  (candidates: {', '.join(f'{k}={v[:12]}' for k, v in r['candidates'].items())})" if r["status"] == "derived" else f"  ({r['reason']})"))
        if any(r["status"] == "refused" for r in results):
            sys.exit(1)
        print("Applied." if apply else "Dry run: nothing written. Re-run with --apply to record the derived refs.")
    elif cmd == "validate-territories":
        report = territory_gitignore_report()
        if not report:
            print("Territory validation: no gitignored files swept in by any territory glob "
                  "(or git/registry unavailable).")
            return
        total = sum(r["ignored"] for r in report)
        print(f"Territory validation: {len(report)} pattern(s) sweep in {total} gitignored file(s). "
              "These are dropped at scan time but indicate the glob should be narrowed:")
        for r in report:
            print(f"  [{r['service_id']}] '{r['pattern']}': {r['fs']} fs / {r['tracked']} tracked / "
                  f"{r['ignored']} ignored")
            print(f"      e.g. {r['samples']}")
        print("Tip: narrow recursive globs (e.g. 'dir/**/*' -> 'dir/**/*.py') so the territory "
              "tracks only real source.")
    elif cmd == "scan":
        try:
            d = scan_drift(enrich_with_gitnexus=enrich, use_gitnexus=not no_gitnexus)
        except RuntimeError as exc:  # fail closed on unknown history: a message, not a traceback
            print(f"drift_detector: cannot determine drift: {exc}", file=sys.stderr)
            sys.exit(2)
        if not d:
            print("No drift detected.")
            return
        print(f"Found {len(d)} drifted service(s):")
        for i in d:
            print(f"  {i['service_id']}: {i['file_path']} (last sync: {i['last_sync']})")
            print(f"    gitnexus_status={i.get('gitnexus_status', 'absent')} tier_source={i.get('tier_source', 'mtime')} tier={i.get('tier', 'unknown')} symbols={','.join(i.get('symbols', [])) or '-'} processes={','.join(i.get('processes', [])) or '-'} cross_territory={'; '.join(i.get('cross_territory', [])) or '-'}")
    else:
        sys.exit(1)

if __name__ == "__main__": main()
