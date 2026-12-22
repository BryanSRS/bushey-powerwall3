// Bushey Powerwall dashboard: data polling, the block registry, the menu views and the customizable layout.
(function () {
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const FONT = 'Inter, "Segoe UI", system-ui, -apple-system, "Helvetica Neue", sans-serif';  // canvas text
const kw1 = w => (Math.abs(w) / 1000).toFixed(1);
const kwh = v => (v == null ? "–" : v >= 100 ? v.toFixed(0) : v.toFixed(1));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const chargersOf = d => (d && d.chargers) || [];
const evPower = d => chargersOf(d).reduce((t, c) => t + (c.available ? Math.max(0, c.power_w || 0) : 0), 0);

function duration(hours) {
  if (!isFinite(hours) || hours <= 0) return "–";
  if (hours > 72) return `${Math.round(hours / 24)} days`;
  const h = Math.floor(hours), m = Math.round((hours - h) * 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

function canvas2d(c) {
  const dpr = window.devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
  c.width = Math.max(1, W * dpr); c.height = Math.max(1, H * dpr);
  const g = c.getContext("2d"); g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  return { g, W, H };
}

async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.detail || r.statusText);
  return body;
}

window.addEventListener("error", e => {
  const st = document.getElementById("status");
  if (st) { st.textContent = `Script error: ${e.message} (line ${e.lineno})`; st.className = "status bad"; }
});

// ---------------------------------------------------------------- shared data
const data = { live: null, strings: null, today: null };
const instances = new Map();  // block id -> instance

function broadcast(kind) {
  for (const inst of instances.values()) {
    try { inst[kind] && inst[kind](data[kind]); } catch (e) { console.error(e); }
  }
}

async function pollLive() {
  try {
    data.live = await getJSON("/api/live");
    const age = Math.max(0, Math.round(Date.now() / 1000 - data.live.ts));  // clocks can differ slightly
    $("#status").textContent = data.live.stale ? `Last reading ${age} s ago. Check the Powerwall Wi-Fi connection.` : `Live · updated ${age} s ago`;
    $("#status").className = "status" + (data.live.stale ? " bad" : "");
    $("#foot").textContent = data.live.mode === "mock" ? "Showing sample data (PW_MODE=mock)." : "";
    renderBanner(data.live);
    updateRail(data.live);
    renderHeader();
    broadcast("live");
  } catch (e) {
    $("#status").textContent = `No data: ${e.message}`;
    $("#status").className = "status bad";
  }
}
async function pollStrings() { try { data.strings = await getJSON("/api/strings"); broadcast("strings"); } catch (e) {} }
async function pollToday() { try { data.today = await getJSON("/api/energy?period=day&offset=0"); broadcast("today"); renderHeader(); } catch (e) {} }

function headline(d) {
  if (d.grid_status !== "UP") return "**The grid is down.** The house is running on the Powerwalls.";
  const cars = chargersOf(d).filter(c => c.available && c.state === "charging").map(c => c.name);
  const car = cars.length === 1 ? ` **${cars[0]} is** charging.` : cars.length > 1 ? ` **${cars.join(" and ")} are** charging.` : "";
  const solar = d.solar_w > 50, charging = d.battery_w < -50, discharging = d.battery_w > 50;
  const importing = d.grid_w > 100, exporting = d.grid_w < -100;
  let s;
  if (solar && charging && exporting) s = "**The sun is** covering the house, filling the battery and selling back.";
  else if (solar && charging) s = "**The sun is** covering the house and charging the battery.";
  else if (solar && exporting) s = "**The sun is** covering the house and selling the extra.";
  else if (solar && importing) s = "**Solar is** helping, but the house is pulling from the grid.";
  else if (solar) s = "**The house is** running on solar.";
  else if (discharging && !importing) s = "**The house is** running on the Powerwalls.";
  else if (importing) s = "**The house is** running on the grid.";
  else s = "**Everything is** quiet.";
  return s + car;
}

// ---------------------------------------------------------------- blocks
const BLOCKS = {};
function defineBlock(id, def) { BLOCKS[id] = Object.assign({ id: id }, def); }

defineBlock("flow", {
  title: "Energy flow", w: 8,
  create(body) {
    body.innerHTML = `<div class="flow-wrap"></div>`;
    const flow = new EnergyFlow($(".flow-wrap", body));
    return { live(d) { flow.update(d); } };
  },
});

defineBlock("now", {
  title: "Right now", w: 4,
  create(body) {
    body.innerHTML = `
      <div class="readings">
        <div class="reading r-solar"><h3>Solar</h3><div class="num" data-k="solar">–</div><p data-k="solar-n">&nbsp;</p></div>
        <div class="reading r-home"><h3>Home</h3><div class="num" data-k="home">–</div><p data-k="home-n">&nbsp;</p></div>
        <div class="reading r-batt"><h3>Powerwall</h3><div class="num" data-k="batt">–</div><p data-k="batt-n">&nbsp;</p></div>
        <div class="reading r-grid"><h3>Grid</h3><div class="num" data-k="grid">–</div><p data-k="grid-n">&nbsp;</p></div>
        <div class="reading r-car" data-k="car-box" hidden><h3>Car</h3><div class="num" data-k="car">–</div><p data-k="car-n">&nbsp;</p></div>
      </div>
      <div class="mix"><p data-k="mix-t">&nbsp;</p>
        <div class="bar"><span data-k="m-solar" style="background:var(--solar)"></span><span data-k="m-batt" style="background:var(--battery)"></span><span data-k="m-grid" style="background:var(--grid)"></span></div>
      </div>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    const unit = (v, u) => `${v}<small>${u}</small>`;
    return {
      live(d) {
        const cs = chargersOf(d).filter(c => c.available), evW = evPower(d);
        k("solar").innerHTML = unit(kw1(d.solar_w), "kW");
        k("solar-n").textContent = d.solar_w > 50 ? "Producing" : "Not producing";
        k("home").innerHTML = unit(kw1(d.home_w - evW), "kW");
        k("home-n").textContent = evW > 0 ? `Plus ${kw1(evW)} kW to the car` : "Using now";
        k("batt").innerHTML = unit(Math.round(d.battery_pct), "%");
        k("batt-n").textContent = d.battery_w < -50 ? `Charging ${kw1(d.battery_w)} kW` : d.battery_w > 50 ? `Supplying ${kw1(d.battery_w)} kW` : "Standby";
        k("grid").innerHTML = unit(kw1(d.grid_w), "kW");
        k("grid-n").textContent = d.grid_status !== "UP" ? "Down" : d.grid_w > 100 ? "Buying" : d.grid_w < -100 ? "Selling" : "Idle";
        k("car-box").hidden = !cs.length;
        if (cs.length) {
          const state = c => ({ charging: "charging", plugged_in: "plugged in", unplugged: "away" }[c.state]);
          k("car-box").querySelector("h3").textContent = cs.length > 1 ? "Cars" : cs[0].name;
          k("car").innerHTML = evW > 0 ? unit(kw1(evW), "kW") : cs.some(c => c.state === "plugged_in") ? "Plugged in" : "Away";
          k("car-n").textContent = cs.length > 1 ? cs.map(c => `${c.name} ${state(c)}`).join(" · ")
            : cs[0].state === "charging" ? `${kwh(cs[0].session_kwh)} kWh this session` : cs[0].state === "plugged_in" ? "Not charging" : "Not plugged in";
        }
        const fs = window.splitFlows(d);
        const tot = fs.solarHome + fs.battHome + fs.gridHome || 1, pct = v => Math.round(v / tot * 100);
        k("m-solar").style.flexBasis = pct(fs.solarHome) + "%";
        k("m-batt").style.flexBasis = pct(fs.battHome) + "%";
        k("m-grid").style.flexBasis = pct(fs.gridHome) + "%";
        k("mix-t").textContent = `Home power: ${pct(fs.solarHome)}% solar, ${pct(fs.battHome)}% Powerwall, ${pct(fs.gridHome)}% grid`;
      },
    };
  },
});

const RING_C = 2 * Math.PI * 78, RING_TRACK = RING_C * 0.75;  // the gauge is a 270 degree arc
const MODES = { self_consumption: "Self-Powered", autonomous: "Time-Based Control", backup: "Backup-only" };

defineBlock("battery", {
  title: "Powerwalls", w: 4,
  create(body) {
    body.innerHTML = `
      <div class="ring">
        <svg viewBox="-6 -6 180 180" role="img" aria-label="Powerwall charge">
          <defs><linearGradient id="ring-g" x1="0" y1="1" x2="1" y2="0"><stop offset="0" style="stop-color:var(--ring-from)"/><stop offset="1" style="stop-color:var(--ring-to)"/></linearGradient></defs>
          <g transform="rotate(135 84 84)">
            <circle class="track" cx="84" cy="84" r="78" stroke-dasharray="${RING_TRACK.toFixed(1)} ${RING_C.toFixed(1)}"/>
            <circle class="arc" data-k="arc" cx="84" cy="84" r="78" stroke="url(#ring-g)" stroke-dasharray="0 ${RING_C.toFixed(1)}"/>
          </g>
          <g data-k="res" style="display:none"><title>Backup reserve</title><line class="res" x1="153" y1="84" x2="171" y2="84"/></g>
        </svg>
        <div class="mid"><span class="big" data-k="pct">–</span><span data-k="kwh"></span></div>
      </div>
      <dl class="kv">
        <dt>Status</dt><dd data-k="status">–</dd>
        <dt data-k="eta-l">Time left</dt><dd data-k="eta">–</dd>
        <dt>Backup reserve</dt><dd data-k="reserve">–</dd>
        <dt>Mode</dt><dd data-k="mode">–</dd>
        <dt data-k="fw-l" hidden>Firmware</dt><dd data-k="fw" hidden></dd>
      </dl>
      <div class="units" data-k="units"></div>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    return {
      live(d) {
        const b = d.battery || {}, blocks = b.blocks || [];
        const full = blocks.reduce((s, x) => s + x.full_kwh, 0), rem = blocks.reduce((s, x) => s + x.remaining_kwh, 0);
        const pct = d.battery_pct, reserve = b.reserve_pct;
        k("pct").innerHTML = `${Math.round(pct)}<small>%</small>`;
        k("kwh").textContent = full ? `${rem.toFixed(1)} of ${full.toFixed(1)} kWh` : "";
        k("arc").setAttribute("stroke-dasharray", `${(RING_TRACK * Math.max(0, Math.min(100, pct)) / 100).toFixed(1)} ${RING_C.toFixed(1)}`);
        k("res").style.display = reserve != null ? "" : "none";   // tick on the ring at the backup reserve
        if (reserve != null) k("res").setAttribute("transform", `rotate(${(135 + 2.7 * reserve).toFixed(1)} 84 84)`);
        const rate = d.battery_w / 1000;  // + discharging, - charging (kW)
        k("status").textContent = rate < -0.05 ? `Charging at ${kw1(d.battery_w)} kW` : rate > 0.05 ? `Supplying ${kw1(d.battery_w)} kW` : "Standby";
        if (full && rate < -0.05) { k("eta-l").textContent = "Full in"; k("eta").textContent = duration((full - rem) / -rate); }
        else if (full && rate > 0.05) { k("eta-l").textContent = "To reserve in"; k("eta").textContent = duration((rem - full * (reserve || 0) / 100) / rate); }
        else { k("eta-l").textContent = "Time left"; k("eta").textContent = pct >= 99.5 ? "Full" : "–"; }
        k("reserve").textContent = reserve != null ? `${reserve}%` : "–";
        k("mode").textContent = MODES[b.operation] || b.operation || "–";
        k("fw").textContent = b.firmware || ""; k("fw").hidden = k("fw-l").hidden = !b.firmware;
        k("units").innerHTML = blocks.map((x, i) =>
          `<div class="unit"><span>Powerwall ${i + 1}${i === 0 ? " (leader)" : ""}</span><span class="muted">${x.remaining_kwh.toFixed(1)} / ${x.full_kwh.toFixed(1)} kWh</span></div>`).join("");
      },
    };
  },
});

defineBlock("energy", {
  title: "Energy", w: 8,
  create(body) {
    let period = "day", offset = 0, last = null, before = null, seq = 0;
    body.innerHTML = `
      <div class="energy-nav">
        <div class="seg" role="group" aria-label="Period">
          ${["day", "week", "month", "year"].map(p => `<button type="button" data-p="${p}" aria-pressed="${p === period}">${p[0].toUpperCase() + p.slice(1)}</button>`).join("")}
        </div>
        <span class="spacer" style="flex:1"></span>
        <button class="arrow" data-nav="1" aria-label="Earlier">‹</button>
        <span class="label" data-k="label">–</span>
        <button class="arrow" data-nav="-1" aria-label="Later">›</button>
      </div>
      <div class="energy-body">
        <div>
          <canvas role="img" aria-label="Energy by period"></canvas>
          <div class="legend"><span><i style="background:var(--solar)"></i>Solar produced</span><span><i style="background:var(--home)"></i>Home used</span><span><i style="background:var(--grid)"></i>From grid</span></div>
        </div>
        <div class="totals">
          <div class="headline-stat"><div><b data-k="self">–</b><span>Self-powered</span></div><div><b data-k="solar">–</b><span>kWh solar</span></div></div>
          <dl class="kv" data-k="kv"></dl>
          <p class="muted small" data-k="cmp" hidden></p>
          <p class="muted small" data-k="src" hidden>Includes hourly history imported from Tesla.</p>
        </div>
      </div>`;
    const c = $("canvas", body);
    const k = n => body.querySelector(`[data-k="${n}"]`);

    async function load() {
      const mine = ++seq;
      let cur, prev = null;
      try { cur = await getJSON(`/api/energy?period=${period}&offset=${offset}`); } catch (e) { return; }
      if (cur.has_older) { try { prev = await getJSON(`/api/energy?period=${period}&offset=${offset + 1}`); } catch (e) {} }
      if (mine !== seq) return;   // a newer choice was made while this one loaded
      last = cur; before = prev;
      draw();
    }
    function draw() {
      const e = last; if (!e) return;
      k("label").textContent = e.label;
      body.querySelector('[data-nav="-1"]').disabled = offset === 0;
      body.querySelector('[data-nav="1"]').disabled = !e.has_older;
      const t = e.totals;
      k("self").textContent = e.self_powered_pct != null ? `${e.self_powered_pct}%` : "–";
      k("solar").textContent = kwh(t.solar);
      k("cmp").hidden = !compare(e, before);
      k("src").hidden = !e.includes_imported;
      k("src").textContent = e.daily_only ? "Only a daily total was imported for this day (no hourly detail)."
        : "Includes history imported from the Tesla app.";
      const row = (label, v, extra = "") => `<dt>${label}</dt><dd>${kwh(v)} kWh${extra}</dd>`;
      k("kv").innerHTML = row("Home used", t.home) + (t.ev > 0.05 ? row("· car charging", t.ev) : "") +
        row("Solar produced", t.solar) + row("From grid", t.grid_in) + row("To grid", t.grid_out) +
        row("Powerwall charged", t.batt_in) + row("Powerwall supplied", t.batt_out) +
        `<dt>Net grid</dt><dd>${t.grid_out >= t.grid_in ? "Sold" : "Bought"} ${kwh(Math.abs(t.grid_out - t.grid_in))} kWh</dd>`;

      const { g, W, H } = canvas2d(c);
      const bk = e.buckets, pad = { l: 34, r: 6, t: 18, b: 20 };
      const max = Math.max(0.5, ...bk.map(b => Math.max(b.solar, b.home)));
      const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000].find(s => max / s <= 5) || 5000;
      const top = Math.ceil(max / step) * step;
      const y = v => pad.t + (1 - v / top) * (H - pad.t - pad.b);
      g.font = "11px " + FONT; g.fillStyle = css("--faint"); g.strokeStyle = css("--rule"); g.lineWidth = 1;
      for (let v = 0; v <= top + 1e-9; v += step) {
        g.beginPath(); g.moveTo(pad.l, y(v)); g.lineTo(W - pad.r, y(v)); g.stroke();
        g.fillText(v >= 10 ? v.toFixed(0) : String(+v.toFixed(1)), 2, y(v) + 4);
      }
      g.fillText("kWh", 2, 9);
      const n = bk.length, slot = (W - pad.l - pad.r) / n, bw = Math.max(1.5, Math.min(14, slot * 0.36));
      const every = Math.ceil(n / Math.max(1, Math.floor((W - pad.l) / 34)));
      bk.forEach((b, i) => {
        const x0 = pad.l + i * slot + slot / 2;
        g.fillStyle = css("--solar"); g.fillRect(x0 - bw, y(b.solar), bw, y(0) - y(b.solar));
        g.fillStyle = css("--home"); g.fillRect(x0, y(b.home), bw, y(0) - y(b.home));
        if (b.grid_in > 0) { g.fillStyle = css("--grid"); g.fillRect(x0, y(b.grid_in), bw, Math.max(1, y(0) - y(b.grid_in))); }
        if (i % every === 0) { g.fillStyle = css("--faint"); g.textAlign = "center"; g.fillText(b.label, x0, H - 5); g.textAlign = "left"; }
      });
    }
    // "Solar up 12%" against the period before. A period still in progress is compared with the
    // same part of the one before (the first 14 hours of yesterday, the first 9 days of last month).
    function compare(e, prev) {
      if (!prev) return false;
      const n = e.buckets.filter(b => !b.future).length;
      const sum = (bk, key) => bk.slice(0, n).reduce((s, b) => s + (b[key] || 0), 0);
      const parts = [["solar", "Solar"], ["home", "Home use"], ["grid_in", "Grid buying"]].map(p => {
        const a = sum(e.buckets, p[0]), b = sum(prev.buckets, p[0]);
        if (b < 0.5) return "";
        const pct = Math.round((a - b) / b * 100);
        return `${p[1]} ${pct === 0 ? "the same" : `<b>${pct > 0 ? "up" : "down"} ${Math.abs(pct)}%</b>`}`;
      }).filter(Boolean);
      if (!parts.length) return false;
      const whole = n >= e.buckets.length;
      k("cmp").innerHTML = `Against ${whole ? "" : "the same part of "}${esc(prev.label === "Yesterday" ? "yesterday" : prev.label)}: ${parts.join(", ")}.`;
      return true;
    }
    body.addEventListener("click", ev => {
      const p = ev.target.closest("[data-p]"), nav = ev.target.closest("[data-nav]");
      if (p) { period = p.dataset.p; offset = 0; body.querySelectorAll("[data-p]").forEach(b => b.setAttribute("aria-pressed", b === p)); load(); }
      if (nav && !nav.disabled) { offset = Math.max(0, offset + Number(nav.dataset.nav)); load(); }
    });
    load();
    const timer = setInterval(() => offset === 0 && load(), 60000);
    return { resize: draw, destroy: () => clearInterval(timer) };
  },
});

// ---------------------------------------------------------------- time ranges for the charts
const RANGES = [["6h", "6h", 6], ["24h", "24h", 24], ["3d", "3d", 72], ["7d", "7d", 168], ["ytd", "YTD"], ["year", "Year"], ["custom", "Custom"]];
const isoDay = d => `${d.getFullYear()}-${("0" + (d.getMonth() + 1)).slice(-2)}-${("0" + d.getDate()).slice(-2)}`;
const dayStart = s => { const p = s.split("-"); return new Date(+p[0], p[1] - 1, +p[2]).getTime() / 1000; };

// The range buttons on a chart, plus From and To date boxes for Custom. Calls onChange when the choice changes.
function rangeControl(host, onChange) {
  let id = "24h";
  const today = isoDay(new Date()), monthAgo = isoDay(new Date(Date.now() - 30 * 864e5));
  host.className = "range";
  host.innerHTML = `
    <div class="range-row">
      <div class="seg" role="group" aria-label="Time range">${RANGES.map(r => `<button type="button" data-r="${r[0]}" aria-pressed="${r[0] === id}">${r[1]}</button>`).join("")}</div>
      <a class="dl" data-k="csv" download title="Download this range as a spreadsheet (CSV) file" aria-label="Download this range as a CSV file">CSV</a>
    </div>
    <div class="range-dates" hidden>
      <label>From <input type="date" data-d="from" value="${monthAgo}" max="${today}"></label>
      <label>To <input type="date" data-d="to" value="${today}" max="${today}"></label>
    </div>`;
  const dates = $(".range-dates", host), from = $('[data-d="from"]', host), to = $('[data-d="to"]', host);
  host.addEventListener("click", ev => {
    const b = ev.target.closest("[data-r]"); if (!b) return;
    id = b.dataset.r;
    host.querySelectorAll("[data-r]").forEach(q => q.setAttribute("aria-pressed", q === b));
    dates.hidden = id !== "custom";
    onChange();
  });
  host.addEventListener("change", ev => { if (ev.target.closest("[data-d]")) onChange(); });
  return {
    // The chosen range: t0 and t1 in Unix seconds and the address to load. Null while a date box is empty.
    get() {
      const now = Date.now() / 1000, r = RANGES.find(q => q[0] === id);
      if (r[2]) return { t0: now - r[2] * 3600, t1: now, live: true, url: `/api/history?hours=${r[2]}` };
      let t0, t1 = now;
      if (id === "ytd") t0 = new Date(new Date().getFullYear(), 0, 1).getTime() / 1000;
      else if (id === "year") t0 = now - 365 * 86400;
      else {
        if (!from.value || !to.value) return null;
        t0 = Math.min(dayStart(from.value), dayStart(to.value));
        t1 = Math.min(now, Math.max(dayStart(from.value), dayStart(to.value)) + 86400);  // through the end of the To day
        if (t1 <= t0) return null;
      }
      return { t0: t0, t1: t1, live: id !== "custom", url: `/api/history?start=${Math.round(t0)}&end=${Math.round(t1)}` };
    },
  };
}

// Time labels along the bottom: hours for a few days, dates for a few months, month names beyond that.
function timeTicks(g, t0, t1, x, H) {
  const days = (t1 - t0) / 86400, first = new Date(t0 * 1000);
  const put = (d, opts, date) => g.fillText(date ? d.toLocaleDateString([], opts) : d.toLocaleTimeString([], opts), x(d.getTime() / 1000), H - 4);
  g.textAlign = "center";
  if (days <= 8) {
    const tickH = days <= 0.26 ? 1 : days <= 1.01 ? 4 : days <= 3.01 ? 12 : 24;
    for (let i = 0; ; i++) {
      const d = new Date(first.getFullYear(), first.getMonth(), first.getDate(), i * tickH);
      if (d.getTime() / 1000 > t1) break;
      if (d.getTime() / 1000 < t0) continue;
      if (tickH >= 24 || d.getHours() === 0) put(d, { weekday: "short" }, true); else put(d, { hour: "numeric" });
    }
  } else if (days <= 100) {
    const n = days <= 16 ? 2 : days <= 45 ? 7 : 14;
    for (let i = 1; ; i += n) {
      const d = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i);
      if (d.getTime() / 1000 > t1) break;
      put(d, { month: "short", day: "numeric" }, true);
    }
  } else {
    const every = Math.ceil(days / 30 / 13);
    for (let m = 1; ; m += every) {
      const d = new Date(first.getFullYear(), first.getMonth() + m, 1);
      if (d.getTime() / 1000 > t1) break;
      put(d, d.getMonth() === 0 ? { month: "short", year: "numeric" } : { month: "short" }, true);
    }
  }
  g.textAlign = "left";
}

