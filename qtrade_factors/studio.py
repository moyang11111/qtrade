"""Daily factor research on a single QTrade publication, with no account access."""
from __future__ import annotations

import json
import re
import sqlite3
import threading
from contextlib import closing

import numpy as np
import pandas as pd

from . import price_volume as pv, review as rv

# The original factor functions also work on wide date x symbol DataFrames.
FACTORS = {
    "mom20": ("20 日动量", "20 日收盘涨幅", 1),
    "volume_ratio": ("量比", "成交量 ÷ 20 日均量", 1),
    "std20": ("20 日波动率", "日收益率的 20 日标准差", -1),
    "o2c": ("日内强度", "近 10 日开盘到收盘的平均涨幅", 1),
    "amp20": ("平均振幅", "近 20 日高低价差与开盘价之比的均值", -1),
    "pullback": ("高点回撤", "收盘价相对 60 日最高价的涨跌幅", 1),
    "max_ret20": ("单日冲高", "近 20 日最大单日涨幅", -1),
    "skew20": ("收益偏度", "近 20 日收益率的偏度", 1),
    "amihud": ("非流动性", "近 20 日绝对收益与成交量之比的均值", -1),
    "mom5": ("5 日动量", "5 日收盘涨幅", 1),
    "trend": ("均线偏离", "收盘价相对 10 日均价的偏离", 1),
    "close_pos": ("收盘位置", "收盘价在当日高低价区间中的位置", 1),
}
DEFAULT = {"mom20": 40, "volume_ratio": 30, "std20": -30}
COLUMNS = ["open", "high", "low", "close", "volume"]


def weights(value, allowed=FACTORS):
    if not isinstance(value, dict) or not value or any(
        k not in allowed or type(v) not in (int, float) or not 0 < abs(v) <= 100
        for k, v in value.items()
    ):
        raise ValueError("请选择因子并设置 0 到 100 之间的非零权重")
    return value


