"""Background loops that poll the Powerwall and EV chargers, store readings and check alerts."""
import asyncio
import dataclasses
import logging
import time
from datetime import datetime
from zoneinfo import ZoneInfo

from .alerts import AlertEngine
from .config import settings
from .energy import _midnight as midnight
from .powerwall import Snapshot, get_source
from .storage import Storage
from .strings import summary as strings_summary
from .wallconnector import get_chargers, unavailable

log = logging.getLogger(__name__)

EXTRAS_SECONDS = 60
EV_SECONDS = 5
EV_GRACE_SECONDS = 60  # keep showing the last good charger reading through brief Wi-Fi hiccups

# Alert thresholds
PW_OFFLINE_S = 120          # no Powerwall reading for this long
STRING_OUT_HOLD_S = 15 * 60  # one string silent while the others produce
NOT_CHARGING_HOLD_S = 20 * 60
NOT_CHARGING_EXPORT_W = 1500
SOLAR_DOWN_HOLD_S = 30 * 60
SOLAR_DOWN_HOURS = (10, 15)  # only expect production between these local hours
LOW_BATTERY_PCT = 20
CHARGER_OFFLINE_S = 10 * 60
CHARGER_FAULT_HOLD_S = 5 * 60


class Collector:
    def __init__(self, storage: Storage) -> None:
        self.storage = storage
        self.alerts = AlertEngine(storage)
        self.source = None
        self.chargers = get_chargers()
        self.latest: Snapshot | None = None
        self.last_error: str | None = None
        self.last_ok_ts: float = time.time()  # grace period at startup
        self.latest_strings: dict = {}
        self.latest_strings_ts: float = 0.0
        self.latest_ev: list[dict] = [unavailable(c, "Not read yet") for c in self.chargers]
        self.ev_ok_ts: dict[str, float] = {c.id: time.time() for c in self.chargers}
        self.latest_extras: dict = {}
        self.latest_extras_ts: float = 0.0

    # ------------------------------------------------------------------ loops
    async def run(self) -> None:
        ev_tasks = [asyncio.create_task(self._ev_loop(i, c)) for i, c in enumerate(self.chargers)]
        try:
            await self._main_loop()
        finally:
            for t in ev_tasks:
                t.cancel()

    async def _main_loop(self) -> None:
        while True:
            try:
                if self.source is None:
                    self.source = await asyncio.to_thread(get_source)
                snap = await asyncio.to_thread(self.source.read)
                ev_w = sum(float(e.get("power_w") or 0) for e in self.latest_ev if e.get("available"))
                snap = dataclasses.replace(snap, ev_w=ev_w)
                self.latest = snap
                self.last_error = None
                self.last_ok_ts = time.time()
                await asyncio.to_thread(self.storage.insert, snap)
                await self._maybe_read_extras()
                await self._maybe_read_strings()
                await asyncio.to_thread(self._check_power_alerts, snap)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # keep running through Wi-Fi drops, reboots, etc.
                log.warning("Read failed: %s", exc)
                self.last_error = str(exc)
                self.source = None  # reconnect on the next pass
            await asyncio.to_thread(self._check_connection_alert)
            await asyncio.sleep(settings.poll_seconds)

    async def _ev_loop(self, i: int, charger) -> None:
        """Polls one charger on its own schedule so a slow charger never delays Powerwall readings."""
        while True:
            try:
                self.latest_ev[i] = await asyncio.to_thread(charger.read)
                self.ev_ok_ts[charger.id] = time.time()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # chargers are optional
                if time.time() - self.ev_ok_ts[charger.id] > EV_GRACE_SECONDS:
                    if self.latest_ev[i].get("available"):
                        log.warning("Charger %s not responding: %s", charger.name, exc)
                    self.latest_ev[i] = unavailable(charger, str(exc))
            await asyncio.to_thread(self._check_charger_alerts, charger, self.latest_ev[i])
            await asyncio.sleep(EV_SECONDS)

    async def _maybe_read_strings(self) -> None:
        now = time.time()
        if now - self.latest_strings_ts < settings.strings_seconds:
            return
        self.latest_strings_ts = now  # also throttles retries if the read fails
        try:
            raw = await asyncio.to_thread(self.source.strings)
        except Exception as exc:  # string data is a nice-to-have; don't drop the main reading
            log.warning("String read failed: %s", exc)
            return
        if raw:
            self.latest_strings = raw
            await asyncio.to_thread(self.storage.insert_strings, now, raw)
            await asyncio.to_thread(self._check_string_alerts, raw, now)

    async def _maybe_read_extras(self) -> None:
        now = time.time()
        if now - self.latest_extras_ts < EXTRAS_SECONDS:
            return
        self.latest_extras_ts = now
        try:
            self.latest_extras = await asyncio.to_thread(self.source.extras)
            today = datetime.fromtimestamp(now, ZoneInfo(settings.timezone)).date()
            await asyncio.to_thread(self.storage.log_capacity, midnight(today), self.latest_extras.get("blocks") or [])
        except Exception as exc:
            log.warning("Battery details read failed: %s", exc)

    # ------------------------------------------------------------------ alert checks
    def _check_connection_alert(self) -> None:
        down = time.time() - self.last_ok_ts > PW_OFFLINE_S
        self.alerts.check(
            "pw_offline", down, severity="warning",
            title="Lost connection to the Powerwall",
            detail=f"No reading for {int((time.time() - self.last_ok_ts) / 60)} min. "
                   f"Check the server's Wi-Fi link to the Powerwall. Last error: {self.last_error or 'none'}",
            resolved="Powerwall connection restored",
        )

    def _check_power_alerts(self, s: Snapshot) -> None:
        a = self.alerts
        a.check("grid_down", s.grid_status != "UP", severity="critical", hold=10,
                title="Grid outage",
                detail=f"The house is running on the Powerwalls ({s.battery_pct:.0f}%, supplying {s.battery_w / 1000:.1f} kW).",
                resolved="The grid is back")
        a.check("battery_low", s.battery_pct < LOW_BATTERY_PCT, severity="warning", hold=60,
                title="Powerwalls are low", detail=f"Charge is {s.battery_pct:.0f}%.",
                resolved="Powerwall charge recovered")
        mode = self.latest_extras.get("operation", "self_consumption")
        not_charging = (s.grid_status == "UP" and mode == "self_consumption" and s.battery_pct < 95
                        and s.grid_w < -NOT_CHARGING_EXPORT_W and s.battery_w > -100)
        a.check("battery_not_charging", not_charging, severity="warning", hold=NOT_CHARGING_HOLD_S, clear=300,
                title="Powerwalls aren't charging",
                detail=f"Sending {-s.grid_w / 1000:.1f} kW to the grid while the Powerwalls sit at {s.battery_pct:.0f}%.",
                resolved="Powerwalls are charging again")
        hour = datetime.fromtimestamp(s.ts, ZoneInfo(settings.timezone)).hour
        solar_down = SOLAR_DOWN_HOURS[0] <= hour < SOLAR_DOWN_HOURS[1] and s.solar_w < 50
        a.check("solar_down", solar_down, severity="warning", hold=SOLAR_DOWN_HOLD_S, clear=300,
                title="No solar production",
                detail="Solar has been under 50 W for 30 minutes in the middle of the day.",
                resolved="Solar is producing again")

    def _check_string_alerts(self, raw: dict, now: float) -> None:
        try:
            groups = strings_summary(raw, now, self.storage, now)["groups"]
        except Exception as exc:
            log.warning("String alert check failed: %s", exc)
            return
        for g in groups:
            name = f"Powerwall {g['unit']} string {g['label']}"
            self.alerts.check(f"string_out:{g['id']}", g["status"] == "check", severity="warning",
                              hold=STRING_OUT_HOLD_S, clear=300,
                              title=f"{name} isn't producing",
                              detail="The other strings are producing, but this one has been at 0 W for 15 minutes.",
                              resolved=f"{name} is producing again")

    def _check_charger_alerts(self, charger, ev: dict) -> None:
        offline_for = time.time() - self.ev_ok_ts[charger.id]
        self.alerts.check(f"charger_offline:{charger.id}", offline_for > CHARGER_OFFLINE_S, severity="info",
                          title=f"{charger.name} charger isn't responding",
                          detail=f"No answer from {charger.host} for {int(offline_for / 60)} min.",
                          resolved=f"{charger.name} charger is back online")
        faults = ev.get("alerts") or []
        self.alerts.check(f"charger_fault:{charger.id}", bool(faults), severity="warning", hold=CHARGER_FAULT_HOLD_S,
                          title=f"{charger.name} charger reports a fault",
                          detail=f"Wall Connector alert codes: {', '.join(map(str, faults))}",
                          resolved=f"{charger.name} charger fault cleared")