// Seconds between points (a day for the long ranges), and the label for one point in the hover tip.
const rowStep = rows => rows.reduce((m, r, i) => i ? Math.min(m, r.ts - rows[i - 1].ts) : m, Infinity);
function pointLabel(ts, step, span) {
  const d = new Date(ts * 1000);
  if (step >= 86000) return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" }) + " · daily average";
  if (span > 8 * 86400) return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}

// Loads a chart's rows for the chosen range and keeps live ranges fresh. Returns { rows, range } via draw(state).
function rangeLoader(host, draw) {
  const state = { rows: [], range: null, step: 0 };
  let seq = 0;
  const ctl = rangeControl(host, load);
  async function load() {
    const r = ctl.get(), mine = ++seq; if (!r) return;
    let rows; try { rows = await getJSON(r.url); } catch (e) { return; }
    if (mine !== seq) return;   // a newer choice was made while this one loaded
    state.rows = rows; state.range = r; state.step = rows.length > 1 ? rowStep(rows) : 0;
    host.querySelector('[data-k="csv"]').href = `/api/history.csv?start=${Math.round(r.t0)}&end=${Math.round(r.t1)}`;
    draw();
  }
  load();
  const timer = setInterval(() => { if (!state.range || state.range.live) load(); }, 60000);
  state.destroy = () => clearInterval(timer);
  return state;
}

