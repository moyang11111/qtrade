"""Offline contracts for the PR27B3 generation-bound research pipeline."""

from __future__ import annotations

import json
import hashlib
import multiprocessing
import os
import shutil
import sys
import threading
import time
import zipfile
from datetime import date, timedelta
from pathlib import Path

import pytest

from qtrade_adapters.deepseek_harness import github_market_snapshot, portal_refresh, snapshot_pipeline
from qtrade_adapters.deepseek_harness.portal_refresh_provider import (
    PROVIDER_VERSION,
    PortalPlanError,
    build_bound_plan,
)
from qtrade_adapters.deepseek_harness.portal_refresh_worker import PortalRefreshPlan


TARGET = "2026-08-28"
SYMBOLS = ["600519", "000001", "000002", "000003", "000004"]
_ACTIVATE_EVENTS: list[str] = []


def _accept_activation(_payload):
    _ACTIVATE_EVENTS.append("activate")
    return True


def _reject_activation(payload):
    _ACTIVATE_EVENTS.append("restore" if payload is None else "activate")
    return payload is None


def _track_activation(payload):
    _ACTIVATE_EVENTS.append("restore" if payload is None else "activate")
    return True


def _reject_prepare(_pipeline):
    return False


def _blocking_factor_records(_portal):
    while True:
        pass


def _blocking_plan(**_kwargs):
    while True:
        pass


def _blocking_callback(_value):
    while True:
        pass


def _fixture_plan_builder(**_kwargs):
    return PortalRefreshPlan(
        tuple(SYMBOLS), TARGET, "portal-universe-v1", True, "calendar-token", PROVIDER_VERSION,
    ), object()


def _fixture_exclusion_plan_builder(**_kwargs):
    return PortalRefreshPlan(
        tuple(SYMBOLS), TARGET, "planned-universe", True, "calendar-token",
        PROVIDER_VERSION, excluded_by_reason=(("risk_warning", 2),),
    ), object()


def _fixture_plan_inputs_builder(*, target_date, **_kwargs):
    return {
        "symbols": tuple(SYMBOLS),
        "metadata": {
            symbol: {
                "code": symbol,
                "name": symbol,
                "exchange": "SH" if symbol.startswith("6") else "SZ",
                "risk_warning": None,
                "suspended": False,
                "listed": True,
                "tradable": True,
                "history_rows": 320,
                "latest_trade_date": target_date,
                "computable": True,
                "eligible_reason": None,
            }
            for symbol in SYMBOLS
        },
    }


def _fixture(tmp_path: Path, *, legacy: bool = False, universe_token: str = "portal-universe-v1"):
    user_data = tmp_path / "user-data"
    state = user_data / "state"
    dates = [TARGET] if legacy else [
        (date.fromisoformat(TARGET) - timedelta(days=319 - index)).isoformat()
        for index in range(320)
    ]
    rows = {
        symbol: [{
            "code": f"{symbol}.{'SH' if symbol.startswith('6') else 'SZ'}",
            "date": trade_date,
            "open": 10.0 + index + offset / 100,
            "high": 11.0 + index + offset / 100,
            "low": 9.0 + index + offset / 100,
            "close": 10.5 + index + offset / 100,
            "volume": 1000 + index,
            "adjust": "qfq",
        } for offset, trade_date in enumerate(dates)]
        for index, symbol in enumerate(SYMBOLS)
    }
    metadata = [{
        "code": symbol,
        "name": symbol,
        "exchange": "SH" if symbol.startswith("6") else "SZ",
        "risk_warning": None,
        "suspended": False,
        "listed": True,
        "tradable": True,
        "history_rows": 1 if legacy else 320,
        "latest_trade_date": TARGET,
        "computable": True,
        "eligible_reason": None,
    } for symbol in SYMBOLS]
    publish = portal_refresh.publish_snapshot if legacy else portal_refresh.publish_snapshot_v2
    portal = publish(SYMBOLS, TARGET, rows, metadata, state_dir=state, user_data_dir=user_data, universe_token=universe_token)
    return user_data, state, portal


