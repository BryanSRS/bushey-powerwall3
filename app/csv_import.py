"""Import energy history from CSV files exported by the Tesla app (⋯ → Download My Data).

The export's columns depend on the view it was taken from, so columns are matched by
name rather than position:

  Month/Week/Year views -> one row per day (or month) with kWh per category
  Day view              -> 5-minute rows with power (kW) or energy per interval

Daily rows go into imported_daily; finer rows are summed into local hours in
imported_energy. Each upload is also kept in data/imports/ so it can be re-read
if the parser improves.
"""
import csv
import io
import os
import re
import statistics
import time
from datetime import datetime
from zoneinfo import ZoneInfo

from .config import settings
from .storage import Storage

IMPORT_DIR = os.path.join(os.path.dirname(settings.db_path) or ".", "imports")
KEYS = Storage.ENERGY_KEYS


def _tz() -> ZoneInfo:
    return ZoneInfo(settings.timezone)


def _classify(header: str) -> tuple[str | None, str | None, float]:
    """Map a column header to (category, sign_rule, unit_factor_to_k).

    category: one of KEYS, "grid" (signed: + import), "battery" (signed: + discharge), or None.
    unit: "energy" (kWh/Wh) or "power" (kW/W); factor converts to kWh or kW.
    """
    h = header.lower().strip()
    if "%" in h or "percent" in h or "charge level" in h or "soe" in h or "reserve" in h:
        return None, None, 0
    unit_m = re.search(r"\(([km]?wh|[km]?w)\)", h)
    u = unit_m.group(1) if unit_m else ("kwh" if "energy" in h else "")
    unit = "energy" if u.endswith("wh") else "power" if u else None
    factor = {"wh": 0.001, "w": 0.001, "mwh": 1000.0, "mw": 1000.0}.get(u, 1.0)
    name = re.sub(r"\(.*?\)", "", h)

    def has(*words):
        return any(w in name for w in words)

    if has("vehicle", "car ", "ev ", "wall connector") or name.strip() in ("ev", "car"):
        cat = "ev"
    elif has("solar"):
        cat = "solar" if not has("to grid", "to powerwall", "to home") else None
    elif has("grid"):
        if has("from grid", "grid import", "imported", "grid to"):
            cat = "grid_in"
        elif has("to grid", "grid export", "exported"):
            cat = "grid_out"
        else:
            cat = "grid"
    elif has("powerwall", "battery"):
        if has("from powerwall", "from battery", "discharg", "powerwall to", "battery to"):
            cat = "batt_out"
        elif has("to powerwall", "to battery", "charged", "charging"):
            cat = "batt_in"
        else:
            cat = "battery"
    elif has("home", "house", "load", "consum"):
        cat = "home"
    else:
        cat = None
    return cat, unit, factor


def _parse_ts(s: str, tz: ZoneInfo) -> datetime | None:
    s = s.strip().replace("Z", "+00:00")
    for parse in (lambda x: datetime.fromisoformat(x),
                  lambda x: datetime.strptime(x, "%m/%d/%Y %H:%M"),
                  lambda x: datetime.strptime(x, "%m/%d/%Y %I:%M %p"),
                  lambda x: datetime.strptime(x, "%m/%d/%Y"),
                  lambda x: datetime.strptime(x, "%Y-%m-%d %H:%M:%S"),
                  lambda x: datetime.strptime(x, "%m/%d/%y")):
        try:
            dt = parse(s)
            return dt.astimezone(tz) if dt.tzinfo else dt.replace(tzinfo=tz)
        except ValueError:
            continue
    return None


def _num(s: str) -> float:
    try:
        return float(str(s).replace(",", "").strip() or 0)
    except ValueError:
        return 0.0


def parse(text: str) -> dict:
    """Parse one export. Returns rows plus a description of how the columns were read."""
    tz = _tz()
    rows = list(csv.reader(io.StringIO(text.lstrip("﻿"))))
    rows = [r for r in rows if any(c.strip() for c in r)]
    if len(rows) < 2:
        raise ValueError("The file has no data rows.")
    header = rows[0]
    time_col = next((i for i, h in enumerate(header) if re.search(r"date|time|timestamp", h, re.I)), None)
    if time_col is None:
        raise ValueError(f"Couldn't find a date/time column in: {', '.join(header)}")

    cols, ignored = [], []
    for i, h in enumerate(header):
        if i == time_col:
            continue
        cat, unit, factor = _classify(h)
        (cols if cat and unit else ignored).append((i, h, cat, unit, factor) if cat and unit else h)
    if not cols:
        raise ValueError(f"None of the columns look like energy or power: {', '.join(header)}")

    stamps, values = [], []
    for r in rows[1:]:
        ts = _parse_ts(r[time_col], tz) if time_col < len(r) else None
        if ts is None:
            continue
        stamps.append(ts)
        values.append(r)
    if not stamps:
        raise ValueError("Couldn't read any dates in the file.")

    order = sorted(range(len(stamps)), key=lambda i: stamps[i])
    stamps = [stamps[i] for i in order]
    values = [values[i] for i in order]
    gaps = [(b - a).total_seconds() for a, b in zip(stamps, stamps[1:]) if b > a]
    step = statistics.median(gaps) if gaps else 86400
    granularity = "monthly" if step >= 27 * 86400 else "daily" if step >= 20 * 3600 else "hourly" if step >= 50 * 60 else "interval"

    if len(stamps) == 1 and any(f >= 1000 for *_x, f in cols):
        raise ValueError("This looks like a Year or Lifetime summary (MWh, one row). Export from the "
                         "Month view instead: one file per month, one row per day.")

    cats = {c for _i, _h, c, _u, _f in cols}
    out = []
    for ts, r in zip(stamps, values):
        rec = {k: 0.0 for k in KEYS}
        for i, _h, cat, unit, factor in cols:
            v = _num(r[i]) * factor if i < len(r) else 0.0
            if unit == "power":
                v = v * step / 3600  # average kW over the interval -> kWh
            if cat == "grid":
                rec["grid_in" if v > 0 else "grid_out"] += abs(v)
            elif cat == "battery":
                rec["batt_out" if v > 0 else "batt_in"] += abs(v)
            else:
                rec[cat] += abs(v)
        if not any(rec.values()):
            continue  # empty rows, e.g. days before the system was installed
        # The Tesla app's "Home" excludes the car; on this dashboard home use includes it.
        if "home" in cats and "ev" in cats:
            rec["home"] += rec["ev"]
        # Exports have "From Powerwall" but no "To Powerwall": whatever came in and wasn't
        # used or sent out went into the Powerwalls.
        if "batt_in" not in cats and "battery" not in cats and {"home", "solar", "grid_in", "grid_out"} <= cats:
            rec["batt_in"] = max(0.0, rec["solar"] + rec["grid_in"] + rec["batt_out"] - rec["home"] - rec["grid_out"])
        out.append((ts, rec))
    if not out:
        raise ValueError("Every row in the file is zero, so there was nothing to import.")


    return {
        "granularity": granularity,
        "step_s": step,
        "columns": [{"header": h, "as": cat, "unit": unit} for _i, h, cat, unit, _f in cols],
        "ignored": ignored,
        "rows": out,
    }


