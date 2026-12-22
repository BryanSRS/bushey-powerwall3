"""Grid outage log, worked out from the grid status stored with every reading."""
import threading
import time

from .config import settings
from .storage import Storage

_lock = threading.Lock()
_down: dict[float, str] = {}   # reading time -> status, for every reading taken while the grid wasn't up
_scanned = 0.0                 # readings up to here have been looked at


def log(storage: Storage) -> dict:
    """Outages, newest first. Readings are scanned once; later calls only look at new ones."""
    global _scanned
    now = time.time()
    with _lock:
        for ts, status in storage.grid_not_up(_scanned):
            _down[ts] = status
        _scanned = now - 60   # overlap a little in case a reading was being written
        times = sorted(_down)
    gap = max(60.0, settings.poll_seconds * 6)   # readings further apart than this are separate outages
    events: list[dict] = []
    for ts in times:
        if events and ts - events[-1]["last"] <= gap:
            events[-1]["last"] = ts
        else:
            events.append({"start": ts, "last": ts})
    out = []
    for e in events:
        ongoing = now - e["last"] <= gap
        end = now if ongoing else e["last"] + settings.poll_seconds
        if end - e["start"] < 10:   # one odd reading isn't an outage
            continue
        out.append({"start": e["start"], "end": None if ongoing else end, "seconds": round(end - e["start"])})
    out.reverse()
    return {"since": storage.first_local_ts(), "count": len(out), "total_seconds": sum(o["seconds"] for o in out), "outages": out}
