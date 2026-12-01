"""Per-string solar: turn raw Powerwall 3 PV inputs into the rows the screen shows.

pyPowerwall names the inputs A-F for the first Powerwall 3 and A1-F1, A2-F2...
for the others. An input in state "Pv_Active_Parallel" is jumpered to the input
before it, so the two carry one array between them and are shown as one row
("A + B").
"""
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from .config import settings
from .storage import Storage

INPUT = re.compile(r"^([A-F])(\d*)$")
SEEN_DAYS = 7           # an input counts as wired if it showed voltage within this many days
MIN_VOLTAGE = 50        # below this the input is treated as having nothing connected
PRODUCING_W = 20        # a row under this is "not producing"
OTHERS_PRODUCING_W = 500  # flag a silent row only when the rest of the array makes at least this
SPARK_SECONDS = 900     # sparkline resolution (15 min)


def _parse(name: str) -> tuple[int, str] | None:
    m = INPUT.match(name)
    if not m:
        return None
    return int(m.group(2) or 0) + 1, m.group(1)  # ("A" -> unit 1), ("B1" -> unit 2)


def group_inputs(raw: dict) -> list[dict]:
    """Combine parallel inputs into rows, ordered by Powerwall then input letter."""
    parsed = sorted((p, name) for name in raw if (p := _parse(name)) and isinstance(raw[name], dict))
    groups: list[dict] = []
    for (unit, letter), name in parsed:
        d = raw[name]
        parallel = "parallel" in str(d.get("State", "")).lower()
        if parallel and groups and groups[-1]["unit"] == unit:
            g = groups[-1]
        else:
            g = {"id": f"{unit}-{letter}", "unit": unit, "letters": [], "inputs": [],
                 "voltage": 0.0, "current": 0.0, "power_w": 0.0}
            groups.append(g)
        g["letters"].append(letter)
        g["inputs"].append(name)
        g["voltage"] = max(g["voltage"], float(d.get("Voltage") or 0))
        g["current"] += float(d.get("Current") or 0)
        g["power_w"] += float(d.get("Power") or 0)
    for g in groups:
        g["label"] = " + ".join(g.pop("letters"))
    return groups


def _day_start(now: float) -> float:
    tz = ZoneInfo(settings.timezone)
    local = datetime.fromtimestamp(now, tz)
    return local.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def summary(raw: dict, raw_ts: float, storage: Storage, now: float) -> dict:
    groups = group_inputs(raw)
    seen = storage.strings_seen(now - SEEN_DAYS * 86400, MIN_VOLTAGE)
    seen |= {name for name, d in raw.items() if isinstance(d, dict) and float(d.get("Voltage") or 0) >= MIN_VOLTAGE}
    groups = [g for g in groups if seen & set(g["inputs"])]

    # Today's energy and a 15-minute power curve per row, from stored readings.
    day0 = _day_start(now)
    day1 = (datetime.fromtimestamp(day0, ZoneInfo(settings.timezone)) + timedelta(days=1)).timestamp()
    owner = {name: g["id"] for g in groups for name in g["inputs"]}
    energy_wh = {g["id"]: 0.0 for g in groups}
    spark: dict[str, dict[int, list[float]]] = {g["id"]: {} for g in groups}
    last: dict[str, tuple[float, float]] = {}
    max_gap = settings.strings_seconds * 3
    for ts, name, power in storage.string_rows(day0):
        gid = owner.get(name)
        if gid is None:
            continue
        power = power or 0.0
        if name in last:
            pts, pw = last[name]
            if ts - pts <= max_gap:  # skip gaps (outage, restart) rather than guess
                energy_wh[gid] += (pw + power) / 2 * (ts - pts) / 3600
        last[name] = (ts, power)
        bucket = int((ts - day0) // SPARK_SECONDS)
        spark[gid].setdefault(bucket, {}).setdefault(ts, 0.0)
        spark[gid][bucket][ts] += power  # sum the inputs of a row at the same sample time

    total_w = sum(g["power_w"] for g in groups)
    for g in groups:
        g["today_kwh"] = round(energy_wh[g["id"]] / 1000, 2)
        buckets = spark[g["id"]]
        g["spark"] = [
            [round(day0 + b * SPARK_SECONDS + SPARK_SECONDS / 2), round(sum(v.values()) / len(v))]
            for b, v in sorted(buckets.items())
        ]
        others = total_w - g["power_w"]
        if g["power_w"] >= PRODUCING_W:
            g["status"] = "producing"
        elif others >= OTHERS_PRODUCING_W:
            g["status"] = "check"  # silent while the rest of the array is producing
        else:
            g["status"] = "idle"
        g["voltage"] = round(g["voltage"])
        g["current"] = round(g["current"], 1)
        g["power_w"] = round(g["power_w"])

    return {
        "ts": raw_ts or None,
        "day_start": day0,
        "day_end": day1,
        "total_w": round(total_w),
        "today_kwh": round(sum(energy_wh.values()) / 1000, 2),
        "units": sorted({g["unit"] for g in groups}),
        "groups": groups,
    }
