"""SQLite storage for readings."""
import os
import sqlite3
import threading

from .powerwall import Snapshot


class Storage:
    def __init__(self, path: str) -> None:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.lock = threading.Lock()
        with self.lock:
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS readings (
                    ts REAL PRIMARY KEY,
                    solar_w REAL, battery_w REAL, grid_w REAL, home_w REAL,
                    battery_pct REAL, grid_status TEXT
                )"""
            )
            cols = {r[1] for r in self.conn.execute("PRAGMA table_info(readings)")}
            if "ev_w" not in cols:
                self.conn.execute("ALTER TABLE readings ADD COLUMN ev_w REAL DEFAULT 0")
            # Finished days' energy totals, so week/month/year views don't rescan raw readings.
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS daily_energy (
                    day_start REAL PRIMARY KEY,
                    solar REAL, home REAL, grid_in REAL, grid_out REAL,
                    batt_in REAL, batt_out REAL, ev REAL
                )"""
            )
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS alerts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    key TEXT NOT NULL, severity TEXT, title TEXT, detail TEXT,
                    started REAL NOT NULL, ended REAL
                )"""
            )
            # Hourly energy imported from Tesla's cloud history (Wh -> kWh), for days
            # before this server started recording or when it was offline.
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS imported_energy (
                    hour_start REAL PRIMARY KEY,
                    solar REAL, home REAL, grid_in REAL, grid_out REAL,
                    batt_in REAL, batt_out REAL, ev REAL
                )"""
            )
            # Daily totals (kWh) from Tesla app CSV exports (Month view).
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS imported_daily (
                    day_start REAL PRIMARY KEY,
                    solar REAL, home REAL, grid_in REAL, grid_out REAL,
                    batt_in REAL, batt_out REAL, ev REAL
                )"""
            )
            # One row per PV input per sample, e.g. name "A" (Powerwall 1) or "A1" (Powerwall 2).
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS string_readings (
                    ts REAL NOT NULL,
                    name TEXT NOT NULL,
                    voltage REAL, current REAL, power_w REAL, state TEXT,
                    PRIMARY KEY (ts, name)
                )"""
            )
            # Each Powerwall's full-pack capacity, one row per day, to show battery health over time.
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS capacity_log (
                    day_start REAL NOT NULL, serial TEXT NOT NULL, full_kwh REAL,
                    PRIMARY KEY (day_start, serial)
                )"""
            )
            self.conn.commit()

    def log_capacity(self, day_start: float, blocks: list[dict]) -> None:
        """Keep the day's latest full-pack capacity for each Powerwall."""
        rows = [(day_start, b["serial"], b["full_kwh"]) for b in blocks if b.get("serial") and (b.get("full_kwh") or 0) > 0]
        if not rows:
            return
        with self.lock:
            self.conn.executemany("INSERT OR REPLACE INTO capacity_log VALUES (?, ?, ?)", rows)
            self.conn.commit()

    def capacity_log(self) -> list[tuple[float, str, float]]:
        with self.lock:
            return self.conn.execute("SELECT day_start, serial, full_kwh FROM capacity_log ORDER BY day_start").fetchall()

    def grid_not_up(self, since_ts: float) -> list[tuple[float, str]]:
        """(ts, status) of every reading after `since_ts` taken while the grid wasn't up."""
        with self.lock:
            return self.conn.execute(
                "SELECT ts, grid_status FROM readings WHERE ts > ? AND grid_status != 'UP' ORDER BY ts", (since_ts,)
            ).fetchall()

    def insert(self, s: Snapshot) -> None:
        with self.lock:
            self.conn.execute(
                """INSERT OR REPLACE INTO readings
                   (ts, solar_w, battery_w, grid_w, home_w, battery_pct, grid_status, ev_w)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (s.ts, s.solar_w, s.battery_w, s.grid_w, s.home_w, s.battery_pct, s.grid_status, s.ev_w),
            )
            self.conn.commit()

    def history(self, since_ts: float, bucket_seconds: int) -> list[dict]:
        """Readings since `since_ts`, averaged into buckets of `bucket_seconds`."""
        with self.lock:
            rows = self.conn.execute(
                """SELECT CAST(ts / ? AS INTEGER) * ? AS bucket,
                          AVG(solar_w), AVG(battery_w), AVG(grid_w), AVG(home_w), AVG(battery_pct),
                          AVG(COALESCE(ev_w, 0))
                   FROM readings WHERE ts >= ?
                   GROUP BY bucket ORDER BY bucket""",
                (bucket_seconds, bucket_seconds, since_ts),
            ).fetchall()
        keys = ("ts", "solar_w", "battery_w", "grid_w", "home_w", "battery_pct", "ev_w")
        return [dict(zip(keys, (round(v, 1) for v in r))) for r in rows]

    HISTORY_KEYS = ("solar_w", "battery_w", "grid_w", "home_w", "battery_pct", "ev_w")

    def history_range(self, t0: float, t1: float, bucket_seconds: int, origin: float = 0) -> list[tuple]:
        """(bucket number, averages in HISTORY_KEYS order) for readings in [t0, t1).

        Bucket n covers `bucket_seconds` starting at origin + n * bucket_seconds.
        """
        with self.lock:
            return self.conn.execute(
                """SELECT CAST((ts - ?) / ? AS INTEGER) AS bucket,
                          AVG(solar_w), AVG(battery_w), AVG(grid_w), AVG(home_w), AVG(battery_pct),
                          AVG(COALESCE(ev_w, 0))
                   FROM readings WHERE ts >= ? AND ts < ?
                   GROUP BY bucket ORDER BY bucket""",
                (origin, bucket_seconds, t0, t1),
            ).fetchall()

    def imported_daily_range(self, t0: float, t1: float) -> dict[float, dict]:
        """Imported daily totals (kWh) keyed by the day's local midnight."""
        with self.lock:
            rows = self.conn.execute(
                f"SELECT day_start, {', '.join(self.ENERGY_KEYS)} FROM imported_daily WHERE day_start >= ? AND day_start < ?",
                (t0, t1),
            ).fetchall()
        return {r[0]: dict(zip(self.ENERGY_KEYS, r[1:])) for r in rows}

    ENERGY_KEYS = ("solar", "home", "grid_in", "grid_out", "batt_in", "batt_out", "ev")

    def energy(self, t0: float, t1: float, bucket_seconds: float, max_gap: float) -> dict[int, dict]:
        """kWh per category between t0 and t1, split into buckets of `bucket_seconds` from t0.

        Each reading's power is applied to the interval since the previous reading;
        intervals longer than `max_gap` (outages, restarts) count as no data.
        """
        with self.lock:
            rows = self.conn.execute(
                """WITH r AS (
                     SELECT ts, solar_w, battery_w, grid_w, home_w, COALESCE(ev_w, 0) AS ev_w,
                            ts - LAG(ts) OVER (ORDER BY ts) AS dt
                     FROM readings WHERE ts >= ? AND ts < ?)
                   SELECT CAST((ts - ?) / ? AS INTEGER) AS b,
                          SUM(MAX(solar_w, 0) * dt), SUM(MAX(home_w, 0) * dt),
                          SUM(MAX(grid_w, 0) * dt), SUM(MAX(-grid_w, 0) * dt),
                          SUM(MAX(-battery_w, 0) * dt), SUM(MAX(battery_w, 0) * dt),
                          SUM(MAX(ev_w, 0) * dt), SUM(dt)
                   FROM r WHERE ts >= ? AND dt IS NOT NULL AND dt <= ?
                   GROUP BY b""",
                (t0 - max_gap, t1, t0, bucket_seconds, t0, max_gap),
            ).fetchall()
        out = {}
        for r in rows:
            d = {k: (v or 0) / 3_600_000 for k, v in zip(self.ENERGY_KEYS, r[1:8])}
            d["covered"] = r[8] or 0  # seconds of this bucket that have readings
            out[r[0]] = d
        return out

    def imported_hours(self, t0: float, t1: float) -> dict[float, dict]:
        with self.lock:
            rows = self.conn.execute(
                f"SELECT hour_start, {', '.join(self.ENERGY_KEYS)} FROM imported_energy WHERE hour_start >= ? AND hour_start < ?",
                (t0, t1),
            ).fetchall()
        return {r[0]: dict(zip(self.ENERGY_KEYS, r[1:])) for r in rows}

    def save_imported(self, hours: dict[float, dict]) -> None:
        with self.lock:
            self.conn.executemany(
                "INSERT OR REPLACE INTO imported_energy VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [(ts, *(v.get(k, 0) for k in self.ENERGY_KEYS)) for ts, v in hours.items()],
            )
            self.conn.execute("DELETE FROM daily_energy")  # cached day totals may now be incomplete
            self.conn.commit()

    def save_imported_daily(self, days: dict[float, dict]) -> None:
        with self.lock:
            self.conn.executemany(
                "INSERT OR REPLACE INTO imported_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [(ts, *(v.get(k, 0) for k in self.ENERGY_KEYS)) for ts, v in days.items()],
            )
            self.conn.execute("DELETE FROM daily_energy")
            self.conn.commit()

    def clear_imported(self) -> None:
        with self.lock:
            self.conn.execute("DELETE FROM imported_daily")
            self.conn.execute("DELETE FROM imported_energy")
            self.conn.execute("DELETE FROM daily_energy")
            self.conn.commit()

    def imported_daily(self, day_start: float) -> dict | None:
        with self.lock:
            r = self.conn.execute(
                f"SELECT {', '.join(self.ENERGY_KEYS)} FROM imported_daily WHERE day_start = ?", (day_start,)
            ).fetchone()
        return dict(zip(self.ENERGY_KEYS, r)) if r else None

    def imported_daily_days(self) -> list[float]:
        with self.lock:
            return [r[0] for r in self.conn.execute("SELECT day_start FROM imported_daily")]

    def imported_hour_starts(self) -> list[float]:
        with self.lock:
            return [r[0] for r in self.conn.execute("SELECT hour_start FROM imported_energy")]

    def local_days(self, tz) -> list[float]:
        """One timestamp per hour that has local readings (enough to list the days)."""
        with self.lock:
            return [r[0] for r in self.conn.execute("SELECT MIN(ts) FROM readings GROUP BY CAST(ts / 3600 AS INTEGER)")]

    def first_local_ts(self) -> float | None:
        """When this server took its first reading."""
        with self.lock:
            return self.conn.execute("SELECT MIN(ts) FROM readings").fetchone()[0]

    def first_reading_ts(self) -> float | None:
        """Earliest data of any kind: local readings or imported history."""
        with self.lock:
            a = self.conn.execute("SELECT MIN(ts) FROM readings").fetchone()[0]
            b = self.conn.execute("SELECT MIN(hour_start) FROM imported_energy").fetchone()[0]
            c = self.conn.execute("SELECT MIN(day_start) FROM imported_daily").fetchone()[0]
        vals = [v for v in (a, b, c) if v is not None]
        return min(vals) if vals else None

    def cached_day(self, day_start: float) -> dict | None:
        with self.lock:
            r = self.conn.execute(
                f"SELECT {', '.join(self.ENERGY_KEYS)} FROM daily_energy WHERE day_start = ?", (day_start,)
            ).fetchone()
        return dict(zip(self.ENERGY_KEYS, r)) if r else None

    def cache_day(self, day_start: float, totals: dict) -> None:
        with self.lock:
            self.conn.execute(
                "INSERT OR REPLACE INTO daily_energy VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (day_start, *(totals.get(k, 0) for k in self.ENERGY_KEYS)),
            )
            self.conn.commit()

    def open_alert(self, key: str, severity: str, title: str, detail: str, started: float) -> int:
        with self.lock:
            cur = self.conn.execute(
                "INSERT INTO alerts (key, severity, title, detail, started) VALUES (?, ?, ?, ?, ?)",
                (key, severity, title, detail, started),
            )
            self.conn.commit()
            return cur.lastrowid

    def update_alert_detail(self, alert_id: int, detail: str) -> None:
        with self.lock:
            self.conn.execute("UPDATE alerts SET detail = ? WHERE id = ? AND detail IS NOT ?", (detail, alert_id, detail))
            self.conn.commit()

    def close_alert(self, alert_id: int, ended: float) -> None:
        with self.lock:
            self.conn.execute("UPDATE alerts SET ended = ? WHERE id = ?", (ended, alert_id))
            self.conn.commit()

    def open_alerts(self) -> list[dict]:
        return self._alerts("WHERE ended IS NULL ORDER BY started DESC", ())

    def recent_alerts(self, limit: int = 30) -> list[dict]:
        return self._alerts("ORDER BY started DESC LIMIT ?", (limit,))

    def _alerts(self, where: str, args: tuple) -> list[dict]:
        keys = ("id", "key", "severity", "title", "detail", "started", "ended")
        with self.lock:
            rows = self.conn.execute(f"SELECT {', '.join(keys)} FROM alerts {where}", args).fetchall()
        return [dict(zip(keys, r)) for r in rows]

    def insert_strings(self, ts: float, raw: dict) -> None:
        rows = [
            (ts, name, _num(d.get("Voltage")), _num(d.get("Current")), _num(d.get("Power")), str(d.get("State") or ""))
            for name, d in raw.items()
            if isinstance(d, dict)
        ]
        with self.lock:
            self.conn.executemany("INSERT OR REPLACE INTO string_readings VALUES (?, ?, ?, ?, ?, ?)", rows)
            self.conn.commit()

    def string_rows(self, since_ts: float) -> list[tuple[float, str, float]]:
        """(ts, name, power_w) since `since_ts`, oldest first."""
        with self.lock:
            return self.conn.execute(
                "SELECT ts, name, power_w FROM string_readings WHERE ts >= ? ORDER BY ts",
                (since_ts,),
            ).fetchall()

    def strings_seen(self, since_ts: float, min_voltage: float) -> set[str]:
        """Inputs that have shown a real voltage since `since_ts` (i.e. have panels wired to them)."""
        with self.lock:
            rows = self.conn.execute(
                "SELECT DISTINCT name FROM string_readings WHERE ts >= ? AND voltage >= ?",
                (since_ts, min_voltage),
            ).fetchall()
        return {r[0] for r in rows}


def _num(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0
