"""Web server: JSON API plus the data screen page.

Run:  uvicorn app.main:app --host 0.0.0.0 --port 8080
"""
import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from . import csv_import
from .collector import Collector
from .config import settings
from .energy import PERIODS
from .energy import summary as energy_summary
from . import outages
from .history import csv_text as history_csv_text
from .history import series as history_series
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


@app.post("/api/client-error")
async def client_error(request: Request):
    """Browsers report script errors here (see index.html) so they show up in the server log."""
    body = (await request.body())[:2000].decode("utf-8", "replace")
    logging.getLogger("client").warning("Browser error from %s: %s", request.client.host if request.client else "?", body)
    return {"ok": True}


@app.get("/phone")
def phone_page():
    """Compact one-screen view for small phones (iPhone 5s and up)."""
    return FileResponse(STATIC / "phone.html")


@app.get("/import")
def import_page():
    return FileResponse(STATIC / "import.html")


@app.post("/api/import/csv")
async def import_csv(request: Request):
    """Upload one Tesla app CSV export (raw text body; file name in X-Filename)."""
    raw = await request.body()
    if len(raw) > 20_000_000:
        raise HTTPException(413, detail="File is too large (20 MB max).")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("latin-1")
    name = request.headers.get("x-filename", "export.csv")
    try:
        parsed = csv_import.parse(text)
        summary = csv_import.save(storage, parsed)
    except ValueError as exc:
        raise HTTPException(400, detail=str(exc))
    csv_import.keep_copy(name, text)
    return {"file": name, **summary}


@app.get("/api/import/coverage")
def import_coverage():
    return csv_import.coverage(storage)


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
def history(
    hours: float = Query(24, gt=0, le=24 * 31),
    start: float | None = Query(None, ge=0),
    end: float | None = Query(None, ge=0),
):
    """Averaged readings for the charts: the last `hours`, or any range from `start` to `end` (Unix seconds)."""
    if start is not None:
        return history_series(storage, start, time.time() if end is None else end)
    bucket = 60 if hours <= 6 else 300 if hours <= 48 else 900 if hours <= 24 * 7 else 3600
    return storage.history(time.time() - hours * 3600, bucket)


@app.get("/api/history.csv")
def history_csv(start: float = Query(..., ge=0), end: float | None = Query(None, ge=0)):
    """The chart data for a range as a CSV download. Powers are watts; grid + is buying, Powerwall + is supplying."""
    end = time.time() if end is None else end
    day = lambda t: time.strftime("%Y%m%d", time.localtime(t))
    return Response(history_csv_text(storage, start, end), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="powerwall-{day(start)}-{day(min(end, time.time()))}.csv"'})


@app.get("/api/outages")
def grid_outages():
    """Every grid outage this server has recorded, newest first."""
    return outages.log(storage)


RATED_KWH = 13.5  # a Powerwall 3's rated usable capacity


@app.get("/api/battery/health")
def battery_health():
    """Each Powerwall's full-pack capacity when tracking began and now, to show wear over time."""
    units: dict[str, list] = {}
    for day, serial, full in storage.capacity_log():
        units.setdefault(serial, []).append({"day": day, "full_kwh": full})
    return {"rated_kwh": RATED_KWH,
            "units": [{"serial": s, "first": v[0], "latest": v[-1], "days": len(v)} for s, v in units.items()]}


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