def _factors(scores=None):
    scores = scores or [1.25, 1.0, 0.0, -1.0, -1.25]
    return {
        "total": len(SYMBOLS),
        "computable": len(SYMBOLS),
        "valid_count": len(SYMBOLS),
        "records": [
            {"symbol": symbol, "values": {key: None for key in snapshot_pipeline.FACTOR_KEYS}, "score": score, "as_of": TARGET}
            for symbol, score in zip(sorted(SYMBOLS), scores)
        ],
    }


def test_market_bundle_round_trip_and_stale_import(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path / "source")
    snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    bundle = tmp_path / "market.zip"
    published = github_market_snapshot.export_bundle(user_data, bundle)
    assert published["target_date"] == TARGET
    destination = tmp_path / "destination" / "user-data"
    assert github_market_snapshot.import_bundle(destination, bundle, expected_sha256=published["sha256"]) == TARGET
    assert github_market_snapshot.import_bundle(destination, bundle) == "already_current"
    imported = snapshot_pipeline.read_current_pipeline(destination / "state", user_data_dir=destination)
    assert imported is not None
    assert imported.manifest["generation"] == snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data).manifest["generation"]


def test_cloud_collect_cli_uses_pipeline_status_contract_on_closed_day(tmp_path: Path, monkeypatch, capsys) -> None:
    from scripts import github_market_data

    user_data, state, portal = _fixture(tmp_path / "source")
    factors = _factors()
    snapshot_pipeline.publish_pipeline(
        portal, factors, snapshot_pipeline.build_decision_records(factors, target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    bundle = tmp_path / "unpublished.zip"
    monkeypatch.setattr(sys, "argv", [
        "github_market_data.py", "collect", "--user-data", str(user_data),
        "--target-date", "2026-08-29", "--bundle", str(bundle),
    ])
    assert github_market_data.main() == 0
    assert json.loads(capsys.readouterr().out)["result"] == "market_closed"
    assert json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))["state"] == "skip"
    assert not bundle.exists()


def test_market_bundle_rejects_corruption_without_changing_current(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path / "source")
    snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    bundle = tmp_path / "market.zip"
    github_market_snapshot.export_bundle(user_data, bundle)
    corrupted = tmp_path / "corrupted.zip"
    with zipfile.ZipFile(bundle) as source, zipfile.ZipFile(corrupted, "w") as target:
        for item in source.infolist():
            content = source.read(item.filename)
            if item.filename.endswith("bars_incr.db"):
                content = b"wrong" + content[5:]
            target.writestr(item, content)
    destination = tmp_path / "destination" / "user-data"
    with pytest.raises(github_market_snapshot.MarketSnapshotError):
        github_market_snapshot.import_bundle(destination, corrupted)
    assert snapshot_pipeline.read_current_pipeline(destination / "state", user_data_dir=destination) is None


def test_pair_checks_history_once_and_keeps_original_digest(tmp_path, monkeypatch):
    user_data, state, portal = _fixture(tmp_path)
    snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    calls = []
    read = portal_refresh._read_database_rows_history

    def counted(*args, **kwargs):
        rows = read(*args, **kwargs)
        calls.append(rows)
        return rows

    monkeypatch.setattr(portal_refresh, "_read_database_rows_history", counted)
    github_market_snapshot._verified_pair(user_data)
    assert len(calls) == 1
    payload = {"metadata": list(portal.metadata), "rows": calls[0]}
    legacy = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    assert hashlib.sha256(legacy).hexdigest() == portal.manifest["content_sha256"]
    pointer = state / "portal_refresh" / "current.json"
    broken = json.loads(pointer.read_text(encoding="utf-8"))
    broken["manifest_sha256"] = "0" * 64
    pointer.write_text(json.dumps(broken), encoding="utf-8")
    with pytest.raises(github_market_snapshot.MarketSnapshotError):
        github_market_snapshot._verified_pair(user_data)


def test_cloud_date_mismatch_skips_asset_then_runs_local(tmp_path, monkeypatch):
    import requests

    class Release:
        def raise_for_status(self):
            pass

        def json(self):
            return {"tag_name": "data-2026-08-27"}

        def close(self):
            pass

    calls = []
    def latest_only(url, **kwargs):
        assert url.endswith("/releases/latest")
        calls.append(url)
        return Release()

    def local(_base, target, **kwargs):
        assert not status.with_name("daily_update_1830.lock").exists()
        calls.append(target)
        return 0

    monkeypatch.setattr(requests, "get", latest_only)
    monkeypatch.setattr(snapshot_pipeline, "run_snapshot_pipeline", local)
    status = tmp_path / "state" / "daily_update_1830.status.json"
    assert github_market_snapshot.run_cloud_first(
        tmp_path, TARGET, user_data_dir=tmp_path, status_file=status,
        environment={"QTRADE_DATA_GITHUB_REPO": "owner/data", "QTRADE_DATA_GITHUB_TOKEN": "example"},
    ) == 0
    assert len(calls) == 2 and calls[1] == TARGET


