"""Data sources: the real Powerwall (via pyPowerwall) or a mock for development.

Sign conventions (same as pyPowerwall):
  solar_w   + producing
  battery_w + discharging (powering the house), - charging
  grid_w    + importing from the grid, - exporting to the grid
  home_w    + house consumption
"""
import logging
import math
import random
import time
from dataclasses import asdict, dataclass

from .config import settings

log = logging.getLogger(__name__)


@dataclass
class Snapshot:
    ts: float
    solar_w: float
    battery_w: float
    grid_w: float
    home_w: float
    battery_pct: float
    grid_status: str
    ev_w: float = 0.0  # car charging power from the Wall Connector (part of home_w)

    def to_dict(self) -> dict:
        return asdict(self)


class PowerwallSource:
    """Reads a Powerwall 3 locally in TEDAPI mode.

    The machine running this must be joined to the Powerwall's own Wi-Fi
    access point (firmware 25.10+ no longer routes 192.168.91.1 over the LAN).
    """

    def __init__(self) -> None:
        import pypowerwall  # imported here so mock mode works without it configured

        if not settings.gw_password:
            raise RuntimeError("PW_GW_PASSWORD is empty; set it in .env")
        log.info("Connecting to Powerwall at %s (TEDAPI)", settings.host)
        self.pw = pypowerwall.Powerwall(
            host=settings.host,
            password="",
            email="nobody@nowhere.com",
            timezone=settings.timezone,
            gw_pwd=settings.gw_password,
        )
        if not self.pw.is_connected():
            raise RuntimeError(f"Could not connect to Powerwall at {settings.host}")

    def read(self) -> Snapshot:
        p = self.pw.power() or {}
        return Snapshot(
            ts=time.time(),
            solar_w=float(p.get("solar") or 0),
            battery_w=float(p.get("battery") or 0),
            grid_w=float(p.get("site") or 0),
            home_w=float(p.get("load") or 0),
            battery_pct=float(self.pw.level() or 0),
            grid_status=str(self.pw.grid_status() or "UNKNOWN"),
        )

    def strings(self) -> dict:
        return self.pw.strings() or {}

    def extras(self) -> dict:
        """Slow-changing battery details: capacity per Powerwall, backup reserve, operating mode."""
        blocks = []
        for serial, b in (self.pw.battery_blocks() or {}).items():
            blocks.append({
                "serial": serial,
                "remaining_kwh": round((b.get("nominal_energy_remaining") or 0) / 1000, 2),
                "full_kwh": round((b.get("nominal_full_pack_energy") or 0) / 1000, 2),
                "power_w": round((b.get("p_out") or 0) * 1000),  # p_out is in kW
            })
        return {
            "blocks": blocks,
            "reserve_pct": round(float(self.pw.get_reserve() or 0)),
            "operation": str(self.pw.get_mode() or ""),
            "site_name": str(self.pw.site_name() or ""),
            "firmware": self._firmware(),
        }

    def _firmware(self) -> str:
        try:
            return str(self.pw.version() or "")
        except Exception:  # a nice-to-have; never drop the battery details over it
            return ""


class MockSource:
    """Fake but plausible data: a solar curve, a noisy house load, a battery that responds."""

    def __init__(self) -> None:
        self.battery_pct = 60.0
        self.last = time.time()

    def read(self) -> Snapshot:
        now = time.time()
        dt_h = (now - self.last) / 3600
        self.last = now

        hour = time.localtime(now).tm_hour + time.localtime(now).tm_min / 60
        solar = max(0.0, math.sin((hour - 6) / 13 * math.pi)) * 7000 * random.uniform(0.85, 1.0)
        home = 600 + random.uniform(0, 900) + (1500 if 17 <= hour <= 21 else 0)

        surplus = solar - home  # + means extra to put somewhere
        capacity_wh = 13500
        if surplus > 0 and self.battery_pct < 100:
            battery = -min(surplus, 5000)
        elif surplus < 0 and self.battery_pct > 20:
            battery = min(-surplus, 5000)
        else:
            battery = 0.0
        self.battery_pct = min(100.0, max(0.0, self.battery_pct - battery * dt_h / capacity_wh * 100))
        grid = home - solar - battery

        return Snapshot(now, round(solar), round(battery), round(grid), round(home),
                        round(self.battery_pct, 1), "UP")

    def strings(self) -> dict:
        now = time.localtime()
        sun = max(0.0, math.sin((now.tm_hour + now.tm_min / 60 - 6) / 13 * math.pi))

        def pv(volts: float, amps: float, state: str = "Pv_Active") -> dict:
            on = sun > 0.02
            v = volts if on else 0
            a = round(amps * sun * random.uniform(0.9, 1.0), 2) if on else 0
            return {"State": state, "Voltage": v, "Current": a, "Power": round(v * a, 1), "Connected": True}

        off = {"State": "Pv_Active", "Voltage": 0, "Current": 0, "Power": 0, "Connected": True}
        return {
            "A": pv(225, 5.0), "B": pv(225, 5.0, "Pv_Active_Parallel"), "C": off, "D": off,
            "E": pv(405, 4.8), "F": pv(405, 5.2, "Pv_Active_Parallel"),
            "A1": pv(410, 10.0), "B1": off, "C1": off, "D1": off, "E1": off, "F1": pv(220, 10.0),
        }

    def extras(self) -> dict:
        full = 14.47
        rem = round(full * self.battery_pct / 100, 2)
        return {
            "blocks": [{"serial": "MOCK-LEADER", "remaining_kwh": rem, "full_kwh": full, "power_w": 0},
                       {"serial": "MOCK-FOLLOWER", "remaining_kwh": rem, "full_kwh": full, "power_w": 0}],
            "reserve_pct": 60,
            "operation": "self_consumption",
            "site_name": "Mock Home",
            "firmware": "25.10.2 (mock)",
        }


def get_source():
    if settings.mode == "tedapi":
        return PowerwallSource()
    if settings.mode == "mock":
        return MockSource()
    raise ValueError(f"Unknown PW_MODE: {settings.mode!r} (use 'mock' or 'tedapi')")
