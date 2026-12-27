"""Point-in-time research and persistence tests on generated quotes."""

import json
import sqlite3
from contextlib import closing
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

from qtrade_factors import review as rv
from qtrade_factors.studio import Panel, DEFAULT, Studio


def history(n=306):
    rng = np.random.default_rng(42)
    days = pd.bdate_range("2023-01-01", periods=n).strftime("%Y-%m-%d")
    prices = 10 * np.exp(rng.normal(0, 0.015, (n, 25)).cumsum(axis=0)).ravel()
    return pd.DataFrame(
        dict(
            date=days.repeat(25),
            code=np.tile([f"{j:06}" for j in range(25)], n),
            open=prices * 0.995,
            high=prices * 1.01,
            low=prices * 0.99,
            close=prices,
            volume=rng.integers(1, 1000, len(prices)),
        )
    )


def test_frozen_lists_and_outcomes(tmp_path):
    bars = history()
    p = Panel(bars, {})
    with closing(sqlite3.connect(tmp_path / "study.db")) as db:
        t = len(p.dates) - 1
        rv.review(p, t, DEFAULT, db, publish=True)
        rv.review(p, t, {"mom5": -1}, db, track=True)
        rv.review(p, t, DEFAULT, db, publish=True)
        journal = rv.review(p, t, DEFAULT, db)
        assert len(journal["records"]) == 1 and len(journal["replay"]) == 20
        saved = journal["records"][0]
        assert saved["mix"] == DEFAULT and "1" not in saved
        extra = []
        for i in range(1, 6):
            tail = bars.tail(25).copy()
            tail.date = (pd.Timestamp(p.dates[-1]) + pd.Timedelta(days=i)).strftime("%Y-%m-%d")
            tail.loc[:, ["open", "close", "low", "high"]] *= 1 + i * 0.01
            extra.append(tail)
        q = Panel(pd.concat([bars, *extra]), {})
        rv.review(q, t + 5, DEFAULT, db, publish=True)
        assert "1" not in rv.review(q, t, DEFAULT, db)["records"][0]
        today, yesterday = rv.review(q, t + 5, DEFAULT, db)["records"]
        assert today["mix"] == {"mom5": -1}
        assert yesterday["codes"] == saved["codes"]
        assert yesterday["1"]["up"] == 10 and yesterday["5"]["gain"] == 0.05
        assert yesterday["3"]["gain"] == 0.03
        q.close = q.close.copy()
        q.close[t + 1, :] *= 0.9
        assert rv.review(q, t + 5, DEFAULT, db)["records"][1]["1"]["up"] == 10
        assert "3" not in rv.review(q, t + 1, DEFAULT, db)["records"][0]


def test_holdout_cannot_change_weights_or_stock_detail():
    bars = history()
    p = Panel(bars, {})
    t = 285
    other = bars.copy()
    other.loc[other.date > p.dates[t], ["open", "high", "low", "close"]] *= 1.5
    q = Panel(other, {})
    assert rv.health(p, t, True) == rv.health(q, t, True)
    assert rv.analyze_stock(p, t, 1) == rv.analyze_stock(q, t, 1)
    folds = list(rv.windows(p, t + 20, [DEFAULT]))
    assert len(folds) == 5 and folds[-1]["mix"] == rv.health(q, t)["mix"]
    assert folds[-1]["train"] == p.dates[t - 120]
    assert folds[-1]["start"] == p.dates[t] and folds[-1]["end"] == p.dates[t + 20]
    assert rv.summarize(folds, ["固定", "动态"])["summary"][0]["count"] == 5
    json.dumps(folds, allow_nan=False)


def test_missing_outcomes_and_insufficient_data():
    p = Panel(history(110), {})
    p.close = p.close.copy()
    p.close[101, 0] = np.nan
    result = rv.settle(p, 100, p.codes[:10], 1)
    assert result["n"] == 9 and "000000" not in result["details"]
    assert rv.health(p, 100)["mix"] == {}
    with pytest.raises(ValueError):
        rv.summarize(list(rv.windows(p, 109, [DEFAULT])), ["默认", "动态"])


def test_restricted_formulas_and_duplicate_screen():
    p = Panel(history(), {})
    for spec in (
        {"op": "eval", "n": 10},
        {"op": "range", "n": True},
        {"op": "flow", "n": 100},
        {"op": "range", "n": 5, "raw": "close"},
    ):
        with pytest.raises(ValueError):
            rv.formula(spec)
    specs = [{"op": "momentum", "n": 20}, {"op": "flow", "n": 12}]
    before = set(p.ranks)
    records = rv.mine(p, len(p.dates) - 1, specs)
    assert not records[0]["passed"] and records[0]["similarity"] > 0.99 and set(p.ranks) == before
    p.include(dict(day=p.dates[-1], spec=specs[1], direction=-1))
    assert len(p.daily(None, {"lab_flow_12": -1})["order"]) == 10
    assert "lab_flow_12" not in p.research(None)["factors"]


def test_studio_integration(tmp_path, monkeypatch):
    bars = history()
    adapter = SimpleNamespace(
        snapshot_token=lambda: "sample",
        overlay_db=True,
        overlay_manifest={"target_date": bars.date.max()},
    )
    service = SimpleNamespace(mainboard_adapter=adapter)
    monkeypatch.setattr("qtrade_factors.studio.load_bars", lambda *_: (bars, {}))
    s = Studio()
    for action in ("review", "health", "rolling"):
        result = s.run(service, tmp_path, dict(action=action))
        json.dumps(result, allow_nan=False)
    assert len(s.run(service, tmp_path, dict(action="review"))["records"]) == 1
    assert s.run(service, tmp_path, dict(action="track", mix={"trend": 2}))["tracked"] == {
        "trend": 2
    }
    with pytest.raises(ValueError):
        s.run(service, tmp_path, dict(action="review", asof="1999-01-01"))