defineBlock("power", {
  title: "Power", w: 8,
  create(body) {
    body.innerHTML = `
      <header class="chart-head">
        <div class="legend">
          <span><i style="background:var(--solar)"></i>Solar</span><span><i style="background:var(--home)"></i>Home</span>
          <span><i style="background:var(--grid)"></i>Grid</span><span data-k="evl" hidden><i style="background:var(--car)"></i>Car</span>
          <span><i style="background:var(--battery)"></i>Powerwall %</span>
        </div>
        <div data-k="range"></div>
      </header>
      <canvas role="img" aria-label="Power over time"></canvas>`;
    const c = $("canvas", body);
    const st = rangeLoader(body.querySelector('[data-k="range"]'), draw);
    function draw() {
      const { g, W, H } = canvas2d(c), rows = st.rows, range = st.range;
      g.font = "11px " + FONT;
      if (!range) return;
      if (!rows.length) { g.fillStyle = css("--muted"); g.fillText("No readings in this range.", 8, 24); return; }
      const hasEv = rows.some(r => r.ev_w > 50);
      body.querySelector('[data-k="evl"]').hidden = !hasEv;
      const pad = { l: 34, r: 34, t: 18, b: 20 }, t0 = range.t0, t1 = range.t1, span = t1 - t0;
      const maxW = Math.max(1000, ...rows.map(r => Math.max(r.solar_w, r.home_w, Math.abs(r.grid_w))));
      const minW = Math.min(0, ...rows.map(r => r.grid_w));
      const x = t => pad.l + (t - t0) / span * (W - pad.l - pad.r);
      const y = w => pad.t + (maxW - w) / (maxW - minW) * (H - pad.t - pad.b);
      const yp = p => pad.t + (100 - p) / 100 * (H - pad.t - pad.b);
      g.strokeStyle = css("--rule"); g.fillStyle = css("--faint"); g.lineWidth = 1;
      const step = maxW > 12000 ? 4000 : maxW > 6000 ? 2000 : 1000;
      for (let w = Math.ceil(minW / step) * step; w <= maxW; w += step) {
        g.beginPath(); g.moveTo(pad.l, y(w)); g.lineTo(W - pad.r, y(w)); g.stroke();
        g.fillText(`${w / 1000}`, 2, y(w) + 4);
      }
      g.fillText("kW", 2, 9);
      timeTicks(g, t0, t1, x, H);
      const gapMax = Math.max(900, span / 150, st.step * 2.5);  // leave a break where readings are missing
      const line = (key, color, scale, width) => {
        g.strokeStyle = color; g.lineWidth = width; g.beginPath();
        let prev = null;
        rows.forEach(r => {
          if (r[key] == null) return;
          if (prev !== null && r.ts - prev <= gapMax) g.lineTo(x(r.ts), scale(r[key])); else g.moveTo(x(r.ts), scale(r[key]));
          prev = r.ts;
        });
        g.stroke();
      };
      g.fillStyle = css("--solar") + "30"; g.beginPath(); g.moveTo(x(rows[0].ts), y(0));
      rows.forEach(r => g.lineTo(x(r.ts), y(r.solar_w))); g.lineTo(x(rows[rows.length - 1].ts), y(0)); g.fill();
      line("solar_w", css("--solar"), y, 2);
      line("home_w", css("--home"), y, 2);
      line("grid_w", css("--grid"), y, 1.5);
      if (hasEv) line("ev_w", css("--car"), y, 1.5);
      line("battery_pct", css("--battery"), yp, 1.5);
      g.fillStyle = css("--battery"); g.fillText("100%", W - pad.r + 3, yp(100) + 4); g.fillText("0%", W - pad.r + 3, yp(0));
    }
    return { resize: draw, destroy: st.destroy };
  },
});