def test_private_release_download_checks_digest_and_does_not_forward_token(tmp_path: Path, monkeypatch) -> None:
    payload = b"verified-test-asset"
    digest = hashlib.sha256(payload).hexdigest()
    calls = []

    class Response:
        def __init__(self, status_code, *, data=None, headers=None):
            self.status_code = status_code
            self.data = data
            self.headers = headers or {}

        def raise_for_status(self):
            assert self.status_code < 400

        def json(self):
            return {"tag_name": "data-2026-08-28", "assets": [{
                "name": "qtrade-market.zip", "state": "uploaded", "id": 12,
                "size": len(payload), "digest": f"sha256:{digest}",
            }]}

        def iter_content(self, _size):
            yield self.data

        def close(self):
            pass

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        if url.endswith("/latest"):
            return Response(200)
        if url.endswith("/assets/12"):
            return Response(302, headers={"Location": "https://release-assets.githubusercontent.com/asset"})
        return Response(200, data=payload)

    import requests
    monkeypatch.setattr(requests, "get", fake_get)
    output = tmp_path / "qtrade-market.zip"
    events = []
    result = github_market_snapshot.download_latest_bundle(
        "owner/private-data", "test-token", output, expected_target_date=TARGET,
        progress_fn=lambda done, total: events.append((done, total)),
    )
    assert events == [(0, len(payload)), (len(payload), len(payload))]
    assert result["sha256"] == digest
    assert output.read_bytes() == payload
    assert calls[0][1]["headers"]["Authorization"] == "Bearer test-token"
    assert "headers" not in calls[2][1]
    cancelled = threading.Event()
    with pytest.raises(github_market_snapshot.MarketSnapshotError, match="aborted"):
        github_market_snapshot.download_latest_bundle(
            "owner/private-data", "test-token", tmp_path / "other.zip", stop_event=cancelled,
            progress_fn=lambda done, total: cancelled.set() if done else None,
        )
    assert list(tmp_path.iterdir()) == [output]


def test_existing_update_button_can_activate_private_release(tmp_path: Path, monkeypatch) -> None:
    user_data, state, portal = _fixture(tmp_path / "source")
    snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    archive = tmp_path / "qtrade-market.zip"
    published = github_market_snapshot.export_bundle(user_data, archive)
    destination = tmp_path / "destination" / "user-data"
    status_file = tmp_path / "status" / "daily_update_1830.status.json"
    adopted = []

    def download(_repo, _token, output, **kwargs):
        assert kwargs["expected_target_date"] == TARGET
        kwargs["progress_fn"](512, 1024)
        status = json.loads(status_file.read_text(encoding="utf-8"))
        assert status["cloud_progress"] == {"phase": "downloading", "completed": 512, "total": 1024}
        shutil.copyfile(archive, output)
        return {"target_date": f"data-{TARGET}", "sha256": published["sha256"]}

    monkeypatch.setattr(github_market_snapshot, "download_latest_bundle", download)
    manual_path = status_file.with_name("daily_update_1830.manual.lock")
    manual_lease = snapshot_pipeline._PipelineLease(manual_path)
    assert manual_lease.acquire()
    identity = manual_path.stat()
    try:
        result = github_market_snapshot.run_cloud_first(
            tmp_path, date.fromisoformat(TARGET),
            user_data_dir=destination, status_file=status_file,
            lease_path=manual_path, lease_token=(os.getpid(), identity.st_dev, identity.st_ino),
            environment={"QTRADE_DATA_GITHUB_REPO": "owner/private-data", "QTRADE_DATA_GITHUB_TOKEN": "test-token"},
            commit_fn=lambda pipeline: adopted.append(pipeline) or True,
        )
    finally:
        manual_lease.release()
    assert result == 0
    assert len(adopted) == 1
    assert adopted[0].manifest["target_date"] == TARGET
    status = json.loads(status_file.read_text(encoding="utf-8"))
    assert status["state"] == "success"
    assert status["cloud_progress"]["phase"] == "ready"
    assert status["freshness"]["factors"]["valid_count"] == len(SYMBOLS)
    assert all(status["freshness"][key]["verified"] for key in ("portal", "factors", "decision", "sync"))


