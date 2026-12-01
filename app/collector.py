"""Background loop that polls the data source and stores readings."""
import asyncio
import logging
import time

from .config import settings
from .powerwall import Snapshot, get_source
from .storage import Storage

log = logging.getLogger(__name__)


class Collector:
    def __init__(self, storage: Storage) -> None:
        self.storage = storage
        self.source = None
        self.latest: Snapshot | None = None
        self.last_error: str | None = None
        self.latest_strings: dict = {}
        self.latest_strings_ts: float = 0.0

    async def run(self) -> None:
        while True:
            try:
                if self.source is None:
                    self.source = await asyncio.to_thread(get_source)
                snap = await asyncio.to_thread(self.source.read)
                self.latest = snap
                self.last_error = None
                await asyncio.to_thread(self.storage.insert, snap)
                await self._maybe_read_strings()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # keep running through Wi-Fi drops, reboots, etc.
                log.warning("Read failed: %s", exc)
                self.last_error = str(exc)
                self.source = None  # reconnect on the next pass
            await asyncio.sleep(settings.poll_seconds)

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