defineBlock("car", {
  title: "Car charging", w: 4,
  create(body) {
    body.innerHTML = `<div data-k="list"></div><dl class="kv" data-k="today" style="margin-top:.75rem"></dl>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    const row = (a, b) => `<dt>${a}</dt><dd>${b}</dd>`;
    return {
      live(d) {
        const cs = chargersOf(d);
        if (!cs.length) {
          k("list").innerHTML = `<p class="car-state idle">No chargers set up</p><p class="muted">Add your Wall Connector addresses to WC_HOST in .env.</p>`;
          k("today").innerHTML = ""; return;
        }
        k("list").innerHTML = cs.map(c => {
          if (!c.available) return `<div class="charger"><h3>${esc(c.name)}</h3><p class="car-state idle">No data</p><p class="muted">Not responding: ${esc(c.error || "unknown")}</p></div>`;
          const label = { charging: `Charging · ${kw1(c.power_w)} kW`, plugged_in: "Plugged in", unplugged: "Not plugged in" }[c.state];
          const note = c.state === "plugged_in" ? "Connected, not drawing power (scheduled or full)." : c.state === "unplugged" ? "" : `${c.current_a} A at ${Math.round(c.grid_v)} V`;
          return `<div class="charger"><h3>${esc(c.name)}</h3>
            <p class="car-state${c.state === "unplugged" ? " idle" : ""}">${label}</p>${note ? `<p class="muted note">${note}</p>` : ""}
            <dl class="kv">${
              (c.state !== "unplugged" ? row("This session", `${kwh(c.session_kwh)} kWh`) + row("Session time", duration(c.session_s / 3600)) : "") +
              (c.lifetime_kwh ? row("Lifetime", `${c.lifetime_kwh.toLocaleString()} kWh`) : "") +
              (c.handle_temp_c != null ? row("Handle temperature", `${Math.round(c.handle_temp_c * 9 / 5 + 32)}°F`) : "") +
              (c.alerts && c.alerts.length ? row("Charger alerts", esc(c.alerts.join(", "))) : "")}</dl></div>`;
        }).join("");
        k("today").innerHTML = data.today ? row(cs.length > 1 ? "All cars charged today" : "Charged today", `${kwh(data.today.totals.ev)} kWh`) : "";
      },
    };
  },
});

defineBlock("grid", {
  title: "Grid", w: 4,
  create(body) {
    body.innerHTML = `<p class="grid-state" data-k="state">–</p><dl class="kv" data-k="kv"></dl>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    const render = () => {
      const d = data.live; if (!d) return;
      const up = d.grid_status === "UP", ev = chargersOf(d).find(c => c.available && c.grid_v) || {};
      k("state").textContent = up ? "Connected" : "Outage";
      k("state").className = "grid-state" + (up ? "" : " down");
      const row = (a, b) => `<dt>${a}</dt><dd>${b}</dd>`;
      const t = data.today && data.today.totals;
      k("kv").innerHTML =
        row("Right now", d.grid_w > 100 ? `Buying ${kw1(d.grid_w)} kW` : d.grid_w < -100 ? `Selling ${kw1(d.grid_w)} kW` : "Idle") +
        (t ? row("Bought today", `${kwh(t.grid_in)} kWh`) + row("Sold today", `${kwh(t.grid_out)} kWh`) : "") +
        (ev.grid_v ? row("Voltage", `${Math.round(ev.grid_v)} V`) + row("Frequency", `${ev.grid_hz.toFixed(2)} Hz`) : "");
    };
    return { live: render, today: render };
  },
});

defineBlock("strings", {
  title: "Solar strings", w: 8,
  create(body) {
    body.innerHTML = `<p class="total" data-k="total">&nbsp;</p><div data-k="rows"><p class="empty">Loading string data…</p></div>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    function draw() {
      const d = data.strings; if (!d) return;
      if (!d.groups || !d.groups.length) { k("rows").innerHTML = '<p class="empty">String rows appear once the panels have produced.</p>'; return; }
      const checks = d.groups.filter(g => g.status === "check").length;
      k("total").textContent = `${kw1(d.total_w)} kW now · ${kwh(d.today_kwh)} kWh today` + (checks ? ` · ${checks} not producing` : "");
      let html = "";
      for (const unit of d.units) {
        if (d.units.length > 1) html += `<h3>Powerwall ${unit}</h3>`;
        for (const g of d.groups.filter(g => g.unit === unit)) {
          const note = g.status === "check" ? "Not producing" : g.inputs.length > 1 ? "Inputs in parallel" : "";
          html += `<div class="srow ${g.status}"><div class="name">${esc(g.label)}<small>${note || "&nbsp;"}</small></div>
            <canvas data-id="${esc(g.id)}" role="img" aria-label="String ${esc(g.label)} power today"></canvas>
            <div class="now">${(g.power_w / 1000).toFixed(2)}<small>kW</small></div>
            <div class="va">${g.voltage} V · ${g.current} A</div>
            <div class="today"><b>${kwh(g.today_kwh)}</b> kWh today</div></div>`;
        }
      }
      k("rows").innerHTML = html;
      const peak = Math.max(500, ...[].concat(...d.groups.map(g => g.spark.map(p => p[1]))), ...d.groups.map(g => g.power_w));
      const span = d.day_end - d.day_start;
      for (const cv of body.querySelectorAll("canvas")) {
        const grp = d.groups.find(g => g.id === cv.dataset.id), pts = grp.spark;
        const { g, W, H } = canvas2d(cv);
        g.fillStyle = css("--rule"); g.fillRect(0, H - 1, W, 1);
        if (!pts.length) continue;
        const px = t => (t - d.day_start) / span * W, py = w => H - 1 - w / peak * (H - 3);
        const color = grp.status === "check" ? css("--alert") : css("--solar");
        g.beginPath(); g.moveTo(px(pts[0][0]), H - 1); pts.forEach(p => g.lineTo(px(p[0]), py(p[1])));
        g.lineTo(px(pts[pts.length - 1][0]), H - 1); g.closePath(); g.fillStyle = color + "33"; g.fill();
        g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(px(p[0]), py(p[1])) : g.moveTo(px(p[0]), py(p[1])));
        g.strokeStyle = color; g.lineWidth = 1.5; g.stroke();
      }
    }
    return { strings: draw, resize: draw };
  },
});

const SEV = { critical: "Critical", warning: "Warning", info: "Notice" };
const when = ts => {
  const d = new Date(ts * 1000), today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

defineBlock("alerts", {
  title: "Alerts", w: 4,
  create(body) {
    body.innerHTML = `<div data-k="active"></div><h3 class="alerts-h">Recent</h3><ul class="alert-log" data-k="log"></ul><p class="muted small" data-k="notify"></p>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    async function load() {
      let a; try { a = await getJSON("/api/alerts"); } catch (e) { return; }
      k("active").innerHTML = a.active.length
        ? a.active.map(x => `<div class="alert ${x.severity}"><b>${esc(x.title)}</b><span>${esc(x.detail || "")}</span><small>Since ${when(x.started)}</small></div>`).join("")
        : `<p class="all-clear">All clear</p>`;
      const past = a.recent.filter(x => x.ended);
      k("log").innerHTML = past.length
        ? past.slice(0, 12).map(x => `<li><span class="dot ${x.severity}"></span><span>${esc(x.title)}</span><small>${when(x.started)} · ${duration((x.ended - x.started) / 3600)}</small></li>`).join("")
        : `<li class="muted">Nothing yet.</li>`;
      k("notify").textContent = a.notify ? "Phone notifications are on (ntfy)." : "Phone notifications are off. Set NTFY_TOPIC in .env to turn them on.";
    }
    load();
    const timer = setInterval(load, 20000);
    let shown = -1;  // reload the log as soon as the number of open alerts changes
    return { live: d => { const n = (d.alerts || []).length; if (n !== shown) { shown = n; load(); } }, destroy: () => clearInterval(timer) };
  },
});