def test_private_release_does_not_bypass_busy_pipeline_lease(tmp_path: Path, monkeypatch) -> None:
    status_file = tmp_path / "state" / "daily_update_1830.status.json"
    pipeline_lease = snapshot_pipeline._PipelineLease(status_file.with_name("daily_update_1830.lock"))
    assert pipeline_lease.acquire()
    monkeypatch.setattr(github_market_snapshot, "download_latest_bundle", lambda *_: pytest.fail("download ran"))
    monkeypatch.setattr(snapshot_pipeline, "run_snapshot_pipeline", lambda *_args, **_kwargs: pytest.fail("local pipeline ran"))
    try:
        result = github_market_snapshot.run_cloud_first(
            tmp_path, date.fromisoformat(TARGET), user_data_dir=tmp_path / "data", status_file=status_file,
            environment={"QTRADE_DATA_GITHUB_REPO": "owner/private-data", "QTRADE_DATA_GITHUB_TOKEN": "test-token"},
        )
    finally:
        pipeline_lease.release()
    assert result == 1


@pytest.mark.parametrize("rejected_hook", ["prepare_fn", "activate_fn", "commit_fn"])
def test_market_bundle_rolls_back_pointer_when_service_rejects_it(tmp_path: Path, rejected_hook: str) -> None:
    user_data, state, portal = _fixture(tmp_path / "source")
    snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    bundle = tmp_path / "market.zip"
    github_market_snapshot.export_bundle(user_data, bundle)
    destination = tmp_path / "destination" / "user-data"
    with pytest.raises(github_market_snapshot.MarketSnapshotError, match="bundle_(preflight|activation)_failed"):
        github_market_snapshot.import_bundle(destination, bundle, **{rejected_hook: lambda _pipeline: False})
    assert snapshot_pipeline.read_current_pipeline(destination / "state", user_data_dir=destination) is None


def test_pipeline_publish_is_generation_bound_and_idempotent(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)
    factors = _factors()
    decisions = snapshot_pipeline.build_decision_records(factors, target_date=TARGET)
    assert [item["action"] for item in decisions["records"]] == ["buy", "buy", "hold", "sell", "sell"]
    first = snapshot_pipeline.publish_pipeline(
        portal, factors, decisions, state_dir=state, user_data_dir=user_data,
    )
    pointer = json.loads((state / "snapshot_pipeline" / "current.json").read_text(encoding="utf-8"))
    second = snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data)
    assert second is not None
    assert first.manifest["generation"] == second.manifest["generation"]
    assert pointer["portal_generation"] == portal.manifest["generation"]
    assert second.manifest["candidate"] == 2


@pytest.mark.parametrize("field", ["manifest_sha256", "target_date", "candidate"])
def test_pipeline_pointer_tampering_fails_closed(tmp_path: Path, field: str) -> None:
    user_data, state, portal = _fixture(tmp_path)
    pipeline = snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    path = state / "snapshot_pipeline" / "current.json"
    pointer = json.loads(path.read_text(encoding="utf-8"))
    pointer[field] = "0" * 64 if field == "manifest_sha256" else "2026-08-27" if field == "target_date" else 999
    path.write_text(json.dumps(pointer), encoding="utf-8")
    assert snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data) is None
    assert pipeline.portal.database.exists()


def test_pipeline_reader_rejects_unknown_residue_and_keeps_old_pointer(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)
    decisions = snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET)
    snapshot_pipeline.publish_pipeline(portal, _factors(), decisions, state_dir=state, user_data_dir=user_data)
    root = state / "snapshot_pipeline"
    (root / "unexpected.tmp").write_text("reject", encoding="utf-8")
    assert snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data) is None
    assert (root / "current.json").exists()


