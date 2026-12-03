"""Regression coverage for the graph-availability reason -> status mapping.

The defect this pins: `is_gitnexus_available()` reports a missing binary as
reason "absent", but the drift item mapped only the operator-disabled reason, so
a host without the binary reported `cli_error` — a real-failure label. The
mapping is now a pure function so it can be tested without a registry, a git
tree, or a graph index.
"""
import pytest

from drift_detector import (
    REASON_ABSENT,
    REASON_DISABLED,
    STATUS_ABSENT,
    STATUS_CLI_ERROR,
    STATUS_DISABLED,
    STATUS_NO_REF,
    STATUS_OK,
    graph_status_for,
)


def test_missing_binary_is_absent_not_a_cli_failure():
    assert graph_status_for(REASON_ABSENT, "a" * 40) == STATUS_ABSENT


def test_operator_disable_stays_distinct_from_a_missing_binary():
    assert graph_status_for(REASON_DISABLED, "a" * 40) == STATUS_DISABLED
    assert graph_status_for(REASON_DISABLED, "a" * 40) != graph_status_for(REASON_ABSENT, "a" * 40)


def test_no_ref_is_reported_as_no_ref_when_the_graph_is_available():
    assert graph_status_for("ok", None) == STATUS_NO_REF
    assert graph_status_for("ok", "") == STATUS_NO_REF


def test_a_real_cli_failure_is_still_a_cli_error():
    assert graph_status_for("cli_error", "a" * 40) == STATUS_CLI_ERROR
    assert graph_status_for("boom: segfault", "a" * 40) == STATUS_CLI_ERROR


@pytest.mark.parametrize("reason", [REASON_ABSENT, REASON_DISABLED, "cli_error", "ok", "boom"])
def test_every_reason_maps_to_a_documented_failure_status(reason):
    # `ok` never reaches this mapper: success takes the enrichment path. Every reason
    # that does reach it must land on a documented label, never on an empty one.
    status = graph_status_for(reason, "a" * 40)
    assert status in {STATUS_DISABLED, STATUS_ABSENT, STATUS_NO_REF, STATUS_CLI_ERROR}
    assert status != STATUS_OK


def _one_drifted_item(tmp_path, monkeypatch):
    """A registry with one never-synced service, so `scan_drift` reaches the graph branch.

    `SERVICE_REGISTRY_PATH` and the two git/graph probes are stubbed: the test is about
    what `scan_drift` does with an unavailable graph, not about registry discovery.
    """
    import json

    import drift_detector as dd

    (tmp_path / "svc").mkdir()
    (tmp_path / "svc" / "a.py").write_text("x = 1\n", encoding="utf-8")
    registry = tmp_path / "registry.json"
    registry.write_text(
        json.dumps(
            {
                "version": "1.0",
                "services": {
                    "svc": {
                        "name": "svc",
                        "territory": ["svc/**"],
                        "last_sync": "",
                        "last_sync_ref": "a" * 40,
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("SERVICE_REGISTRY_PATH", str(registry))
    monkeypatch.setattr(dd, "_git_tracked_files", lambda root: None)
    return dd


def test_scan_drift_stamps_a_missing_binary_through_the_helper(tmp_path, monkeypatch):
    """Guards the WIRING at `scan_drift`'s call site, not just the mapping.

    Re-inlining the pre-fix ternary there
    (`"absent" if reason == REASON_DISABLED else ("no_ref" if ref is None else "cli_error")`)
    leaves the mapping tests green and makes this one fail: a missing binary would again be
    reported as a CLI failure.
    """
    dd = _one_drifted_item(tmp_path, monkeypatch)
    monkeypatch.setattr(dd, "is_gitnexus_available", lambda timeout=None: (False, dd.REASON_ABSENT))

    items = dd.scan_drift(str(tmp_path), use_gitnexus=True)

    assert items, "the fixture must yield a drifted item"
    assert {i["gitnexus_status"] for i in items} == {STATUS_ABSENT}
    assert {i["tier_source"] for i in items} == {"mtime"}
    assert {i["tier"] for i in items} == {"unknown"}


def test_scan_drift_keeps_a_cli_failure_distinct(tmp_path, monkeypatch):
    """The same call site must not flatten a real CLI failure into the absent label."""
    dd = _one_drifted_item(tmp_path, monkeypatch)
    monkeypatch.setattr(dd, "is_gitnexus_available", lambda timeout=None: (False, "cli_error"))

    items = dd.scan_drift(str(tmp_path), use_gitnexus=True)

    assert items, "the fixture must yield a drifted item"
    assert {i["gitnexus_status"] for i in items} == {STATUS_CLI_ERROR}