function renderBanner(d) {
  const list = (d && d.alerts) || [], b = $("#banner");
  b.hidden = !list.length;
  if (!list.length) return;
  const worst = list.some(x => x.severity === "critical") ? "critical" : list.some(x => x.severity === "warning") ? "warning" : "info";
  b.className = `banner glass ${worst}`;
  b.innerHTML = list.map(x => `<span><b>${esc(x.title)}</b> ${esc(x.detail || "")}</span>`).join("");
}

// ---------------------------------------------------------------- stat tiles
// A small card with one big number. fn(live, todayTotals, today) returns [number, unit, line under it].
function defineTile(id, title, key, fn) {
  defineBlock(id, {
    title: title, w: 3, kind: "tile", key: key,
    create(body) {
      body.innerHTML = `<div class="tile-num">–</div><p class="tile-sub">&nbsp;</p>`;
      const render = () => {
        if (!data.live) return;
        const r = fn(data.live, data.today && data.today.totals, data.today);
        $(".tile-num", body).innerHTML = esc(r[0]) + (r[1] ? `<small>${r[1]}</small>` : "");
        $(".tile-sub", body).textContent = r[2] || "\u00a0";
      };
      return { live: render, today: render };
    },
  });
}
const battKwh = d => {
  const blocks = (d.battery && d.battery.blocks) || [];
  return { full: blocks.reduce((s, x) => s + x.full_kwh, 0), rem: blocks.reduce((s, x) => s + x.remaining_kwh, 0) };
};
const gridNow = d => d.grid_status !== "UP" ? "Down" : d.grid_w > 100 ? "Buying" : d.grid_w < -100 ? "Selling" : "Idle";

defineTile("t-solar-now", "Solar now", "--solar", d => [kw1(d.solar_w), "kW", d.solar_w > 50 ? "Producing" : "Not producing"]);
defineTile("t-solar-today", "Solar today", "--solar", (d, t, e) => [t ? kwh(t.solar) : "–", "kWh",
  e && e.solar_self_use_pct != null ? `${e.solar_self_use_pct}% used here, the rest sold` : "Produced today"]);
defineTile("t-self", "Self-powered today", "--battery", (d, t, e) => [e && e.self_powered_pct != null ? e.self_powered_pct : "–", "%", "Of today's use, from solar and Powerwall"]);
defineTile("t-sold", "Sold today", "--grid", (d, t) => [t ? kwh(t.grid_out) : "–", "kWh", "Sent to the grid"]);
defineTile("t-bought", "Bought today", "--grid", (d, t) => [t ? kwh(t.grid_in) : "–", "kWh", "Taken from the grid"]);
defineTile("t-net", "Net grid today", "--grid", (d, t) => [t ? kwh(Math.abs(t.grid_out - t.grid_in)) : "–", "kWh", t ? (t.grid_out >= t.grid_in ? "Sold more than bought" : "Bought more than sold") : ""]);
defineTile("t-grid-now", "Grid now", "--grid", d => [kw1(d.grid_w), "kW", gridNow(d)]);
defineTile("t-home-now", "Home now", "--home", d => { const ev = evPower(d); return [kw1(d.home_w - ev), "kW", ev > 0 ? `Plus ${kw1(ev)} kW to the car` : "Using now"]; });
defineTile("t-home-today", "Home today", "--home", (d, t) => [t ? kwh(t.home) : "–", "kWh", t && t.ev > 0.05 ? `Including ${kwh(t.ev)} kWh for the car` : "Used today"]);
defineTile("t-stored", "Stored", "--battery", d => { const b = battKwh(d); return [b.full ? b.rem.toFixed(1) : "–", "kWh", b.full ? `Of ${b.full.toFixed(1)} kWh` : ""]; });
defineTile("t-batt-in", "Charged today", "--battery", (d, t) => [t ? kwh(t.batt_in) : "–", "kWh", "Into the Powerwalls"]);
defineTile("t-batt-out", "Supplied today", "--battery", (d, t) => [t ? kwh(t.batt_out) : "–", "kWh", "Out of the Powerwalls"]);
defineTile("t-reserve", "Backup reserve", "--battery", d => { const b = d.battery || {}; return [b.reserve_pct != null ? b.reserve_pct : "–", "%", MODES[b.operation] || b.operation || ""]; });
defineTile("t-car-now", "Charging now", "--car", d => {
  const ev = evPower(d), cs = chargersOf(d).filter(c => c.available);
  return [kw1(ev), "kW", ev > 0 ? "Charging" : cs.some(c => c.state === "plugged_in") ? "Plugged in, not charging" : "Not plugged in"];
});
defineTile("t-car-today", "Charged today", "--car", (d, t) => [t ? kwh(t.ev) : "–", "kWh", "Into the car"]);

