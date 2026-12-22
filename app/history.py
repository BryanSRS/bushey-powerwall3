"""Averaged power readings for the charts, over any time range.

Short ranges come straight from the stored readings. A year is one point per day, with
finished days kept in memory so the readings aren't rescanned on every request. Days the
server has no readings for (before it was installed, or while it was off) are filled in
from the Tesla app's imported daily totals, as that day's average power.
"""
import time
from datetime import date, datetime, timedelta

from .energy import _midnight, _tz
from .storage import Storage

DAY = 86400
STEPS = (60, 300, 900, 3600, 3 * 3600, 6 * 3600, DAY)   # bucket sizes, seconds
MAX_POINTS = 400
MAX_SPAN = 6 * 366 * DAY
KEYS = Storage.HISTORY_KEYS

_days: dict[date, dict | None] = {}   # finished local days -> averaged readings (None: no readings)


def _row(ts: float, vals) -> dict:
    return {"ts": ts, **{k: (None if v is None else round(v, 1)) for k, v in zip(KEYS, vals)}}


def _from_daily(ts: float, kwh: dict) -> dict:
    """A day's imported kWh totals as average watts. There is no charge level in the export."""
    w = lambda v: round((v or 0) * 1000 / 24, 1)
    return {"ts": ts, "solar_w": w(kwh.get("solar")), "home_w": w(kwh.get("home")), "ev_w": w(kwh.get("ev")),
            "grid_w": w((kwh.get("grid_in") or 0) - (kwh.get("grid_out") or 0)),
            "battery_w": w((kwh.get("batt_out") or 0) - (kwh.get("batt_in") or 0)),
            "battery_pct": None, "imported": True}


def _dates(start: float, end: float) -> list[date]:
    d, last = datetime.fromtimestamp(start, _tz()).date(), datetime.fromtimestamp(end - 1, _tz()).date()
    out = []
    while d <= last:
        out.append(d)
        d += timedelta(days=1)
    return out


def series(storage: Storage, start: float, end: float, max_points: int = MAX_POINTS) -> list[dict]:
    """Rows of averaged readings between two times, oldest first, at most ~max_points of them."""
    end = min(end, time.time())
    start = max(start, end - MAX_SPAN)
    if end <= start:
        return []
    bucket = next((s for s in STEPS if (end - start) / s <= max_points), DAY)
    return _daily(storage, start, end) if bucket >= DAY else _fine(storage, start, end, bucket)


def _fine(storage: Storage, start: float, end: float, bucket: int) -> list[dict]:
    rows = [_row(b * bucket, vals) for b, *vals in storage.history_range(start, end, bucket)]
    have = {datetime.fromtimestamp(r["ts"], _tz()).date() for r in rows}
    imported = storage.imported_daily_range(start - DAY, end)
    for d in _dates(start, end):
        kwh = imported.get(_midnight(d))
        if d in have or not kwh:
            continue
        t, t1 = max(_midnight(d), start), min(_midnight(d + timedelta(days=1)), end)
        t = (int(t // bucket) + (t % bucket > 0)) * bucket
        while t < t1:   # a flat line across the day at its average
            rows.append(_from_daily(t, kwh))
            t += bucket
    rows.sort(key=lambda r: r["ts"])
    return rows


def _daily(storage: Storage, start: float, end: float) -> list[dict]:
    days = _dates(start, end)
    today = datetime.fromtimestamp(time.time(), _tz()).date()
    missing = [d for d in days if d < today and d not in _days]
    if missing:
        # One pass over the readings for every finished day not seen yet. Buckets are a flat
        # 24 hours from the first midnight, so they drift an hour across a clock change.
        d0, d1 = missing[0], missing[-1] + timedelta(days=1)
        found = {b: vals for b, *vals in storage.history_range(_midnight(d0), _midnight(d1), DAY, _midnight(d0))}
        for i in range((d1 - d0).days):
            vals = found.get(i)
            _days[d0 + timedelta(days=i)] = _row(0, vals) if vals else None
    imported = storage.imported_daily_range(_midnight(days[0]), end)
    out = []
    for d in days:
        noon = _midnight(d) + DAY / 2
        if d >= today:
            got = storage.history_range(_midnight(d), end, DAY, _midnight(d))
            row = _row(noon, got[0][1:]) if got else None
        else:
            row = _days.get(d) and {**_days[d], "ts": noon}
        if row is None and imported.get(_midnight(d)):
            row = _from_daily(noon, imported[_midnight(d)])
        if row:
            out.append(row)
    return out


def csv_text(storage: Storage, start: float, end: float) -> str:
    """The same rows as a spreadsheet file, in finer steps than the charts use."""
    lines = ["time,solar_w,home_w,grid_w,powerwall_w,powerwall_pct,car_w,source"]
    for r in series(storage, start, end, max_points=20000):
        when = datetime.fromtimestamp(r["ts"], _tz()).strftime("%Y-%m-%d %H:%M")
        vals = [r["solar_w"], r["home_w"], r["grid_w"], r["battery_w"], r["battery_pct"], r["ev_w"]]
        lines.append(",".join([when, *("" if v is None else str(v) for v in vals), "tesla_export" if r.get("imported") else "recorded"]))
    return "\n".join(lines) + "\n"