def load_bars(service, adapter):
    names = {}
    basic = adapter.cache_dir / "stock_basic.db"
    if basic.is_file():
        try:
            with closing(sqlite3.connect(basic.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                names = {code[:6]: name for code, name in db.execute(
                    "SELECT code, name FROM stock_basic WHERE name IS NOT NULL")}
        except sqlite3.Error:
            pass  # Names are display labels only.
    if adapter.overlay_db:
        with closing(sqlite3.connect(adapter.overlay_db.resolve().as_uri() + "?mode=ro", uri=True)) as db:
            bars = pd.read_sql_query(
                "SELECT date, substr(code,1,6) AS code, open, high, low, close, volume "
                "FROM daily_bar WHERE adjust='qfq'", db)
        for row in adapter.overlay_metadata:
            if row.get("name") and row["name"] != row["code"]:
                names[row["code"]] = row["name"]
        return bars, names
    frames = []
    for code in service.scan():
        if not re.fullmatch(r"\d{6}", code):
            continue
        history = service.load_history(code)
        if history is not None and not history.empty:
            frames.append(history[COLUMNS].tail(320).assign(
                date=history.index[-320:].strftime("%Y-%m-%d"), code=code))
    if not frames:
        raise ValueError("暂无可用日线，请先更新行情")
    return pd.concat(frames, ignore_index=True), names


def number(x, digits=4):
    return round(float(x), digits) if np.isfinite(x) else None


class Panel:
    def __init__(self, bars, names):
        if bars.empty:
            raise ValueError("暂无有效行情，请先更新数据")
        data = bars.pivot(index="date", columns="code", values=COLUMNS).sort_index()
        self.dates = list(data.index)
        self.codes = list(data["close"].columns)
        self.names = [names.get(code) or code for code in self.codes]
        frame = {k: data[k].astype(float) for k in COLUMNS}
        op, hi, lo, close, vol = frame.values()
        valid = (op > 0) & (close > 0) & (lo > 0) & (hi >= lo) & (vol > 0)
        for values in frame.values():
            valid &= np.isfinite(values)
        frame = {k: v.where(valid) for k, v in frame.items()}
        op, hi, lo, close, vol = frame.values()
        self.bars = np.stack([v.to_numpy() for v in frame.values()], axis=2)
        self.close = close.to_numpy()
        self.change = (close / close.ffill().shift() - 1).to_numpy()
        self.ranks, self.quality = {}, {}
        # Outcomes are known only two opens after the signal. Never use a partial horizon.
        future = op.shift(-2) / op.shift(-1) - 1
        ret = close.pct_change(fill_method=None)
        extra = {
            "mom5": close / close.shift(5) - 1,
            "trend": close / close.rolling(10).mean() - 1,
            "close_pos": (close - lo) / (hi - lo).replace(0, np.nan),
            "amihud": (ret.abs() / vol).rolling(20).mean(),
            "skew20": ret.rolling(20).skew(),
            "max_ret20": ret.rolling(20).max(),
            "std20": ret.rolling(20).std(),
        }
        self.frame = frame
        self.valid = valid
        self.future = future
        self.ics, self.spreads = {}, {}
        self.factors = dict(FACTORS)
        self.available = {}
        self.regime = rv.regimes(self.change, vol)
        for key in FACTORS:
            raw = extra[key] if key in extra else getattr(pv, key)(frame)
            self.add(key, raw)
        self.opens = op.to_numpy()
        self.gap = (op / close.ffill().shift() - 1).to_numpy()

    def include(self, record):
        spec = record["spec"]
        key, meta = rv.formula(spec)
        self.add(key, rv.calculate(self.frame, spec))
        self.factors[key] = (*meta[:2], record["direction"])
        self.available[key] = int(np.searchsorted(self.dates, record["day"]))

    def add(self, key, raw):
        raw = raw.where(self.valid & np.isfinite(raw))
        if key == "volume_ratio":
            self.ratio = raw.to_numpy()
        ranks = raw.rank(axis=1)
        n = ranks.count(axis=1)
        scores = (ranks - .5).div(n, axis=0) * 100
        self.ranks[key] = scores.to_numpy(dtype="float32")
        spread = self.future.where(scores >= 80).mean(axis=1) - self.future.where(scores < 20).mean(axis=1)
        self.spreads[key] = spread.shift(2).to_numpy()
        mask = ranks.notna() & self.future.notna()
        x, y = raw.where(mask).rank(axis=1), self.future.where(mask).rank(axis=1)
        x = x.sub(x.mean(axis=1), axis=0)
        y = y.sub(y.mean(axis=1), axis=0)
        ic = (x * y).sum(axis=1) / np.sqrt((x*x).sum(axis=1) * (y*y).sum(axis=1))
        settled = ic.where(mask.sum(axis=1) >= 10).shift(2)
        self.ics[key] = settled.to_numpy()
        self.quality[key] = settled.rolling(20, min_periods=20).mean()

    def index(self, date):
        if date not in self.dates:
            raise ValueError("所选日期没有交易数据")
        return self.dates.index(date)

    def score(self, mix, rows):
        mix = weights(mix, self.factors)
        total = sum(map(abs, mix.values()))
        return sum((self.ranks[k][rows] if w > 0 else 100 - self.ranks[k][rows])
                   * (abs(w) / total) for k, w in sorted(mix.items()))

    @staticmethod
    def top(scores):
        order = np.argsort(-scores, kind="stable")
        return order[np.isfinite(scores[order])][:10]

    def daily(self, date, mix, symbol=None):
        i = self.index(date or self.dates[-1])
        scores = self.score(mix, i)
        if symbol:
            if symbol not in self.codes:
                raise ValueError("找不到该股票")
            j = self.codes.index(symbol)
            return dict(study=rv.analyze_stock(self, i, j), bars=[[self.dates[t], *map(float, self.bars[t, j])]
                              for t in range(i+1) if np.isfinite(self.close[t, j])],
                        factors={k: number(self.ranks[k][i, j], 2) for k in mix})
        picks = self.top(scores)
        market = []
        for j in np.flatnonzero(np.isfinite(self.close[i])):
            market.append([self.codes[j], self.names[j], number(self.close[i, j]),
                           number(self.change[i, j], 6), number(self.ratio[i, j], 2),
                           number(scores[j], 2), int(self.bars[i, j, 4])])
        return dict(date=self.dates[i], dates=self.dates, market=market,
                    eligible=int(np.isfinite(scores).sum()),
                    order=[self.codes[j] for j in picks],
                    top={self.codes[j]: [number(p) for p in self.close[max(0, i-19):i+1, j]]
                         for j in picks},
                    factors={k: [*v, number(self.quality[k].iloc[i]),
                                 int(np.isfinite(self.ranks[k][i]).sum())] for k, v in self.factors.items()})

    def backtest(self, start, end, mix, fee=5, capital=100000):
        a, b = self.index(start), self.index(end)
        if b - a < 2:
            raise ValueError("至少需要三个交易日，含信号日和两次开盘")
        if type(fee) not in (int, float) or not 0 <= fee <= 100:
            raise ValueError("单边费率应为 0 至 100 个基点")
        if type(capital) is not int or not 10000 <= capital <= 100000000:
            raise ValueError("初始资金应在 1 万至 1 亿元之间")
        scores = self.score(mix, slice(a, b-1))
        if not any(np.isfinite(row).sum() >= 10 for row in scores):
            raise ValueError("区间内没有凑齐十只可评分股票的交易日，请更换区间或调整因子")
        rate = fee / 10000
        cash, bench = float(capital), 1.
        held, trades, curve = {}, [], [[self.dates[a], 0., 0.]]
        skipped = 0
        # Ten independent cash slots. Sell before opening the next batch. A blocked
        # exit keeps its slot occupied and is marked to the last known price.
        for t in range(a+1, b+1):
            op = self.opens[t]
            for j, pos in list(held.items()):
                if not np.isfinite(op[j]) or self.gap[t, j] <= -.095:
                    if np.isfinite(op[j]):
                        pos["mark"] = op[j]
                    continue
                proceeds = pos["units"] * op[j] * (1-rate)
                cash += proceeds
                trades.append([pos["signal"], pos["entry"], self.dates[t], self.codes[j],
                               self.names[j], pos["score"], pos["price"], float(op[j]),
                               pos["units"], number(proceeds / pos["cost"] - 1, 6)])
                del held[j]
            if t < b:
                row = scores[t-a-1]
                budget = cash / max(1, 10-len(held))
                picks = self.top(row)
                for j in picks if len(picks) == 10 else ():
                    if j in held or len(held) == 10 or not np.isfinite(op[j]) or self.gap[t, j] >= .095:
                        skipped += 1
                        continue
                    units = int(budget / (op[j]*(1+rate)*100)) * 100
                    if not units:
                        skipped += 1
                        continue
                    cost = float(units * op[j] * (1+rate))
                    cash -= cost
                    held[j] = dict(signal=self.dates[t-1], entry=self.dates[t], cost=cost,
                                   units=units, mark=op[j], price=float(op[j]), score=number(row[j], 2))
            if t > a+1:
                change = op / self.opens[t-1] - 1
                available = change[np.isfinite(change)]
                if available.size:
                    bench *= 1 + available.mean()
            equity = cash + sum(p["mark"] * p["units"] for p in held.values())
            curve.append([self.dates[t], number(equity / capital - 1, 7), number(bench - 1, 7)])
        if not trades and not held:
            raise ValueError("没有可成交的前十股票，请延长区间、增加资金或调整因子")
        nav = np.array([v[1] for v in curve]) + 1
        return dict(curve=curve, trades=trades[::-1], final=number(equity, 2),
                    drawdown=number((nav/np.maximum.accumulate(nav)-1).min(), 6),
                    wins=sum(x[-1] > 0 for x in trades), skipped=skipped,
                    open_positions=[self.codes[j] for j in held])


    def research(self, date, proposals=None):
        """Freeze inputs before selection, then evaluate only the winner on the holdout."""
        end = self.index(date or self.dates[-1])
        if end < 82:
            raise ValueError("研究需要至少 83 个交易日，请选择靠后的日期")
        split, start = end - 20, end - 60
        # The model sees only information available by the first signal date.
        eligible = int(np.isfinite(self.close[start]).sum())
        factors = {}
        for key, (name, description, _) in self.factors.items():
            if self.available.get(key, 0) > start:
                continue
            ic = number(self.quality[key].iloc[start], 5)
            count = int(np.isfinite(self.ranks[key][start]).sum())
            if ic is not None and count >= max(10, eligible * .8):
                factors[key] = dict(name=name, definition=description, rankIC20=ic, count=count)
        if len(factors) < 2:
            raise ValueError("可用的因子历史不足，请选择靠后的日期")
        summary = dict(asof=self.dates[start], stocks=eligible, factors=factors)
        if proposals is None:
            return summary

        if not isinstance(proposals, list) or len(proposals) > 6:
            raise ValueError("最多比较 6 个 AI 方案")
        ranked = sorted(factors, key=lambda k: -abs(factors[k]["rankIC20"]))
        direction = {k: 1 if factors[k]["rankIC20"] >= 0 else -1 for k in ranked}
        candidates = [("默认组合", DEFAULT), ("相关性前二", {k: direction[k] for k in ranked[:2]}),
                      ("相关性加权", {k: direction[k] * max(1, round(abs(factors[k]["rankIC20"]) * 100))
                                  for k in ranked[:5]})]
        for i, mix in enumerate(proposals, 1):
            if (not 2 <= len(weights(mix, self.factors)) <= 6 or not set(mix) <= factors.keys()
                    or any(type(w) is not int for w in mix.values())):
                raise ValueError("AI 方案需使用 2 至 6 个可用因子，权重为正负 1 至 100 的整数")
            candidates.append((f"AI 方案 {i}", mix))

        def evaluate(a, b, mix):
            result = self.backtest(self.dates[a], self.dates[b], mix)
            _, gain, benchmark = result["curve"][-1]
            return dict(gain=gain, benchmark=benchmark, drawdown=result["drawdown"],
                        trades=len(result["trades"]), excess=round(gain - benchmark, 7))

        results = []
        for name, mix in candidates:
            try:
                stats = evaluate(start, split, mix)
            except ValueError:
                continue
            if stats["trades"]:
                results.append(dict(name=name, mix=mix, **stats))
        if not results:
            raise ValueError("候选组合均无有效成交")
        results.sort(key=lambda r: (r["excess"], r["drawdown"]), reverse=True)
        winner = results[0]
        validation = evaluate(split, end, winner["mix"])
        return dict(start=self.dates[start], split=self.dates[split], end=self.dates[end],
                    results=results, validation=validation, summary=summary)


class Studio:
    def __init__(self):
        self.lock = threading.Lock()
        self.key = self.panel = None

    def run(self, service, directory, body):
        action = body.get("action")
        with self.lock:
            file = directory / "studio.json" if directory else None
            saved = json.loads(file.read_text(encoding="utf8")) if file and file.is_file() else {}
            if action in ("save", "delete"):
                name = body.get("name")
                if not file or not isinstance(name, str) or not 1 <= len(name.strip()) <= 24:
                    raise ValueError("请填写 1 至 24 字的组合名，并使用桌面环境保存")
                if action == "save":
                    if len(saved) >= 30 and name not in saved:
                        raise ValueError("最多保存 30 个组合")
                    saved[name] = weights(body.get("mix"), self.panel.factors if self.panel else FACTORS)
                else:
                    saved.pop(name, None)
                tmp = file.with_suffix(".tmp")
                tmp.write_text(json.dumps(saved, ensure_ascii=False), encoding="utf8")
                tmp.replace(file)
                return {"saved": saved}
            adapter = service.mainboard_adapter
            key = (adapter, adapter.snapshot_token())
            if self.key != key:
                panel = Panel(*load_bars(service, adapter))
                if directory:
                    with closing(sqlite3.connect(directory / "studio-research.db")) as db:
                        db.execute("CREATE TABLE IF NOT EXISTS candidates(id TEXT PRIMARY KEY,payload TEXT)")
                        for (record,) in db.execute("SELECT payload FROM candidates ORDER BY id"):
                            panel.include(json.loads(record))
                        if adapter.overlay_db and adapter.overlay_manifest.get("target_date") == panel.dates[-1]:
                            rv.review(panel, len(panel.dates)-1, DEFAULT, db, publish=True)
                self.panel = panel
                self.key = key
            panel = self.panel
            if body.get("asof") and body["asof"] != panel.dates[-1]:
                raise ValueError("行情已更新，请刷新后再试")
            i = panel.index(body.get("date") or panel.dates[-1])
            if action == "research":
                return panel.research(body.get("date"), body.get("proposals"))
            if action == "health":
                return rv.health(panel, i, detailed=True)
            mix = weights(body.get("mix", DEFAULT), panel.factors)
            if action in ("track", "review", "mine"):
                if not directory:
                    raise ValueError("请从桌面版打开")
                with closing(sqlite3.connect(directory / "studio-research.db")) as db:
                    if action != "mine":
                        return rv.review(panel, i, mix, db, track=action == "track")
                    if i != len(panel.dates)-1 or not adapter.overlay_db:
                        raise ValueError("请在最新快照上挖掘因子")
                    specs = body.get("specs")
                    results = rv.mine(panel, i, specs)
                    with db:
                        for spec, result in zip(specs, results):
                            if result["passed"]:
                                if db.execute("SELECT count(*) FROM candidates").fetchone()[0] >= 12:
                                    raise ValueError("候选库已满（12 个）")
                                record = dict(spec=spec, day=panel.dates[i], direction=result["direction"], test=result)
                                db.execute("INSERT INTO candidates VALUES(?,?)", (result["key"], json.dumps(record)))
                    if any(r["passed"] for r in results):
                        self.key = None
                    return dict(results=results)
            if action == "rolling":
                mixes, names = [mix], ["当前组合"]
                for name, config in saved.items():
                    if config not in mixes and len(mixes) < 4:
                        mixes.append(weights(config, panel.factors))
                        names.append(name)
                names.append("动态组合")
                if body.get("archive"):
                    return rv.long_windows(adapter.cache_dir / "bars.db", panel.dates[i], mixes, names)
                return rv.summarize(list(rv.windows(panel, i, mixes)), names)
            if action == "backtest":
                return panel.backtest(body.get("start"), body.get("end"), mix,
                                      body.get("fee", 5), body.get("capital", 100000))
            return dict(saved=saved, mix=mix, default=DEFAULT, regime=str(panel.regime[i]),
                        **panel.daily(body.get("date"), mix, body.get("symbol")))
