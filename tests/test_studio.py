"""Isolated tests for the factor workbench."""
import numpy as np
import pandas as pd
import pytest

from qtrade_factors.studio import Panel, Studio, weights


def sample():
    rng = np.random.default_rng(51)
    days = pd.bdate_range("2024-01-01", periods=94).strftime("%Y-%m-%d")
    data = []
    for j in range(15):
        prices = 10 * np.cumprod(1 + rng.normal(0, .012, len(days)))
        for day, p in zip(days, prices):
            data.append((day, f"{j:06d}", p, p*1.03, p*.96, p*1.01, rng.integers(10, 10000)))
    return pd.DataFrame(data, columns="date code open high low close volume".split())


def test_causal_screen_and_replay():
    data = sample()
    panel = Panel(data, {})
    mix = {"mom20": 2, "volume_ratio": -1}
    cutoff = panel.dates[70]
    before = Panel(data[data.date <= cutoff], {})
    prior = panel.daily(cutoff, mix)
    for key in ["top", "factors", "market"]:
        assert before.daily(None, mix)[key] == prior[key]
    assert len(prior["top"]) == 10
    assert panel.daily(cutoff, mix, "000001")["bars"][-1][0] == cutoff
    start, end = panel.dates[50], cutoff
    report = panel.backtest(start, end, mix)
    assert report == before.backtest(start, end, mix)
    first = panel.backtest(start, panel.dates[52], mix, fee=0)
    assert [row[3] for row in first["trades"][::-1]] == list(panel.daily(start, mix)["top"])
    assert all(row[:3] == panel.dates[50:53] for row in first["trades"])
    assert first["final"] == pytest.approx(100000 + sum(
        (row[7]-row[6])*row[8] for row in first["trades"]), abs=.01)
    assert panel.backtest(start, panel.dates[52], mix)["final"] < first["final"]


def test_direction_missing_and_limits():
    panel = Panel(sample(), {})
    i = 65
    assert panel.daily(panel.dates[2], {"mom20": 1})["eligible"] == 0
    scores = panel.score({"mom20": 1}, i)
    np.testing.assert_allclose(scores + panel.score({"mom20": -1}, i), 100)
    np.testing.assert_array_equal(panel.top(np.ones(12)), np.arange(10))
    j = panel.top(scores)[0]
    panel.gap = panel.gap.copy()
    panel.gap[i+1, j] = .1
    result = panel.backtest(panel.dates[i], panel.dates[i+2], {"mom20": 1})
    assert result["skipped"] == 1 and len(result["trades"]) == 9
    panel.gap[i+1, j] = 0
    panel.gap[i+2, j] = -.1
    result = panel.backtest(panel.dates[i], panel.dates[i+2], {"mom20": 1})
    assert result["open_positions"] == [panel.codes[j]]
    with pytest.raises(ValueError):
        panel.backtest(panel.dates[i], panel.dates[i+1], {"mom20": 1})


@pytest.mark.parametrize("bad", [{}, {"bad": 1}, {"std20": 0}, {"std20": True},
                                 {"std20": float("nan")}, {"std20": -101}])
def test_invalid_mix(bad):
    with pytest.raises(ValueError):
        weights(bad)


def test_saved_portfolios(tmp_path):
    body = dict(action="save", name="低波", mix={"std20": -30})
    assert Studio().run(None, tmp_path, body)["saved"]["低波"] == body["mix"]
    assert Studio().run(None, tmp_path, dict(action="delete", name="低波"))["saved"] == {}



def test_research_separates_proposals_selection_and_holdout():
    bars = sample()
    panel = Panel(bars, {})
    dates = panel.dates
    proposals = [{"mom5": 2, "trend": -3}]
    with pytest.raises(ValueError):
        panel.research(None, [{"mom5": 2, "std20": -3}])  # std20 has no IC yet
    summary = panel.research(None)
    assert summary["asof"] == dates[-61]
    assert set(summary) == {"asof", "stocks", "factors"}
    result = panel.research(None, proposals)
    assert result["split"] == dates[-21]
    assert any(r["name"] == "AI 方案 1" for r in result["results"])
    altered = bars.copy()
    altered.loc[altered.date > dates[-21], ["open", "close", "high", "low"]] *= 1.3
    changed = Panel(altered, {}).research(None, proposals)
    assert result["summary"] == changed["summary"]
    assert result["results"] == changed["results"]
    assert result["validation"] != changed["validation"]
    assert result["results"][0]["excess"] == max(r["excess"] for r in result["results"])
    assert len(panel.research(None, [])["results"]) >= 2
    for bad in [[{"test": 3}], [{"mom5": -1}], proposals * 7, [{"mom5": 2.5, "trend": -1}]]:
        with pytest.raises(ValueError):
            panel.research(None, bad)
    with pytest.raises(ValueError):
        panel.research(dates[25])


def test_studio_checks_on_start_and_again_at_cutoff():
    import datetime as dt
    from qtrade_adapters.deepseek_harness import runtime
    now = dt.datetime(2026, 12, 25, 15, 29)
    starts = []

    class Fake:
        def is_set(self):
            return len(starts) >= 2

        def wait(self, delay):
            nonlocal now
            now += dt.timedelta(seconds=delay)
            return self.is_set()

        def start(self, now):
            starts.append(now)

        def status(self):
            return {"state": "success"}

    controller = Fake()
    thread = runtime.start_studio_sync(controller, controller, clock=lambda: now)
    thread.join(timeout=1)
    assert [t.strftime("%H:%M") for t in starts] == ["15:29", "15:30"]
    assert not thread.is_alive()


def test_desktop_uses_same_resolved_root_for_sync_and_market(tmp_path, monkeypatch):
    import sys
    import server

    # A Windows user-data junction and its resolved state path must agree.
    # A redundant component also exercises resolution on CI without symlink privileges.
    profile = tmp_path / "profile"
    (profile / "alias").mkdir(parents=True)
    supplied = profile / "alias" / ".."
    state = supplied / "state"
    state.mkdir()
    monkeypatch.setattr(sys, "argv", ["server.py", "--state-dir", str(state),
                                     "--user-data-dir", str(supplied), "--data-dir", str(tmp_path)])
    monkeypatch.setattr(sys, "stdout", None)
    monkeypatch.setattr(sys, "stderr", None)
    monkeypatch.delenv("QTRADE_LEGACY_UI", raising=False)
    for key in ("UPDATE_STATUS_PATH", "UPDATE_LOG_PATH", "UPDATE_LOCK_PATH", "USER_DATA_DIR",
                "FACTOR_LIBRARY_FILE"):
        monkeypatch.setattr(server, key, getattr(server, key))
    monkeypatch.setattr(server.NEXT_DAY_RESEARCH_MANAGER, "configure_storage_path", lambda path: None)

    class Checked(Exception):
        pass

    def inspect_service(data_dir, *, live, portal_state_dir, portal_user_data_dir):
        assert portal_user_data_dir == server.USER_DATA_DIR == profile.resolve()
        assert portal_state_dir == portal_user_data_dir / "state"
        raise Checked

    monkeypatch.setattr(server, "DataService", inspect_service)
    with pytest.raises(Checked):
        server.main()