// ---------------------------------------------------------------- where solar is going
defineBlock("solar-use", {
  title: "Where solar is going", w: 4,
  create(body) {
    body.innerHTML = `
      <p class="car-state" data-k="state">–</p>
      <div class="bar" style="margin:14px 0 16px"><span data-k="b-home" style="background:var(--home)"></span><span data-k="b-batt" style="background:var(--battery)"></span><span data-k="b-grid" style="background:var(--grid)"></span></div>
      <dl class="kv" data-k="kv"></dl>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    return {
      live(d) {
        const f = window.splitFlows(d), tot = f.solarHome + f.solarBatt + f.solarGrid, on = d.solar_w > 50;
        const pct = v => tot ? Math.round(v / tot * 100) : 0;
        k("state").textContent = on ? `${kw1(d.solar_w)} kW` : "Not producing";
        k("state").className = "car-state" + (on ? "" : " idle");
        k("b-home").style.flexBasis = pct(f.solarHome) + "%";
        k("b-batt").style.flexBasis = pct(f.solarBatt) + "%";
        k("b-grid").style.flexBasis = pct(f.solarGrid) + "%";
        const row = (a, w) => `<dt>${a}</dt><dd>${kw1(w)} kW${on ? ` · ${pct(w)}%` : ""}</dd>`;
        k("kv").innerHTML = row("To the house", f.solarHome) + row("To the Powerwalls", f.solarBatt) + row("To the grid", f.solarGrid);
      },
    };
  },
});

// ---------------------------------------------------------------- one-measure charts over time
// lines: [{ key, name, color }] read from /api/history. o.pct: 0-100% scale; o.reserve: mark the backup reserve.
function defineTrend(id, title, lines, o) {
  o = o || {};
  defineBlock(id, {
    title: title, w: 8, kind: "trend",
    create(body) {
      let hover = null, geo = null;
      body.innerHTML = `
        <header class="chart-head">
          <div class="legend">${lines.map(l => `<span><i style="background:var(${l.color})"></i>${l.name}</span>`).join("")}</div>
          <div data-k="range"></div>
        </header>
        <div class="chart-wrap"><canvas role="img" aria-label="${title}"></canvas><div class="tip" hidden></div></div>`;
      const c = $("canvas", body), tip = $(".tip", body);
      const fmt = v => v == null ? "–" : o.pct ? `${Math.round(v)}%` : `${(v / 1000).toFixed(1)} kW`;
      const st = rangeLoader(body.querySelector('[data-k="range"]'), () => { hover = null; tip.hidden = true; draw(); });
      function draw() {
        const { g, W, H } = canvas2d(c), rows = st.rows, range = st.range;
        g.font = "11px " + FONT; geo = null;
        if (!range) return;
        if (!rows.length) { g.fillStyle = css("--muted"); g.fillText("No readings in this range.", 8, 24); return; }
        const pad = { l: 36, r: 8, t: 18, b: 20 }, t0 = range.t0, t1 = range.t1, span = t1 - t0;
        let hi = o.pct ? 100 : 1000, lo = 0;
        if (!o.pct) rows.forEach(r => lines.forEach(l => { const v = r[l.key] || 0; if (v > hi) hi = v; if (v < lo) lo = v; }));
        const step = o.pct ? 25 : [500, 1000, 2000, 4000, 5000, 10000].find(s => (hi - lo) / s <= 6) || 20000;
        if (!o.pct) { hi = Math.ceil(hi / step) * step; lo = Math.floor(lo / step) * step; }
        const x = t => pad.l + (t - t0) / span * (W - pad.l - pad.r);
        const y = v => pad.t + (hi - v) / (hi - lo) * (H - pad.t - pad.b);
        geo = { x: x, t0: t0, span: span, W: W, pad: pad };
        g.strokeStyle = css("--rule"); g.fillStyle = css("--faint"); g.lineWidth = 1;
        for (let v = lo; v <= hi + 1e-6; v += step) {
          g.beginPath(); g.moveTo(pad.l, y(v)); g.lineTo(W - pad.r, y(v)); g.stroke();
          g.fillText(o.pct ? `${v}%` : String(+(v / 1000).toFixed(1)), 2, y(v) + 4);
        }
        if (!o.pct) g.fillText("kW", 2, 9);
        if (lo < 0) { g.strokeStyle = css("--faint"); g.beginPath(); g.moveTo(pad.l, y(0)); g.lineTo(W - pad.r, y(0)); g.stroke(); }
        timeTicks(g, t0, t1, x, H);
        const gapMax = Math.max(900, span / 150, st.step * 2.5);  // leave a break where readings are missing
        lines.forEach((l, i) => {
          const color = css(l.color), pts = rows.filter(r => r[l.key] != null);
          if (!pts.length) return;
          // each unbroken run of points: a soft fill under the main line, then the line itself
          let run = [];
          const flush = () => {
            if (i === 0 && run.length > 1) {
              g.fillStyle = color + "2E"; g.beginPath(); g.moveTo(x(run[0].ts), y(0));
              run.forEach(r => g.lineTo(x(r.ts), y(r[l.key])));
              g.lineTo(x(run[run.length - 1].ts), y(0)); g.fill();
            }
            g.strokeStyle = color; g.lineWidth = 2; g.lineJoin = "round"; g.beginPath();
            run.forEach((r, n) => n ? g.lineTo(x(r.ts), y(r[l.key])) : g.moveTo(x(r.ts), y(r[l.key])));
            g.stroke();
            if (run.length === 1) { g.fillStyle = color; g.beginPath(); g.arc(x(run[0].ts), y(run[0][l.key]), 1.5, 0, Math.PI * 2); g.fill(); }
            run = [];
          };
          pts.forEach((r, n) => { if (n && r.ts - pts[n - 1].ts > gapMax) flush(); run.push(r); });
          flush();
        });
        const res = o.reserve && data.live && data.live.battery ? data.live.battery.reserve_pct : null;
        if (typeof res === "number" && g.setLineDash) {
          g.strokeStyle = css("--faint"); g.lineWidth = 1; g.setLineDash([4, 4]);
          g.beginPath(); g.moveTo(pad.l, y(res)); g.lineTo(W - pad.r, y(res)); g.stroke(); g.setLineDash([]);
          g.fillStyle = css("--faint"); g.textAlign = "right"; g.fillText(`Backup reserve ${res}%`, W - pad.r - 2, y(res) - 5); g.textAlign = "left";
        }
        if (hover) {
          g.strokeStyle = css("--faint"); g.lineWidth = 1;
          if (g.setLineDash) g.setLineDash([3, 3]);
          g.beginPath(); g.moveTo(x(hover.ts), pad.t); g.lineTo(x(hover.ts), H - pad.b); g.stroke();
          if (g.setLineDash) g.setLineDash([]);
          lines.forEach(l => { if (hover[l.key] == null) return; g.fillStyle = css(l.color); g.beginPath(); g.arc(x(hover.ts), y(hover[l.key]), 3.5, 0, Math.PI * 2); g.fill(); });
        }
      }
      // Point at the chart (mouse or finger) to read the values at that time.
      function point(clientX) {
        const rows = st.rows;
        if (!geo || !rows.length) return;
        const r = c.getBoundingClientRect();
        const t = geo.t0 + (clientX - r.left - geo.pad.l) / (geo.W - geo.pad.l - geo.pad.r) * geo.span;
        let best = rows[0];
        rows.forEach(row => { if (Math.abs(row.ts - t) < Math.abs(best.ts - t)) best = row; });
        hover = best; draw();
        tip.innerHTML = `<b>${pointLabel(best.ts, st.step, geo.span)}</b>` +
          lines.map(l => `<span><i style="background:var(${l.color})"></i>${l.tip || l.name} ${fmt(best[l.key])}</span>`).join("<br>") +
          (best.imported ? "<br><span>From the Tesla app export</span>" : "");
        tip.hidden = false;
        const px = geo.x(best.ts);
        tip.style.top = "18px"; tip.style.left = "auto"; tip.style.right = "auto";
        if (px > geo.W / 2) tip.style.right = (geo.W - px + 12) + "px"; else tip.style.left = (px + 12) + "px";
      }
      const clear = () => { hover = null; tip.hidden = true; draw(); };
      c.addEventListener("mousemove", ev => point(ev.clientX));
      c.addEventListener("mouseleave", clear);
      c.addEventListener("touchstart", ev => point(ev.touches[0].clientX), { passive: true });
      c.addEventListener("touchmove", ev => point(ev.touches[0].clientX), { passive: true });
      c.addEventListener("touchend", clear);
      return { resize: draw, destroy: st.destroy };
    },
  });
}
defineTrend("trend-solar", "Solar power", [{ key: "solar_w", name: "Solar", color: "--solar" }]);
defineTrend("trend-home", "Home power", [{ key: "home_w", name: "Home, car charging included", tip: "Home", color: "--home" }, { key: "ev_w", name: "Car", color: "--car" }]);
defineTrend("trend-grid", "Grid power", [{ key: "grid_w", name: "Grid: above zero is buying, below is selling", tip: "Grid", color: "--grid" }]);
defineTrend("trend-batt", "Charge level", [{ key: "battery_pct", name: "Powerwall charge", tip: "Charge", color: "--battery" }], { pct: true, reserve: true });
defineTrend("trend-battw", "Powerwall power", [{ key: "battery_w", name: "Powerwall: above zero is supplying, below is charging", tip: "Powerwall", color: "--battery" }]);
defineTrend("trend-car", "Car charging power", [{ key: "ev_w", name: "Car", color: "--car" }]);

// ---------------------------------------------------------------- battery health
// Things the Tesla app doesn't show: each Powerwall's real capacity against its rating,
// how that changes over time, and how much of the energy put in comes back out.
defineBlock("battery-health", {
  title: "Battery health", w: 4,
  create(body) {
    body.innerHTML = `<div data-k="units"><p class="empty">Waiting for the Powerwalls…</p></div><dl class="kv" data-k="kv" style="margin-top:14px"></dl><p class="muted small" data-k="note"></p>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    let health = null, year = null;
    const day = ts => new Date(ts * 1000).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
    function draw() {
      const d = data.live, blocks = (d && d.battery && d.battery.blocks) || [];
      if (!blocks.length) return;
      const rated = (health && health.rated_kwh) || 13.5;
      k("units").innerHTML = blocks.map((b, i) => {
        const pct = Math.round(b.full_kwh / rated * 100);
        return `<div class="health"><div class="unit"><span>Powerwall ${i + 1}</span><span><b>${b.full_kwh.toFixed(1)} kWh</b> · ${pct}% of rated</span></div>
          <div class="bar"><span style="flex-basis:${Math.min(100, pct)}%;background:var(--battery)"></span></div></div>`;
      }).join("");
      let rows = `<dt>Rated capacity</dt><dd>${rated} kWh each</dd>`;
      const t = year && year.totals;
      if (t && t.batt_in > 20) rows += `<dt>Round-trip efficiency, ${esc(year.label)}</dt><dd>${Math.round(t.batt_out / t.batt_in * 100)}%</dd>`;
      const units = (health && health.units) || [];
      if (units.length) {
        const first = units.reduce((s, u) => s + u.first.full_kwh, 0), latest = units.reduce((s, u) => s + u.latest.full_kwh, 0);
        const since = Math.min.apply(null, units.map(u => u.first.day)), diff = latest - first;
        rows += `<dt>Since ${day(since)}</dt><dd>${Math.abs(diff) < 0.05 ? "No change" : `${diff > 0 ? "+" : "−"}${Math.abs(diff).toFixed(1)} kWh`}</dd>`;
      }
      k("kv").innerHTML = rows;
      k("note").textContent = "Capacity is what the Powerwalls report as a full pack. It moves a little with temperature, so watch the trend over months, not days.";
    }
    async function load() {
      try { health = await getJSON("/api/battery/health"); } catch (e) {}
      try { year = await getJSON("/api/energy?period=year&offset=0"); } catch (e) {}
      draw();
    }
    load();
    const timer = setInterval(load, 30 * 60000);
    return { live: draw, destroy: () => clearInterval(timer) };
  },
});