def test_decision_builder_is_advisory_only_and_deterministic() -> None:
    result = snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET)
    assert result["candidate"] == 2
    assert all(set(item) == {"symbol", "action", "score", "reason", "as_of"} for item in result["records"])
    assert not any(key in json.dumps(result) for key in ("qty", "order", "position", "account"))


def test_default_factor_builder_fails_closed_without_history(tmp_path: Path) -> None:
    _, _, portal = _fixture(tmp_path, legacy=True)
    with pytest.raises(snapshot_pipeline.SnapshotPipelineError, match="portal_schema_unsupported"):
        snapshot_pipeline.build_factor_records(portal)


def test_full_pipeline_rejects_legacy_v1_portal_generation(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path, legacy=True)
    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {"state": "success", "published_generation": portal.manifest["generation"]}

    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        plan_builder=_fixture_plan_builder,
        worker_factory=FakeWorker,
    )

    assert result == 1
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "failure"
    assert status["reason"] == "portal_schema_unsupported"


def test_manifest_artifact_path_must_bind_to_generation(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)
    snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    current = snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data)
    assert current is not None
    manifest_path = state / "snapshot_pipeline" / "generations" / current.manifest["generation"] / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["factors_path"] = "generations/other/factors.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    assert snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data) is None


def test_full_runner_orders_portal_factors_decision_sync_without_external_pipeline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_data, state, portal = _fixture(tmp_path)
    _ACTIVATE_EVENTS.clear()
    events: list[str] = []
    worker_status_snapshots: list[dict[str, object]] = []

    class FakeWorker:
        def __init__(self, **kwargs):
            events.append("portal")
            self.status_callback = kwargs["status_callback"]

        def run(self, plan, **kwargs):
            self.status_callback({
                "state": "running", "total": 10, "completed": 3,
                "failed": 0, "excluded": 0, "heartbeat_at": "2026-08-28T18:30:02",
            })
            worker_status_snapshots.append(json.loads(status_path.read_text(encoding="utf-8")))
            return {
                "state": "success",
                "published_generation": portal.manifest["generation"],
                "published_content_sha256": portal.manifest["content_sha256"],
            }

    status_path = state / "daily_update_1830.status.json"
    monkeypatch.setattr(snapshot_pipeline, "PortalRefreshWorker", FakeWorker)
    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=status_path,
        plan_builder=_fixture_plan_builder,
        commit_fn=_accept_activation,
    )
    assert result == 0
    assert events == ["portal"]
    assert worker_status_snapshots[0]["state"] == "running"
    assert worker_status_snapshots[0]["stock_progress"] == {
        "completed": 3, "total": 10, "failed": 0, "pending": 7,
    }
    assert _ACTIVATE_EVENTS == ["activate"]
    status = json.loads(status_path.read_text(encoding="utf-8"))
    assert status["state"] == "success"
    assert status["outputs"] == {"portal": True, "factors": True, "decision": True, "sync": True}
    current = snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data)
    assert current is not None
    assert current.manifest["target_date"] == TARGET
    assert all(set(item["values"]) == set(snapshot_pipeline.FACTOR_KEYS) for item in current.factors["records"])
    assert all(item["as_of"] == TARGET for item in current.factors["records"])
    assert all(item["action"] in {"buy", "sell", "hold"} for item in current.decision["records"])


def test_full_runner_uses_published_universe_and_reports_exclusions(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)

    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {
                "state": "success",
                "completed": len(SYMBOLS),
                "excluded": 1,
                "excluded_by_reason": {"target_date_missing": 1},
                "published_generation": portal.manifest["generation"],
                "published_content_sha256": portal.manifest["content_sha256"],
                "published_universe_token": portal.manifest["universe_token"],
            }

    status_path = state / "daily_update_1830.status.json"
    assert snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external", TARGET, user_data_dir=user_data, state_dir=state,
        status_file=status_path, plan_builder=_fixture_exclusion_plan_builder, worker_factory=FakeWorker,
        commit_fn=_accept_activation,
    ) == 0
    status = json.loads(status_path.read_text(encoding="utf-8"))
    assert status["state"] == "success"
    assert status["data_quality"]["excluded"] == 3
    assert status["data_quality"]["risk_warning"] == 2
    assert status["data_quality"]["target_date_missing"] == 1


