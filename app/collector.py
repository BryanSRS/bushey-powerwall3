"""Background loop that polls the data sources and stores readings."""
import asyncio
import dataclasses
import logging
import time

from .config import settings
from .powerwall import Snapshot, get_source
from .storage import Storage
from .wallconnector import UNAVAILABLE, get_wall_connector

log = logging.getLogger(__name__)

EXTRAS_SECONDS = 60
EV_SECONDS = 5
EV_GRACE_SECONDS = 60  # keep showing the last good charger reading through brief Wi-Fi hiccups


class Collector:
    def __init__(self, storage: Storage) -> None:
        self.storage = storage
        self.source = None
        self.wall_connector = get_wall_connector()
        self.latest: Snapshot | None = None
        self.last_error: str | None = None
        self.latest_strings: dict = {}
        self.latest_strings_ts: float = 0.0
        self.latest_ev: dict = UNAVAILABLE if self.wall_connector is None else {"available": False, "error": "Not read yet"}
        self.latest_ev_ok_ts: float = 0.0
        self.latest_extras: dict = {}
        self.latest_extras_ts: float = 0.0

    async def run(self) -> None:
        ev_task = asyncio.create_task(self._ev_loop()) if self.wall_connector else None
        try:
            await self._main_loop()
        finally:
            if ev_task:
                ev_task.cancel()

    async def _main_loop(self) -> None:
        while True:
            try:
                if self.source is None:
                    self.source = await asyncio.to_thread(get_source)
                snap = await asyncio.to_thread(self.source.read)
                ev = self.latest_ev
                if ev.get("available"):
                    snap = dataclasses.replace(snap, ev_w=float(ev.get("power_w") or 0))
                self.latest = snap
                self.last_error = None
                await asyncio.to_thread(self.storage.insert, snap)
                await self._maybe_read_strings()
                await self._maybe_read_extras()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # keep running through Wi-Fi drops, reboots, etc.
                log.warning("Read failed: %s", exc)
                self.last_error = str(exc)
                self.source = None  # reconnect on the next pass
            await asyncio.sleep(settings.poll_seconds)

    async def _ev_loop(self) -> None:
        """Polls the Wall Connector on its own schedule so a slow charger never delays Powerwall readings."""
        while True:
            try:
                self.latest_ev = await asyncio.to_thread(self.wall_connector.read)
                self.latest_ev_ok_ts = time.time()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # the charger is optional
                if time.time() - self.latest_ev_ok_ts > EV_GRACE_SECONDS:
                    if self.latest_ev.get("available"):
                        log.warning("Wall Connector not responding: %s", exc)
                    self.latest_ev = {"available": False, "error": str(exc)}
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

    async def _maybe_read_extras(self) -> None:
        now = time.time()
        if now - self.latest_extras_ts < EXTRAS_SECONDS:
            return
        self.latest_extras_ts = now
        try:
            self.latest_extras = await asyncio.to_thread(self.source.extras)
        except Exception as exc:
            log.warning("Battery details read failed: %s", exc)
