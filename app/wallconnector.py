"""EV chargers: Tesla Wall Connector (Gen 3) via its local, unauthenticated status API.

  GET http://<host>/api/1/vitals    live state: car connected, contactor, current, session energy
  GET http://<host>/api/1/lifetime  totals since install

Several chargers are supported: WC_HOST and WC_NAME take comma-separated lists.
"""
import json
import random
import time
import urllib.request

from .config import settings


def _get(host: str, path: str) -> dict:
    with urllib.request.urlopen(f"http://{host}/api/1/{path}", timeout=6) as r:
        return json.loads(r.read().decode())


class WallConnector:
    def __init__(self, cid: str, host: str, name: str) -> None:
        self.id, self.host, self.name = cid, host, name
        self._lifetime: dict = {}
        self._lifetime_ts = 0.0

    def read(self) -> dict:
        v = _get(self.host, "vitals")
        if time.time() - self._lifetime_ts > 600:
            try:
                self._lifetime = _get(self.host, "lifetime")
            except Exception:
                pass
            self._lifetime_ts = time.time()
        connected = bool(v.get("vehicle_connected"))
        charging = bool(v.get("contactor_closed"))
        volts = float(v.get("grid_v") or 0)
        amps = float(v.get("vehicle_current_a") or 0)
        return {
            "id": self.id,
            "available": True,
            "name": self.name,
            "state": "charging" if charging and amps > 0.5 else "plugged_in" if connected else "unplugged",
            "power_w": round(volts * amps) if charging else 0,
            "current_a": round(amps, 1),
            "grid_v": round(volts, 1),
            "grid_hz": round(float(v.get("grid_hz") or 0), 2),
            "session_kwh": round(float(v.get("session_energy_wh") or 0) / 1000, 2),
            "session_s": int(v.get("session_s") or 0),
            "handle_temp_c": v.get("handle_temp_c"),
            "lifetime_kwh": round(float(self._lifetime.get("energy_wh") or 0) / 1000) or None,
            "alerts": v.get("current_alerts") or [],
        }


class MockWallConnector:
    """Car 1 charges ~7.7 kW from 6 pm to 11 pm; car 2 is plugged in overnight and charges after midnight."""

    def __init__(self, cid: str, host: str, name: str) -> None:
        self.id, self.host, self.name = cid, host, name
        self.second = cid != "c1"

    def read(self) -> dict:
        h = time.localtime().tm_hour
        connected = h >= 18 or h < 7
        charging = (18 <= h < 23) if not self.second else (h < 4)
        amps = 32 * random.uniform(0.97, 1.0) if charging else 0
        return {
            "id": self.id, "available": True, "name": self.name,
            "state": "charging" if charging else "plugged_in" if connected else "unplugged",
            "power_w": round(240 * amps), "current_a": round(amps, 1), "grid_v": 240.0, "grid_hz": 60.0,
            "session_kwh": round(max(0, h - 18) * 7.7, 2) if connected else 0, "session_s": max(0, h - 18) * 3600,
            "handle_temp_c": 18.0, "lifetime_kwh": 3856, "alerts": [],
        }


def get_chargers() -> list:
    hosts = [h.strip() for h in settings.wc_host.split(",") if h.strip()]
    names = [n.strip() for n in settings.wc_name.split(",") if n.strip()]
    cls = MockWallConnector if settings.mode == "mock" else WallConnector
    out = []
    for i, host in enumerate(hosts):
        default = "Car" if len(hosts) == 1 else f"Car {i + 1}"
        out.append(cls(f"c{i + 1}", host, names[i] if i < len(names) else default))
    return out


def unavailable(charger, error: str) -> dict:
    return {"id": charger.id, "name": charger.name, "available": False, "error": error}