def test_pipeline_activation_failure_restores_pointer_and_reader_state(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)
    _ACTIVATE_EVENTS.clear()

    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {"state": "success", "published_generation": portal.manifest["generation"]}

    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        plan_builder=_fixture_plan_builder,
        worker_factory=FakeWorker,
        commit_fn=_reject_activation,
    )
    assert result == 1
    assert _ACTIVATE_EVENTS == ["activate", "restore"]
    assert snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data) is None
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "failure"
    assert status["reason"] == "reload_failed"


def test_pipeline_requires_explicit_user_data_root(tmp_path: Path) -> None:
    with pytest.raises(snapshot_pipeline.SnapshotPipelineError, match="user_data_unavailable"):
        snapshot_pipeline.pipeline_paths(tmp_path / "state", user_data_dir=None)


def test_pipeline_owned_factor_boundary_times_out_without_child_residue(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)
    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {"state": "success", "published_generation": portal.manifest["generation"]}

    started = time.monotonic()
    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        deadline_seconds=0.25,
        plan_builder=_fixture_plan_builder,
        worker_factory=FakeWorker,
        factor_builder=_blocking_factor_records,
    )
    assert result == 1
    assert time.monotonic() - started < 5
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "timed_out"
    assert status["reason"] == "job_timeout"
    assert not multiprocessing.active_children()


@pytest.mark.parametrize("phase", ["plan", "plan_inputs", "prepare", "activate"])
def test_pipeline_plan_and_hooks_have_owned_deadlines(tmp_path: Path, phase: str) -> None:
    user_data, state, portal = _fixture(tmp_path)

    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {
                "state": "success",
                "published_generation": portal.manifest["generation"],
                "published_content_sha256": portal.manifest["content_sha256"],
            }

    options = {
        "plan_builder": _blocking_plan if phase == "plan" else _fixture_plan_builder,
        "worker_factory": FakeWorker,
    }
    if phase == "plan_inputs":
        options["plan_inputs_builder"] = _blocking_plan
        options["calendar_dates"] = [TARGET]
    elif phase == "prepare":
        options["prepare_fn"] = _blocking_callback
    elif phase == "activate":
        options["activate_fn"] = _blocking_callback
    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        deadline_seconds=0.25,
        **options,
    )
    assert result == 1
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "timed_out"
    assert status["reason"] == "job_timeout"
    assert status["finished_at"]
    if phase == "activate":
        assert not (state / "snapshot_pipeline" / "current.json").exists()
    assert not multiprocessing.active_children()


