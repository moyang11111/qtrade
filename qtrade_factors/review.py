"""Research diagnostics and immutable close-to-close reviews. No brokerage access."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import sqlite3

import numpy as np
import pandas as pd


def avg(values):
    clean = [float(v) for v in values if v is not None and np.isfinite(v)]
    return round(sum(clean) / len(clean), 7) if clean else None


def ratio(a, b):
    return round(float(a / b - 1), 7) if np.isfinite(a) and np.isfinite(b) and b > 0 else None


def regimes(change, volume):
    market = pd.DataFrame(change).mean(axis=1)
    trend = (1 + market).rolling(20).apply(np.prod, raw=True) - 1
    volatility = market.rolling(20).std()
    activity = volume.median(axis=1)
    return np.select(
        [
            trend.isna(),
            volatility >= 0.018,
            trend >= 0.04,
            trend <= -0.04,
            activity.rolling(5).mean() < 0.75 * activity.rolling(20).mean(),
        ],
        ["样本不足", "高波动", "趋势上涨", "趋势下跌", "缩量"],
        "震荡",
    )


def corr(a, b):
    valid = np.isfinite(a) & np.isfinite(b)
    if valid.sum() < 10:
        return 0.0
    x, y = a[valid], b[valid]
    if not x.std() or not y.std():
        return 0.0
    return float(np.corrcoef(x, y)[0, 1])


def health(panel, i, detailed=False):
    """IC series indexed by settlement date. Regime belongs to the earlier signal."""
    rows = {}
    for k, series in panel.ics.items():
        hist = series[max(0, i - 119) : i + 1]

        def mean(n):
            return avg(hist[-n:]) if np.isfinite(hist[-n:]).sum() == n else None

        short, medium, long = map(mean, (20, 60, 120))
        coverage = np.isfinite(panel.ranks[k][i]).sum() / max(1, np.isfinite(panel.close[i]).sum())
        status = "样本不足"
        weight = 0
        if long is not None:
            status = "暂停"
            if coverage >= 0.8 and abs(long) >= 0.01 and medium * long > 0:
                if short * long <= 0 or abs(short) < 0.015:
                    status = "衰减"
                else:
                    status = "稳定" if abs(short) >= 0.03 else "观察"
                    # The most recent settled signal is i - 2.
                    same = hist[panel.regime[i - 121 : i - 1] == panel.regime[i]]
                    local = avg(same) if len(same) >= 15 else long
                    blend = 0.4 * long + 0.3 * medium + 0.2 * short + 0.1 * local
                    if blend * long > 0:
                        weight = int(np.sign(long)) * max(1, min(100, round(abs(blend) * 1000)))
                        if status == "观察":
                            weight = int(np.sign(long)) * max(1, abs(weight) // 2)
        rows[k] = dict(
            short=short,
            medium=medium,
            long=long,
            status=status,
            weight=weight,
            icir=round(long / float(hist.std()), 3) if long is not None and hist.std() else None,
        )
        if detailed:
            spread = panel.spreads[k][max(0, i - 119) : i + 1]
            rows[k]["spread"] = avg(spread)
            rows[k]["stability"] = avg(hist * long > 0) if long is not None else None
            others = [
                (abs(corr(panel.ranks[k][i], r[i])), key)
                for key, r in panel.ranks.items()
                if k != key
            ]
            rows[k]["similarity"], rows[k]["peer"] = max(others, default=(0.0, None))
            rows[k]["net"] = None
            if long is not None:
                try:
                    rows[k]["net"] = panel.backtest(
                        panel.dates[i - 120], panel.dates[i], {k: 1 if long > 0 else -1}
                    )["curve"][-1][1]
                except ValueError:
                    pass
    mix = {}
    for k in sorted(rows, key=lambda key: -abs(rows[key]["weight"])):
        if not rows[k]["weight"] or i < panel.available.get(k, 0):
            continue
        if any(abs(corr(panel.ranks[k][i], panel.ranks[key][i])) >= 0.85 for key in mix):
            continue
        mix[k] = rows[k]["weight"]
        if len(mix) == 5:
            break
    return dict(rows=rows, mix=mix if len(mix) >= 2 else {}, regime=str(panel.regime[i]))


def measure(panel, a, b, mix):
    try:
        result = panel.backtest(panel.dates[a], panel.dates[b], mix)
    except ValueError:
        return None
    _, gain, bench = result["curve"][-1]
    return dict(
        gain=gain,
        benchmark=bench,
        excess=round(gain - bench, 7),
        drawdown=result["drawdown"],
        trades=len(result["trades"]),
        open=len(result["open_positions"]),
    )


def windows(panel, end, mixes, count=None):
    """Disjoint 20-session evaluations, each initialized with the same capital."""
    periods = min((end - 201) // 20, count or 1000)
    for a in range(end - 20 * periods, end, 20):
        info = health(panel, a)
        candidates = [*mixes, info["mix"]]
        stats = [measure(panel, a, a + 20, mix) if mix else None for mix in candidates]
        yield dict(
            train=panel.dates[a - 120],
            start=panel.dates[a],
            end=panel.dates[a + 20],
            regime=info["regime"],
            mix=info["mix"],
            stats=stats,
        )


def summarize(periods, names):
    if not periods:
        raise ValueError("可用历史不足，需要至少 222 个交易日（含指标预热）")
    summary = []
    for j, name in enumerate(names):
        valid = [p["stats"][j] for p in periods if p["stats"][j] and p["stats"][j]["trades"]]
        summary.append(
            dict(
                name=name,
                count=len(valid),
                wins=sum(x["excess"] > 0 for x in valid),
                excess=avg(x["excess"] for x in valid),
                gain=avg(x["gain"] for x in valid),
                worst=min((x["drawdown"] for x in valid), default=None),
            )
        )
    return dict(summary=summary, periods=periods)


def long_windows(path, cutoff, mixes, keys):
    """Separate read-only archive. Bounded blocks retain 201 sessions of warmup."""
    from .studio import Panel, FACTORS

    if not path.is_file() or any(not set(mix) <= FACTORS.keys() for mix in mixes):
        raise ValueError("长周期需本机历史库且仅支持内置因子")
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA temp_store=MEMORY")
        where = (
            "adjust='qfq' AND (code GLOB '00[0-9][0-9][0-9][0-9].SZ' OR "
            "code GLOB '60[0-9][0-9][0-9][0-9].SH') AND volume>0 AND low>0 "
            "AND high>=max(open,close) AND low<=min(open,close)"
        )
        dates = [
            r[0]
            for r in db.execute(
                f"SELECT date FROM daily_bar WHERE {where} AND date<=? GROUP BY date "
                "HAVING count(*)>=100 ORDER BY date DESC LIMIT 1422",
                (cutoff,),
            )
        ][::-1]
        n = min(60, (len(dates) - 202) // 20)
        periods = []
        for offset in range(0, n, 10):
            count = min(10, n - offset)
            stop = len(dates) - 1 - 20 * (n - offset - count)
            days = dates[stop - 20 * count - 201 : stop + 1]
            chunks = pd.read_sql_query(
                f"SELECT date,substr(code,1,6) code,open,high,low,close,volume FROM daily_bar WHERE {where} "
                "AND date BETWEEN ? AND ?",
                db,
                params=(days[0], days[-1]),
                chunksize=40000,
            )
            bars = pd.concat(
                [
                    chunk[chunk.date.isin(days)].astype({"code": "category", "date": "category"})
                    for chunk in chunks
                ],
                ignore_index=True,
            )
            panel = Panel(bars, {})
            periods.extend(windows(panel, len(panel.dates) - 1, mixes, count))
            del panel, bars
        return summarize(periods, keys)


def analyze_stock(panel, i, j):
    bars = panel.bars[: i + 1, j]
    recent = bars[np.isfinite(bars[:, 3])][-20:]
    if not len(recent):
        return {}
    close = recent[-1, 3]
    gap = panel.gap[1 : i + 1, j]
    intraday = bars[1:, 3] / bars[1:, 0] - 1
    bins = []
    for label, mask in (
        ("平开或低开", gap <= 0),
        ("高开 0–2%", (gap > 0) & (gap <= 0.02)),
        ("高开 2–5%", (gap > 0.02) & (gap <= 0.05)),
        ("高开超 5%", gap > 0.05),
    ):
        values = intraday[mask & np.isfinite(intraday)]
        bins.append(dict(name=label, count=len(values), win=avg(values > 0), gain=avg(values)))
    shape = np.stack(
        [panel.ranks[k][: i + 1, j] for k in ("mom5", "volume_ratio", "std20")], axis=1
    )
    distance = np.abs(shape[:-1] - shape[-1]).mean(axis=1)
    similar = panel.change[1 : i + 1, j][distance <= 10]
    similar = similar[np.isfinite(similar)]
    return dict(
        support=float(recent[:, 2].min()),
        pressure=float(recent[:, 1].max()),
        retreat=ratio(close, recent[:, 1].max()),
        bins=bins,
        similar=len(similar),
        win=avg(similar > 0),
        gain=avg(similar),
    )


def settle(panel, i, codes, horizon):
    pos = {c: j for j, c in enumerate(panel.codes)}
    js = [pos[c] for c in codes if c in pos]
    start, end = panel.close[i], panel.close[i + horizon]
    change = end / start - 1
    valid = np.isfinite(change)
    js = [j for j in js if valid[j]]
    result = dict(n=len(js), gain=avg(change[js]), benchmark=avg(change[valid]))
    if horizon == 1:
        opens = panel.opens[i + 1]
        result.update(
            up=int((change[js] > 0).sum()),
            gap=avg(opens[js] > start[js]),
            intraday=avg(end[js] / opens[js] - 1),
            details={panel.codes[j]: float(change[j]) for j in js},
        )
    return result


def review(panel, i, mix, db, track=False, publish=False):
    """Lock a single tracked list per session and persist outcomes only when due."""
    db.executescript("""
        CREATE TABLE IF NOT EXISTS daily(day TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS outcomes(day TEXT, horizon INTEGER, payload TEXT NOT NULL,
                                            PRIMARY KEY(day,horizon));
        CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, mix TEXT NOT NULL);
    """)
    if track:
        db.execute("INSERT OR REPLACE INTO settings VALUES(1,?)", (json.dumps(mix),))
    row = db.execute("SELECT mix FROM settings WHERE id=1").fetchone()
    from .studio import DEFAULT, weights

    tracked = weights(json.loads(row[0]), panel.factors) if row else DEFAULT
    last = len(panel.dates) - 1
    day = panel.dates[last]

    def capture(t, config):
        scores = panel.score(config, t)
        picks = panel.top(scores)
        return dict(
            day=panel.dates[t],
            mix=config,
            codes=[panel.codes[j] for j in picks],
            scores=[round(float(scores[j]), 2) for j in picks],
            size=int(np.isfinite(scores).sum()),
        )

    if publish and not db.execute("SELECT 1 FROM daily WHERE day=?", (day,)).fetchone():
        entry = capture(last, tracked)
        entry["saved"] = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")
        if len(entry["codes"]) == 10:
            db.execute("INSERT OR IGNORE INTO daily VALUES(?,?)", (day, json.dumps(entry)))
    records = []
    for key, value in db.execute(
        "SELECT day,payload FROM daily WHERE day<=? ORDER BY day DESC", (panel.dates[i],)
    ):
        item = json.loads(value)
        t = panel.index(key) if key in panel.dates else None
        for h in (1, 3, 5):
            if t is not None and t + h > i:
                continue
            existing = db.execute(
                "SELECT payload FROM outcomes WHERE day=? AND horizon=?", (key, h)
            ).fetchone()
            if existing:
                result = json.loads(existing[0])
            elif t is not None:
                result = settle(panel, t, item["codes"], h)
                result["end"] = panel.dates[t + h]
                db.execute(
                    "INSERT OR IGNORE INTO outcomes VALUES(?,?,?)", (key, h, json.dumps(result))
                )
            else:
                continue
            if result["end"] <= panel.dates[i]:
                item[str(h)] = result
        records.append(item)
    db.commit()
    if publish:
        return
    replay = []
    for t in range(i - 1, max(-1, i - 21), -1):
        item = capture(t, mix)
        if len(item["codes"]) < 10:
            continue
        for h in (1, 3, 5):
            if t + h <= i:
                item[str(h)] = settle(panel, t, item["codes"], h)
        replay.append(item)
    return dict(records=records, replay=replay, tracked=tracked)


# A deliberately small expression language. No user-supplied executable code.
OPS = {
    "momentum": "动量",
    "volume": "相对量",
    "breakout": "突破",
    "range": "振幅",
    "volatility": "波动率",
    "flow": "量价协同",
}


def formula(spec):
    if not isinstance(spec, dict) or set(spec) != {"op", "n"}:
        raise ValueError("公式只允许指标名和窗口")
    op, n = spec["op"], spec["n"]
    if not isinstance(op, str) or op not in OPS or type(n) is not int or not 3 <= n <= 60:
        raise ValueError("仅支持限定算子及 3 至 60 日窗口")
    return f"lab_{op}_{n}", (f"{n}日{OPS[op]}", f"候选公式 · {op}({n})", 1)


def calculate(frame, spec):
    formula(spec)
    n, op = spec["n"], spec["op"]
    c, v = frame["close"], frame["volume"]
    ret = c.pct_change(fill_method=None)
    return {
        "momentum": lambda: c / c.shift(n) - 1,
        "volume": lambda: v / v.rolling(n).mean(),
        "breakout": lambda: c / frame["high"].shift().rolling(n).max() - 1,
        "range": lambda: ((frame["high"] - frame["low"]) / frame["open"]).rolling(n).mean(),
        "volatility": lambda: ret.rolling(n).std(),
        "flow": lambda: (np.sign(ret) * v).rolling(n).sum() / v.rolling(n).sum(),
    }[op]()


def mine(panel, i, specs):
    if i < 241 or not isinstance(specs, list) or not 1 <= len(specs) <= 3:
        raise ValueError("挖掘需要至少 242 日行情，每次 1 至 3 个公式")
    for spec in specs:
        formula(spec)
    results = []
    for spec in specs:
        key, meta = formula(spec)
        result = dict(name=meta[0], key=key, reason="已有相同公式", passed=False)
        results.append(result)
        if key in panel.ranks or any(old["key"] == key for old in results[:-1]):
            continue
        panel.add(key, calculate(panel.frame, spec))
        try:
            split = i - 60
            history = panel.ics[key][split - 119 : split + 1]
            ic = avg(history)
            similarity = max(
                abs(corr(panel.ranks[key][split], values[split]))
                for k, values in panel.ranks.items()
                if k != key
            )
            result.update(ic=ic, similarity=similarity)
            if similarity >= 0.9:
                result["reason"] = "与现有因子高度相关"
                continue
            if not np.isfinite(history).all() or abs(ic) < 0.02:
                result["reason"] = "样本不足或 120 日 IC 偏弱"
                continue
            scores = []
            for a in range(split, i, 20):
                recent = avg(panel.ics[key][a - 119 : a + 1])
                coverage = np.isfinite(panel.ranks[key][a]).sum() / max(
                    1, np.isfinite(panel.close[a]).sum()
                )
                if recent is None or recent * ic <= 0 or coverage < 0.8:
                    break
                stats = measure(panel, a, a + 20, {key: 1 if ic > 0 else -1})
                if not stats or stats["trades"] < 10:
                    break
                scores.append(stats["excess"])
            result.update(excess=avg(scores), wins=sum(x > 0 for x in scores), count=len(scores))
            if len(scores) != 3 or result["wins"] < 2 or result["excess"] <= 0:
                result["reason"] = "三段验证未通过"
                continue
            result.update(passed=True, reason="已加入候选库", direction=1 if ic > 0 else -1)
        finally:
            for obj in (panel.ranks, panel.ics, panel.quality, panel.spreads):
                obj.pop(key)
    return results
