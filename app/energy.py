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


def day_hours(storage: Storage, d: date) -> list[dict]:
    """Hour-by-hour kWh for one local day (23 or 25 hours on daylight-saving days).

    Each hour uses this server's own readings when they cover at least half of it,
    otherwise Tesla's imported history for that hour, if any.
    """
    t0, t1 = _midnight(d), _midnight(d + timedelta(days=1))
    local = storage.energy(t0, t1, 3600, _max_gap())
    imported = {round((ts - t0) / 3600): v for ts, v in storage.imported_hours(t0, t1).items()}
    hours = []
    for h in range(round((t1 - t0) / 3600)):
        loc, imp = local.get(h), imported.get(h)
        if loc and loc["covered"] >= 1800:
            src, vals = "local", loc
        elif imp:
            src, vals = "tesla", imp
        elif loc:
            src, vals = "local", loc
        else:
            src, vals = None, _zero()
        hours.append({"start": t0 + h * 3600, "source": src, **{k: vals.get(k, 0) or 0 for k in KEYS}})
    return hours


def day_totals(storage: Storage, d: date, today: date) -> dict:
    """One local day's totals; finished days are cached in daily_energy."""
    t0 = _midnight(d)
    if d < today:
        cached = storage.cached_day(t0)
        if cached is not None:
            return cached
    t1 = _midnight(d + timedelta(days=1))
    totals = _zero()
    hours = day_hours(storage, d)
    for h in hours:
        totals = _add(totals, h)
    daily = storage.imported_daily(t0)
    if daily and sum(1 for h in hours if h["source"]) < len(hours) - 1:
        totals = {k: daily.get(k) or 0 for k in KEYS}  # a full-day total beats a partial record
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

    daily_only = False
    if period == "day":
        hours = day_hours(storage, start)
        daily = storage.imported_daily(_midnight(start))
        daily_only = bool(daily) and not any(h["source"] for h in hours)
        for h in hours:
            buckets.append({**h, "label": datetime.fromtimestamp(h["start"], _tz()).strftime("%-I%p").lower(),
                            "future": h["start"] > now})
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
    if period == "day":
        totals = day_totals(storage, start, today)  # may come from an imported daily total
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
        "includes_imported": bool(storage.imported_hours(_midnight(start), _midnight(end)))
                             or any(storage.imported_daily(_midnight(start + timedelta(days=i)))
                                    for i in range((end - start).days)),
        "daily_only": daily_only,
        "totals": r(totals),
        "self_powered_pct": round(self_powered) if self_powered is not None else None,
        "solar_self_use_pct": round(max(0.0, solar_kept) / totals["solar"] * 100) if totals["solar"] > 0.05 else None,
        "buckets": [r(b) for b in buckets],
    }