@pytest.mark.parametrize("current_state", ["missing", "invalid"])
def test_bound_plan_inputs_fail_closed_without_current_overlay(
    tmp_path: Path,
    current_state: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_data = tmp_path / "user-data"
    state = user_data / "state"
    state.mkdir(parents=True)
    if current_state == "invalid":
        root = state / "portal_refresh"
        root.mkdir(parents=True)
        (root / "current.json").write_text("{}", encoding="utf-8")
    external_calls: list[str] = []

    def forbidden_external_adapter(*_args, **_kwargs):
        external_calls.append("adapter")
        raise AssertionError("bound plan input must not use external adapter")

    monkeypatch.setattr(snapshot_pipeline, "MainboardMarketDataAdapter", forbidden_external_adapter)
    with pytest.raises(PortalPlanError, match="universe_unavailable"):
        snapshot_pipeline.load_current_bound_plan_inputs(
            base_dir=tmp_path / "external",
            state_dir=state,
            user_data_dir=user_data,
            target_date=TARGET,
            calendar_dates=[TARGET],
        )
    assert external_calls == []


def test_bound_plan_inputs_use_only_verified_current_overlay(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_data, state, _portal = _fixture(tmp_path)
    external_calls: list[str] = []

    def forbidden_external_adapter(*_args, **_kwargs):
        external_calls.append("adapter")
        raise AssertionError("bound plan input must not use external adapter")

    monkeypatch.setattr(snapshot_pipeline, "MainboardMarketDataAdapter", forbidden_external_adapter)
    result = snapshot_pipeline.load_current_bound_plan_inputs(
        base_dir=tmp_path / "external",
        state_dir=state,
        user_data_dir=user_data,
        target_date=TARGET,
        calendar_dates=[TARGET],
    )
    assert tuple(result["symbols"]) == tuple(SYMBOLS)
    assert set(result["metadata"]) == set(SYMBOLS)
    assert all(item["latest_trade_date"] == TARGET for item in result["metadata"].values())
    assert external_calls == []


def test_next_day_plan_reuses_verified_portal_history(tmp_path: Path) -> None:
    user_data, state, _portal = _fixture(tmp_path)
    next_day = "2026-08-31"
    inputs = snapshot_pipeline.load_current_bound_plan_inputs(
        state_dir=state, user_data_dir=user_data, target_date=next_day,
        calendar_dates=[TARGET, next_day],
    )
    assert Path(inputs["history_db"]).is_file()
    plan, provider = snapshot_pipeline._build_bound_plan_from_inputs(
        symbols=inputs["symbols"], metadata=inputs["metadata"],
        calendar_dates=[TARGET, next_day], target_date=next_day,
        history_db=inputs["history_db"],
    )
    assert plan.target_date == next_day
    assert provider.history_db == Path(inputs["history_db"])


def test_missing_pointer_requests_bootstrap_but_corrupt_pointer_fails_closed(
    tmp_path: Path,
) -> None:
    user_data = tmp_path / "user-data"
    state = user_data / "state"
    state.mkdir(parents=True)
    inputs = snapshot_pipeline.load_current_or_bootstrap_bound_plan_inputs(
        base_dir=tmp_path / "trusted-base",
        state_dir=state,
        user_data_dir=user_data,
        target_date=TARGET,
        calendar_dates=[TARGET],
    )
    assert inputs == {"bootstrap_required": True}

    root = state / "portal_refresh"
    root.mkdir(parents=True)
    (root / "current.json").write_text("{}", encoding="utf-8")
    with pytest.raises(PortalPlanError, match="universe_unavailable"):
        snapshot_pipeline.load_current_or_bootstrap_bound_plan_inputs(
            base_dir=tmp_path / "trusted-base",
            state_dir=state,
            user_data_dir=user_data,
            target_date=TARGET,
            calendar_dates=[TARGET],
        )


def test_first_pipeline_bootstraps_only_through_explicit_trusted_builder(tmp_path: Path) -> None:
    user_data = tmp_path / "user-data"
    state = user_data / "state"
    state.mkdir(parents=True)
    class TimedOutWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {"state": "timed_out", "reason": "batch_timeout"}

    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "trusted-base",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        calendar_dates=[TARGET],
        plan_builder=_fixture_plan_builder,
        plan_inputs_builder=snapshot_pipeline.load_current_or_bootstrap_bound_plan_inputs,
        worker_factory=TimedOutWorker,
    )
    assert result == 1
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "timed_out"
    assert status["reason"] == "batch_timeout"


def test_bound_pipeline_without_current_overlay_is_universe_unavailable(tmp_path: Path) -> None:
    user_data = tmp_path / "user-data"
    state = user_data / "state"
    state.mkdir(parents=True)
    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        calendar_dates=[TARGET],
        plan_inputs_builder=snapshot_pipeline.load_current_bound_plan_inputs,
        deadline_seconds=2.0,
    )
    assert result == 1
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "failure"
    assert status["reason"] == "universe_unavailable"


def test_pipeline_preserves_worker_timeout_terminal_reason(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)
    class TimedOutWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {"state": "timed_out", "reason": "batch_timeout"}

    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        plan_builder=_fixture_plan_builder,
        worker_factory=TimedOutWorker,
    )
    assert result == 1
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "timed_out"
    assert status["reason"] == "batch_timeout"


@pytest.mark.parametrize(
    ("calendar_dates", "expected_state", "expected_reason"),
    [
        ([], "failure", "calendar_unavailable"),
        (["2026-08-27"], "skip", "calendar_closed"),
        ([TARGET], "success", "completed"),
    ],
)
def test_bound_plan_calendar_gate_precedes_service_inputs(
    tmp_path: Path,
    calendar_dates: list[str],
    expected_state: str,
    expected_reason: str,
) -> None:
    token = "portal-universe-v1"
    if expected_state == "success":
        token = build_bound_plan(
            symbols=SYMBOLS,
            metadata=_fixture_plan_inputs_builder(target_date=TARGET)["metadata"],
            target_date=TARGET,
            calendar_dates=calendar_dates,
        )[0].universe_token
    user_data, state, portal = _fixture(tmp_path, universe_token=token)

    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {
                "state": "success",
                "published_generation": portal.manifest["generation"],
                "published_content_sha256": portal.manifest["content_sha256"],
            }

    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        calendar_dates=calendar_dates,
        plan_inputs_builder=_fixture_plan_inputs_builder,
        worker_factory=FakeWorker,
        commit_fn=_accept_activation,
    )
    assert (result == 0) is (expected_state in {"skip", "success"})
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == expected_state
    assert status["reason"] == expected_reason


