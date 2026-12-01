"""Energy totals (kWh) for a day, week, month or year, in the home's time zone."""
import time
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from .config import settings
from .storage import Storage

KEYS = Storage.ENERGY_KEYS
PERIODS = ("day", "week", "month", "year")


def _tz() -> ZoneInfo:
    return ZoneInfo(settings.timezone)


def _midnight(d: date) -> float:
    return datetime(d.year, d.month, d.day, tzinfo=_tz()).timestamp()


def _max_gap() -> float:
    return max(30.0, settings.poll_seconds * 6)


def _zero() -> dict:
    return {k: 0.0 for k in KEYS}


def _add(a: dict, b: dict) -> dict:
    return {k: a.get(k, 0) + b.get(k, 0) for k in KEYS}


def day_totals(storage: Storage, d: date, today: date) -> dict:
    """One local day's totals; finished days are cached in daily_energy."""
    t0 = _midnight(d)
    if d < today:
        cached = storage.cached_day(t0)
        if cached is not None:
            return cached
    t1 = _midnight(d + timedelta(days=1))
    rows = storage.energy(t0, t1, t1 - t0, _max_gap())
    totals = rows.get(0, _zero())
    if d < today:
        first = storage.first_reading_ts()
        if first is not None and first < t1:  # don't cache days before any data existed
            storage.cache_day(t0, totals)
    return totals


def _period_range(period: str, offset: int, today: date) -> tuple[date, date, str]:
    """[start, end) dates for the period `offset` steps back from the current one, plus a label."""
    if period == "day":
        d = today - timedelta(days=offset)
        label = "Today" if offset == 0 else "Yesterday" if offset == 1 else d.strftime("%a %b %-d, %Y")
        return d, d + timedelta(days=1), label
    if period == "week":  # Monday-Sunday
        start = today - timedelta(days=today.weekday()) - timedelta(weeks=offset)
        end = start + timedelta(days=7)
        label = "This week" if offset == 0 else f"{start.strftime('%b %-d')} – {(end - timedelta(days=1)).strftime('%b %-d, %Y')}"
        return start, end, label
    if period == "month":
        y, m = today.year, today.month - offset
        while m < 1:
            y, m = y - 1, m + 12
        start = date(y, m, 1)
        end = date(y + (m == 12), m % 12 + 1, 1)
        return start, end, start.strftime("%B %Y")
    if period == "year":
        y = today.year - offset
        return date(y, 1, 1), date(y + 1, 1, 1), str(y)
    raise ValueError(period)


def summary(storage: Storage, period: str, offset: int) -> dict:
    now = time.time()
    today = datetime.fromtimestamp(now, _tz()).date()
    start, end, label = _period_range(period, offset, today)
    buckets: list[dict] = []

    if period == "day":
        t0, t1 = _midnight(start), _midnight(end)
        rows = storage.energy(t0, t1, 3600, _max_gap())
        hours = round((t1 - t0) / 3600)  # 23 or 25 on daylight-saving days
        for h in range(hours):
            ts = t0 + h * 3600
            buckets.append({"start": ts, "label": datetime.fromtimestamp(ts, _tz()).strftime("%-I%p").lower(),
                            "future": ts > now, **rows.get(h, _zero())})
    elif period in ("week", "month"):
        d = start
        while d < end:
            vals = day_totals(storage, d, today) if d <= today else _zero()
            fmt = "%a" if period == "week" else "%-d"
            buckets.append({"start": _midnight(d), "label": d.strftime(fmt), "future": d > today, **vals})
            d += timedelta(days=1)
    else:  # year, by month
        for m in range(1, 13):
            ms = date(start.year, m, 1)
            me = date(start.year + (m == 12), m % 12 + 1, 1)
            vals = _zero()
            d = ms
            while d < me and d <= today:
                vals = _add(vals, day_totals(storage, d, today))
                d += timedelta(days=1)
            buckets.append({"start": _midnight(ms), "label": ms.strftime("%b"), "future": ms > today, **vals})

    totals = _zero()
    for b in buckets:
        totals = _add(totals, b)
    home = totals["home"]
    self_powered = max(0.0, min(100.0, (1 - totals["grid_in"] / home) * 100)) if home > 0.05 else None
    solar_kept = totals["solar"] - totals["grid_out"]  # used in the house or stored, not sold

    def r(d: dict) -> dict:
        return {k: (round(v, 2) if isinstance(v, float) else v) for k, v in d.items()}

    return {
        "period": period,
        "offset": offset,
        "label": label,
        "start": _midnight(start),
        "end": _midnight(end),
        "has_older": (storage.first_reading_ts() or now) < _midnight(start),
        "totals": r(totals),
        "self_powered_pct": round(self_powered) if self_powered is not None else None,
        "solar_self_use_pct": round(max(0.0, solar_kept) / totals["solar"] * 100) if totals["solar"] > 0.05 else None,
        "buckets": [r(b) for b in buckets],
    }
