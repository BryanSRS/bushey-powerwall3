"""Alerts: conditions that must hold for a while before they're raised, a log in SQLite,
and optional phone notifications through ntfy (https://ntfy.sh).

Each check reports (key, active, ...) on every pass. A condition is raised once it has
been true for `hold` seconds, and cleared once it has been false for `clear` seconds,
so brief blips (a cloud, a Wi-Fi hiccup) don't spam the log.
"""
import logging
import threading
import time
import urllib.request
from dataclasses import dataclass

from .config import settings
from .storage import Storage

log = logging.getLogger(__name__)


@dataclass
class _State:
    pending_since: float | None = None
    clearing_since: float | None = None
    alert_id: int | None = None


class AlertEngine:
    def __init__(self, storage: Storage) -> None:
        self.storage = storage
        self.state: dict[str, _State] = {}
        # Alerts still open from before a restart stay open (and aren't re-sent).
        for row in storage.open_alerts():
            self.state[row["key"]] = _State(alert_id=row["id"])

    def check(self, key: str, active: bool, *, title: str, detail: str = "", severity: str = "warning",
              hold: float = 0, clear: float = 60, resolved: str | None = None, now: float | None = None) -> None:
        now = time.time() if now is None else now
        st = self.state.setdefault(key, _State())
        if active:
            st.clearing_since = None
            if st.alert_id is not None:
                self.storage.update_alert_detail(st.alert_id, detail)
                return
            if st.pending_since is None:
                st.pending_since = now
            if now - st.pending_since >= hold:
                st.alert_id = self.storage.open_alert(key, severity, title, detail, st.pending_since)
                log.warning("ALERT %s: %s %s", key, title, detail)
                notify(title, detail, severity)
        else:
            st.pending_since = None
            if st.alert_id is None:
                return
            if st.clearing_since is None:
                st.clearing_since = now
            if now - st.clearing_since >= clear:
                self.storage.close_alert(st.alert_id, now)
                log.info("Alert cleared %s", key)
                notify(resolved or f"Resolved: {title}", "", "info")
                st.alert_id = None
                st.clearing_since = None


def notify(title: str, message: str, severity: str) -> None:
    """Send to ntfy if NTFY_TOPIC is set. Runs in the background; failures are only logged."""
    if not settings.ntfy_topic:
        return
    priority = {"critical": "urgent", "warning": "high"}.get(severity, "default")

    def send() -> None:
        try:
            req = urllib.request.Request(
                f"{settings.ntfy_url.rstrip('/')}/{settings.ntfy_topic}",
                data=(message or title).encode(),
                headers={"Title": title.encode("ascii", "replace").decode(), "Priority": priority,
                         "Tags": "warning" if severity != "info" else "white_check_mark"},
                method="POST",
            )
            urllib.request.urlopen(req, timeout=10).close()
        except Exception as exc:
            log.warning("ntfy notification failed: %s", exc)

    threading.Thread(target=send, daemon=True).start()