def test_bound_plan_weekend_skips_before_calendar_or_service(tmp_path: Path) -> None:
    user_data, state, _portal = _fixture(tmp_path)
    calls: list[str] = []

    def fail_loader():
        calls.append("calendar")
        raise AssertionError("weekend must not load calendar")

    def fail_inputs(**kwargs):
        calls.append("inputs")
        raise AssertionError("weekend must not read service universe")

    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        "2026-08-29",
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        calendar_loader=fail_loader,
        plan_inputs_builder=fail_inputs,
    )
    assert result == 0
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "skip"
    assert status["reason"] == "weekend"
    assert calls == []


def test_pipeline_owns_shared_lease_and_rejects_competitor(tmp_path: Path) -> None:
    user_data, state, _portal = _fixture(tmp_path)
    lease = snapshot_pipeline._PipelineLease(state / "daily_update_1830.manual.lock")
    assert lease.acquire() is True
    try:
        result = snapshot_pipeline.run_snapshot_pipeline(
            tmp_path / "external",
            TARGET,
            user_data_dir=user_data,
            state_dir=state,
            status_file=state / "daily_update_1830.status.json",
            plan_builder=lambda **kwargs: pytest.fail("lease competitor must not build a plan"),
        )
    finally:
        lease.release()
    assert result == 1
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["state"] == "failure"
    assert status["reason"] == "lease_busy"


def test_pipeline_final_status_failure_restores_pointer_and_lkg(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    user_data, state, portal = _fixture(tmp_path)
    old = snapshot_pipeline.publish_pipeline(
        portal, _factors(), snapshot_pipeline.build_decision_records(_factors(), target_date=TARGET),
        state_dir=state, user_data_dir=user_data,
    )
    pointer_path = state / "snapshot_pipeline" / "current.json"
    old_pointer = pointer_path.read_bytes()
    _ACTIVATE_EVENTS.clear()
    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {"state": "success", "published_generation": portal.manifest["generation"]}

    original_write_status = snapshot_pipeline._write_status

    def fail_final_status(path, payload):
        if payload.get("state") == "success":
            raise OSError("injected final status failure")
        return original_write_status(path, payload)

    monkeypatch.setattr(snapshot_pipeline, "_write_status", fail_final_status)
    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        plan_builder=_fixture_plan_builder,
        worker_factory=FakeWorker,
        commit_fn=_track_activation,
    )
    assert result == 1
    assert pointer_path.read_bytes() == old_pointer
    restored = snapshot_pipeline.read_current_pipeline(state, user_data_dir=user_data)
    assert restored is not None
    assert restored.manifest["generation"] == old.manifest["generation"]
    assert _ACTIVATE_EVENTS == ["activate", "activate"]


def test_pipeline_prepare_failure_does_not_publish_pointer(tmp_path: Path) -> None:
    user_data, state, portal = _fixture(tmp_path)
    class FakeWorker:
        def __init__(self, **kwargs):
            pass

        def run(self, plan, **kwargs):
            return {"state": "success", "published_generation": portal.manifest["generation"]}

    result = snapshot_pipeline.run_snapshot_pipeline(
        tmp_path / "external",
        TARGET,
        user_data_dir=user_data,
        state_dir=state,
        status_file=state / "daily_update_1830.status.json",
        plan_builder=_fixture_plan_builder,
        worker_factory=FakeWorker,
        prepare_fn=_reject_prepare,
    )
    assert result == 1
    assert not (state / "snapshot_pipeline" / "current.json").exists()
    status = json.loads((state / "daily_update_1830.status.json").read_text(encoding="utf-8"))
    assert status["reason"] == "reload_failed"