def save(storage: Storage, parsed: dict) -> dict:
    """Store a parsed export. Returns a summary for the upload page."""
    tz = _tz()
    rows = parsed["rows"]
    if parsed["granularity"] == "monthly":
        raise ValueError("This export has one row per month. Export from the Month view instead "
                         "(one row per day), one file per month.")
    today = datetime.now(tz).date()
    if parsed["granularity"] == "daily":
        days = {}
        for ts, rec in rows:
            d = ts.astimezone(tz).date()
            if d >= today:
                continue  # today's row is a partial day at export time; the server records today itself
            days[datetime(d.year, d.month, d.day, tzinfo=tz).timestamp()] = rec
        if not days:
            raise ValueError("This export only covers today, which is still in progress. "
                         "The server is recording today; export finished days instead.")
        rows = [(ts, rec) for ts, rec in rows if ts.astimezone(tz).date() < today]
        storage.save_imported_daily(days)
        first, last = min(days), max(days)
        n = len(days)
    else:
        hours: dict[float, dict] = {}
        for ts, rec in rows:
            hour = ts.astimezone(tz).replace(minute=0, second=0, microsecond=0).timestamp()
            h = hours.setdefault(hour, {k: 0.0 for k in KEYS})
            for k in KEYS:
                h[k] += rec[k]
        storage.save_imported(hours)
        first, last = min(hours), max(hours)
        n = len({datetime.fromtimestamp(t, tz).date() for t in hours})
    totals = {k: round(sum(rec[k] for _ts, rec in rows), 1) for k in KEYS}
    return {
        "granularity": parsed["granularity"],
        "days": n,
        "first": datetime.fromtimestamp(first, tz).date().isoformat(),
        "last": datetime.fromtimestamp(last, tz).date().isoformat(),
        "columns": parsed["columns"],
        "ignored": parsed["ignored"],
        "totals_kwh": totals,
    }


def reimport_all(storage: Storage) -> list[str]:
    """Clear imported history and re-read every kept upload (after a parser fix)."""
    storage.clear_imported()
    report = []
    for name in sorted(os.listdir(IMPORT_DIR)) if os.path.isdir(IMPORT_DIR) else []:
        path = os.path.join(IMPORT_DIR, name)
        try:
            with open(path, encoding="utf-8-sig") as f:
                r = save(storage, parse(f.read()))
            report.append(f"{name}: {r['days']} days {r['first']}..{r['last']} solar {r['totals_kwh']['solar']} kWh")
        except ValueError as exc:
            report.append(f"{name}: skipped ({exc})")
    return report


def keep_copy(name: str, text: str) -> str:
    os.makedirs(IMPORT_DIR, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", os.path.basename(name or "export.csv"))[:80] or "export.csv"
    path = os.path.join(IMPORT_DIR, f"{time.strftime('%Y%m%d-%H%M%S')}-{safe}")
    with open(path, "w") as f:
        f.write(text)
    return path


def coverage(storage: Storage) -> list[dict]:
    """Days of history per month, by source, for the upload page."""
    tz = _tz()
    months: dict[str, dict] = {}

    def bump(ts: float, src: str) -> None:
        d = datetime.fromtimestamp(ts, tz).date()
        m = months.setdefault(d.strftime("%Y-%m"), {"month": d.strftime("%B %Y"), "daily": set(), "hourly": set(), "local": set()})
        m[src].add(d)

    for ts in storage.imported_daily_days():
        bump(ts, "daily")
    for ts in storage.imported_hour_starts():
        bump(ts, "hourly")
    for ts in storage.local_days(tz):
        bump(ts, "local")
    return [{"key": k, "month": v["month"], "imported_daily": len(v["daily"]), "imported_hourly": len(v["hourly"]),
             "recorded": len(v["local"])} for k, v in sorted(months.items())]