// ---------------------------------------------------------------- outage log
defineBlock("outages", {
  title: "Grid outages", w: 12,
  create(body) {
    body.innerHTML = `<p class="grid-state" data-k="state">–</p><p class="muted" data-k="sub" style="margin:0 0 10px"></p><ul class="alert-log" data-k="list"></ul>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    async function load() {
      let o; try { o = await getJSON("/api/outages"); } catch (e) { return; }
      const since = o.since ? new Date(o.since * 1000).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) : "";
      k("state").textContent = o.count ? `${o.count} outage${o.count === 1 ? "" : "s"} · ${duration(o.total_seconds / 3600)} in total` : "No outages recorded";
      k("sub").textContent = since ? `Since this server started recording on ${since}.` : "";
      k("list").innerHTML = o.outages.slice(0, 20).map(x =>
        `<li><span class="dot critical"></span><span>${new Date(x.start * 1000).toLocaleString([], { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}</span>
         <small>${x.end ? `Lasted ${x.seconds < 90 ? x.seconds + " s" : duration(x.seconds / 3600)}` : "Still out"}</small></li>`).join("");
    }
    load();
    const timer = setInterval(load, 60000);
    return { destroy: () => clearInterval(timer) };
  },
});

// ---------------------------------------------------------------- menu views
// Each menu item is a page of blocks: [block id, width out of 12]. Overview is not listed:
// it shows the saved layout that Customize edits.
const VIEWS = {
  solar: [["t-solar-now", 3], ["t-solar-today", 3], ["t-self", 3], ["t-sold", 3], ["trend-solar", 8], ["solar-use", 4], ["strings", 12]],
  powerwall: [["battery", 4], ["trend-batt", 8], ["t-stored", 3], ["t-batt-in", 3], ["t-batt-out", 3], ["t-reserve", 3], ["battery-health", 4], ["trend-battw", 8]],
  home: [["t-home-now", 3], ["t-home-today", 3], ["t-self", 3], ["t-bought", 3], ["trend-home", 8], ["now", 4]],
  grid: [["t-grid-now", 3], ["t-bought", 3], ["t-sold", 3], ["t-net", 3], ["trend-grid", 8], ["grid", 4], ["outages", 12]],
  car: [["t-car-now", 6], ["t-car-today", 6], ["car", 4], ["trend-car", 8]],
  history: [["energy", 12], ["power", 12]],
  alerts: [["alerts", 12]],
};
let view = "overview";

function setView(v) {
  view = VIEWS[v] ? v : "overview";
  if (document.body.classList.contains("editing")) setEditing(false);
  $("#edit-btn").hidden = view !== "overview";
  Array.prototype.forEach.call(document.querySelectorAll(".rail [data-view]"), a => {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  renderLayout();
  renderHeader();
  window.scrollTo(0, 0);
}

function updateRail(d) {
  $('.rail [data-view="car"]').hidden = !chargersOf(d).length;
  const n = (d.alerts || []).length, badge = $("#alert-badge");
  badge.hidden = !n; badge.textContent = n;
}

// The big sentence at the top of each page. **Double asterisks** mark the strong words.
function viewHeadline(d, e) {
  const t = e && e.totals, ev = evPower(d), pct = Math.round(d.battery_pct);
  if (view === "solar")
    return (d.solar_w > 50 ? `**Solar is** making ${kw1(d.solar_w)} kW.` : "**Solar is** resting.") + (t ? ` **Today:** ${kwh(t.solar)} kWh.` : "");
  if (view === "powerwall")
    return `**Powerwalls are** at ${pct}%` + (d.battery_w < -50 ? ` and charging at ${kw1(d.battery_w)} kW.` : d.battery_w > 50 ? ` and supplying ${kw1(d.battery_w)} kW.` : " and standing by.");
  if (view === "home") {
    const f = window.splitFlows(d);
    const src = [["solar", f.solarHome], ["the Powerwalls", f.battHome], ["the grid", f.gridHome]].sort((a, b) => b[1] - a[1])[0];
    return `**The house is** using ${kw1(d.home_w - ev)} kW` + (src[1] > 0 ? `, mostly from ${src[0]}.` : ".") + (ev > 0 ? ` **The car is** taking ${kw1(ev)} kW.` : "");
  }
  if (view === "grid") {
    if (d.grid_status !== "UP") return "**The grid is down.** The Powerwalls are carrying the house.";
    return "**The grid is** connected." + (d.grid_w > 100 ? ` **Buying** ${kw1(d.grid_w)} kW.` : d.grid_w < -100 ? ` **Selling** ${kw1(d.grid_w)} kW.` : " Nothing is moving either way.");
  }
  if (view === "car") {
    const cs = chargersOf(d).filter(c => c.available && c.state === "charging");
    if (cs.length) return cs.map(c => `**${c.name} is** charging at ${kw1(c.power_w)} kW.`).join(" ");
    return chargersOf(d).some(c => c.available && c.state === "plugged_in") ? "**The car is** plugged in, not charging." : "**No car is** charging.";
  }
  if (view === "history")
    return t ? `**Today so far:** ${kwh(t.solar)} kWh of solar, ${kwh(t.home)} kWh used.` + (e.self_powered_pct != null ? ` **Self-powered:** ${e.self_powered_pct}%.` : "") : "**Energy** over time.";
  if (view === "alerts") {
    const n = (d.alerts || []).length;
    return n ? `**${n} alert${n === 1 ? "" : "s"}** need${n === 1 ? "s" : ""} attention.` : "**All clear.** Nothing needs attention.";
  }
  return headline(d) + ` **Powerwall is** at ${pct}%.`;
}

function renderHeader() {
  const now = new Date();
  $("#today-date").textContent = `${now.toLocaleDateString([], { weekday: "long" })} · ${now.toLocaleDateString([], { month: "short", day: "numeric" })}`;
  const d = data.live; if (!d) return;
  $("#headline").innerHTML = esc(viewHeadline(d, data.today)).split(/(\*\*[^*]+\*\*)/).filter(Boolean)
    .map(p => p.indexOf("**") === 0 ? `<strong>${p.slice(2, -2)}</strong>` : p).join("");
  const grid = d.grid_status !== "UP" ? "down" : d.grid_w > 100 ? `buying ${kw1(d.grid_w)} kW` : d.grid_w < -100 ? `selling ${kw1(d.grid_w)} kW` : "idle";
  $("#meta").innerHTML = [`Solar <b>${kw1(d.solar_w)} kW</b>`, `Home <b>${kw1(d.home_w)} kW</b>`, `Powerwall <b>${Math.round(d.battery_pct)}%</b>`, `Grid <b>${grid}</b>`]
    .map(x => `<span>${x}</span>`).join("");
}

// ---------------------------------------------------------------- layout
const DEFAULT_LAYOUT = [
  ["flow", 8], ["now", 4], ["energy", 8], ["alerts", 4], ["power", 8], ["battery", 4], ["strings", 8], ["car", 4], ["grid", 4],
].map(([id, w]) => ({ id, w, hidden: false }));
const WIDTHS = [4, 6, 8, 12];
let layout = DEFAULT_LAYOUT.map(b => Object.assign({}, b));

function mergeLayout(saved) {
  if (!Array.isArray(saved)) return DEFAULT_LAYOUT.map(b => Object.assign({}, b));
  const out = saved.filter(b => BLOCKS[b.id]).map(b => ({ id: b.id, w: WIDTHS.includes(b.w) ? b.w : BLOCKS[b.id].w, hidden: !!b.hidden }));
  for (const d of DEFAULT_LAYOUT) if (!out.some(b => b.id === d.id)) out.push(Object.assign({}, d));
  return out;
}

async function saveLayout() {
  try { await getJSON("/api/layout", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(layout) }); }
  catch (e) { $("#status").textContent = `Couldn't save layout: ${e.message}`; }
}

const focusEl = el => { if (el) el.focus(); };
function resizeBlock(id) {
  const inst = instances.get(id);
  if (inst && inst.resize) { clearTimeout(inst._rt); inst._rt = setTimeout(() => inst.resize(), 80); }
}
// ResizeObserver is missing on older iPads (iOS < 13.4): fall back to window resizes.
const ro = window.ResizeObserver
  ? new ResizeObserver(entries => entries.forEach(e => resizeBlock(e.target.dataset.id)))
  : { observe() {}, disconnect() {} };
if (!window.ResizeObserver) window.addEventListener("resize", () => instances.forEach((_v, id) => resizeBlock(id)));

function renderLayout() {
  for (const inst of instances.values()) inst.destroy && inst.destroy();
  instances.clear(); ro.disconnect();
  const dash = $("#dash"); dash.innerHTML = "";
  // Overview shows the saved, customizable layout; every other menu item is a fixed page.
  const list = VIEWS[view] ? VIEWS[view].map(v => ({ id: v[0], w: v[1], hidden: false })) : layout;
  for (const b of list) {
    if (b.hidden) continue;
    const def = BLOCKS[b.id];
    const sec = document.createElement("section");
    sec.className = `block glass ${b.id}` + (def.kind ? " " + def.kind : "") + (b.w <= 3 ? " quarter" : b.w <= 6 ? " half" : "");
    sec.style.setProperty("--w", b.w);
    sec.dataset.id = b.id;
    sec.setAttribute("aria-label", def.title);
    sec.innerHTML = `
      <div class="ctl">
        <button type="button" class="handle" aria-label="Drag to move ${def.title}" title="Drag to move">⠿</button>
        <button type="button" data-act="prev" aria-label="Move ${def.title} earlier" title="Move earlier">◂</button>
        <button type="button" data-act="next" aria-label="Move ${def.title} later" title="Move later">▸</button>
        <button type="button" data-act="width" aria-label="Change width of ${def.title}" title="Width">⇔ ${b.w}/12</button>
        <button type="button" data-act="hide" aria-label="Hide ${def.title}" title="Hide">✕</button>
      </div>
      <h2>${def.key ? `<i class="key" style="background:var(${def.key})"></i>` : ""}${def.title}</h2><div class="body"></div>`;
    dash.appendChild(sec);
    const inst = def.create($(".body", sec)) || {};
    instances.set(b.id, inst);
    ro.observe(sec);
    for (const kind of ["live", "strings", "today"]) if (data[kind] && inst[kind]) inst[kind](data[kind]);
  }
  $("#hidden-list").innerHTML = layout.filter(b => b.hidden)
    .map(b => `<button type="button" class="btn" data-show="${b.id}">+ ${BLOCKS[b.id].title}</button>`).join("");
}

function moveBlock(id, delta) {
  const vis = layout.filter(b => !b.hidden), i = vis.findIndex(b => b.id === id), j = i + delta;
  if (j < 0 || j >= vis.length) return;
  const a = layout.indexOf(vis[i]), c = layout.indexOf(vis[j]);
  [layout[a], layout[c]] = [layout[c], layout[a]];
  renderLayout(); saveLayout();
  focusEl($(`.block[data-id="${id}"] [data-act="${delta < 0 ? "prev" : "next"}"]`));
}

$("#dash").addEventListener("click", ev => {
  const btn = ev.target.closest("[data-act]"); if (!btn) return;
  const id = btn.closest(".block").dataset.id, b = layout.find(x => x.id === id);
  if (btn.dataset.act === "prev") moveBlock(id, -1);
  if (btn.dataset.act === "next") moveBlock(id, 1);
  if (btn.dataset.act === "width") { b.w = WIDTHS[(WIDTHS.indexOf(b.w) + 1) % WIDTHS.length]; renderLayout(); saveLayout(); focusEl($(`.block[data-id="${id}"] [data-act="width"]`)); }
  if (btn.dataset.act === "hide") { b.hidden = true; renderLayout(); saveLayout(); }
});
$("#hidden-list").addEventListener("click", ev => {
  const btn = ev.target.closest("[data-show]"); if (!btn) return;
  layout.find(x => x.id === btn.dataset.show).hidden = false; renderLayout(); saveLayout();
});

// Drag to reorder: pointer events where available (mouse, pen, touch), plain touch
// events on older iPads (iOS < 13), which have no pointer events.
let drag = null;
function startDrag(target) {
  const h = target.closest && target.closest(".handle");
  if (!h || !document.body.classList.contains("editing")) return null;
  drag = { el: h.closest(".block"), id: h.closest(".block").dataset.id };
  drag.el.classList.add("dragging"); document.body.classList.add("dragging-any");
  return h;
}
function moveDrag(x, y) {
  if (!drag) return;
  const hit = document.elementFromPoint(x, y), over = hit && hit.closest(".block");
  if (!over || over === drag.el) return;
  const r = over.getBoundingClientRect();
  const after = y > r.bottom - r.height / 4 || (y > r.top + r.height / 4 && x > r.left + r.width / 2);
  $("#dash").insertBefore(drag.el, after ? over.nextSibling : over);
}
const endDrag = () => {
  if (!drag) return;
  drag.el.classList.remove("dragging"); document.body.classList.remove("dragging-any");
  const order = Array.prototype.map.call(document.querySelectorAll("#dash .block"), s => s.dataset.id);
  layout = order.map(id => layout.find(b => b.id === id)).concat(layout.filter(b => b.hidden));
  drag = null; renderLayout(); saveLayout();
};
const dash = $("#dash");
if (window.PointerEvent) {
  dash.addEventListener("pointerdown", ev => {
    const h = startDrag(ev.target); if (!h) return;
    ev.preventDefault(); h.setPointerCapture(ev.pointerId);
  });
  dash.addEventListener("pointermove", ev => moveDrag(ev.clientX, ev.clientY));
  dash.addEventListener("pointerup", endDrag);
  dash.addEventListener("pointercancel", endDrag);
} else {
  dash.addEventListener("touchstart", ev => { if (startDrag(ev.target)) ev.preventDefault(); }, { passive: false });
  dash.addEventListener("touchmove", ev => {
    if (!drag) return;
    ev.preventDefault();  // keep the page from scrolling while dragging
    moveDrag(ev.touches[0].clientX, ev.touches[0].clientY);
  }, { passive: false });
  dash.addEventListener("touchend", endDrag);
  dash.addEventListener("touchcancel", endDrag);
}

function setEditing(on) {
  document.body.classList.toggle("editing", on);
  $("#edit-btn").hidden = on || view !== "overview"; $("#done-btn").hidden = !on; $("#reset-btn").hidden = !on;
}
// Theme switch (Glass, Calm, Night). The choice is saved in this browser; Glass is the default.
function showTheme() {
  const t = document.documentElement.getAttribute("data-theme") || "glass";
  Array.prototype.forEach.call(document.querySelectorAll("#theme-seg button"), b => b.setAttribute("aria-pressed", b.dataset.themeId === t));
}
$("#theme-seg").addEventListener("click", ev => {
  const b = ev.target.closest("[data-theme-id]"); if (!b) return;
  document.documentElement.setAttribute("data-theme", b.dataset.themeId);
  try { localStorage.setItem("theme", b.dataset.themeId); } catch (e) {}
  showTheme();
  instances.forEach((_v, id) => resizeBlock(id));  // charts re-read the theme colours when they redraw
});
showTheme();
$("#edit-btn").addEventListener("click", () => setEditing(true));
$("#done-btn").addEventListener("click", () => setEditing(false));
$("#reset-btn").addEventListener("click", async () => {
  layout = DEFAULT_LAYOUT.map(b => Object.assign({}, b));
  try { await getJSON("/api/layout", { method: "DELETE" }); } catch (e) {}
  renderLayout();
});

// ---------------------------------------------------------------- start
(async function start() {
  try { layout = mergeLayout(await getJSON("/api/layout")); } catch (e) {}
  setView(location.hash.slice(1));
  window.addEventListener("hashchange", () => setView(location.hash.slice(1)));
  pollLive(); pollStrings(); pollToday();
  setInterval(pollLive, 5000);
  setInterval(pollStrings, 30000);
  setInterval(pollToday, 60000);
})();
})();
