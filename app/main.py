"""Web server: JSON API plus the data screen page.

Run:  uvicorn app.main:app --host 0.0.0.0 --port 8080
"""
import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .collector import Collector
from .config import settings
from .energy import PERIODS
from .energy import summary as energy_summary
from .storage import Storage
from .strings import summary as strings_summary

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

STATIC = Path(__file__).parent / "static"
storage = Storage(settings.db_path)
collector = Collector(storage)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(collector.run())
    yield
    task.cancel()


app = FastAPI(title="Bushey Powerwall", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/live")
def live():
    if collector.latest is None:
        raise HTTPException(503, detail=collector.last_error or "Waiting for the first reading")
    data = collector.latest.to_dict()
    data["mode"] = settings.mode
    data["stale"] = time.time() - collector.latest.ts > settings.poll_seconds * 4
    data["error"] = collector.last_error
    data["chargers"] = collector.latest_ev
    data["battery"] = collector.latest_extras
    data["alerts"] = storage.open_alerts()
    return data


@app.get("/api/alerts")
def alerts():
    """Open alerts, the recent log, and whether phone notifications are set up."""
    return {"active": storage.open_alerts(), "recent": storage.recent_alerts(30), "notify": bool(settings.ntfy_topic)}


@app.get("/api/energy")
def energy(period: str = Query("day"), offset: int = Query(0, ge=0, le=400)):
    """kWh totals and bars for a day (hourly), week/month (daily) or year (monthly)."""
    if period not in PERIODS:
        raise HTTPException(400, detail=f"period must be one of {PERIODS}")
    return energy_summary(storage, period, offset)


LAYOUT_PATH = Path(settings.db_path).parent / "layout.json"


@app.get("/api/layout")
def get_layout():
    """The saved dashboard layout (shared by every browser), or null for the default."""
    try:
        return json.loads(LAYOUT_PATH.read_text())
    except (FileNotFoundError, ValueError):
        return None


@app.put("/api/layout")
def put_layout(layout: list[dict] = Body(...)):
    clean = []
    for b in layout[:50]:
        if not isinstance(b.get("id"), str):
            raise HTTPException(400, detail="each block needs an id")
        clean.append({"id": b["id"][:40], "w": int(b.get("w", 6)), "hidden": bool(b.get("hidden", False))})
    LAYOUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    LAYOUT_PATH.write_text(json.dumps(clean))
    return clean


@app.delete("/api/layout")
def reset_layout():
    LAYOUT_PATH.unlink(missing_ok=True)
    return None


@app.get("/api/history")
def history(hours: float = Query(24, gt=0, le=24 * 31)):
    bucket = 60 if hours <= 6 else 300 if hours <= 48 else 900 if hours <= 24 * 7 else 3600
    return storage.history(time.time() - hours * 3600, bucket)


@app.get("/api/strings")
def strings():
    """Per-string solar rows: live values, today's kWh and a 15-minute curve."""
    return strings_summary(collector.latest_strings, collector.latest_strings_ts, storage, time.time())


@app.get("/api/strings/raw")
def strings_raw():
    """The last raw per-input reading from pyPowerwall, unprocessed."""
    return collector.latest_strings


@app.get("/api/health")
def health():
    return {"mode": settings.mode, "has_reading": collector.latest is not None, "error": collector.last_error}
