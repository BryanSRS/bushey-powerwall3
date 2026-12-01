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
            # One row per PV input per sample, e.g. name "A" (Powerwall 1) or "A1" (Powerwall 2).
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS string_readings (
                    ts REAL NOT NULL,
                    name TEXT NOT NULL,
                    voltage REAL, current REAL, power_w REAL, state TEXT,
                    PRIMARY KEY (ts, name)
                )"""
            )
            self.conn.commit()

    def insert(self, s: Snapshot) -> None:
        with self.lock:
            self.conn.execute(
                "INSERT OR REPLACE INTO readings VALUES (?, ?, ?, ?, ?, ?, ?)",
                (s.ts, s.solar_w, s.battery_w, s.grid_w, s.home_w, s.battery_pct, s.grid_status),
            )
            self.conn.commit()

    def history(self, since_ts: float, bucket_seconds: int) -> list[dict]:
        """Readings since `since_ts`, averaged into buckets of `bucket_seconds`."""
        with self.lock:
            rows = self.conn.execute(
                """SELECT CAST(ts / ? AS INTEGER) * ? AS bucket,
                          AVG(solar_w), AVG(battery_w), AVG(grid_w), AVG(home_w), AVG(battery_pct)
                   FROM readings WHERE ts >= ?
                   GROUP BY bucket ORDER BY bucket""",
                (bucket_seconds, bucket_seconds, since_ts),
            ).fetchall()
        keys = ("ts", "solar_w", "battery_w", "grid_w", "home_w", "battery_pct")
        return [dict(zip(keys, (round(v, 1) for v in r))) for r in rows]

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
