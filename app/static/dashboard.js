// Bushey Powerwall dashboard: data polling, the block registry, and the customizable layout.
(function () {
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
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
    broadcast("live");
  } catch (e) {
    $("#status").textContent = `No data: ${e.message}`;
    $("#status").className = "status bad";
  }
}
async function pollStrings() { try { data.strings = await getJSON("/api/strings"); broadcast("strings"); } catch (e) {} }
async function pollToday() { try { data.today = await getJSON("/api/energy?period=day&offset=0"); broadcast("today"); } catch (e) {} }

function headline(d) {
  if (d.grid_status !== "UP") return "The grid is down. The house is running on the Powerwalls.";
  const cars = chargersOf(d).filter(c => c.available && c.state === "charging").map(c => c.name);
  const car = cars.length === 1 ? ` ${cars[0]} is charging.` : cars.length > 1 ? ` ${cars.join(" and ")} are charging.` : "";
  const solar = d.solar_w > 50, charging = d.battery_w < -50, discharging = d.battery_w > 50;
  const importing = d.grid_w > 100, exporting = d.grid_w < -100;
  let s;
  if (solar && charging && exporting) s = "The sun is covering the house, filling the battery and selling back.";
  else if (solar && charging) s = "The sun is covering the house and charging the battery.";
  else if (solar && exporting) s = "The sun is covering the house and selling the extra.";
  else if (solar && importing) s = "Solar is helping, but the house is pulling from the grid.";
  else if (solar) s = "The house is running on solar.";
  else if (discharging && !importing) s = "The house is running on the Powerwalls.";
  else if (importing) s = "The house is running on the grid.";
  else s = "Everything is quiet.";
  return s + car;
}

// ---------------------------------------------------------------- blocks
const BLOCKS = {};
function defineBlock(id, def) { BLOCKS[id] = Object.assign({ id: id }, def); }

defineBlock("flow", {
  title: "Energy flow", w: 8,
  create(body) {
    body.innerHTML = `<p class="headline">Waiting for the Powerwall…</p><div class="flow-wrap"></div>`;
    const flow = new EnergyFlow($(".flow-wrap", body));
    return { live(d) { $(".headline", body).textContent = headline(d); flow.update(d); } };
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

const MODES = { self_consumption: "Self-Powered", autonomous: "Time-Based Control", backup: "Backup-only" };

defineBlock("battery", {
  title: "Powerwalls", w: 4,
  create(body) {
    body.innerHTML = `
      <div class="batt-top"><span class="big" data-k="pct">–</span><span class="muted" data-k="kwh"></span></div>
      <div class="batt-gauge"><div class="fill" data-k="fill"></div><div class="reserve" data-k="res" title="Backup reserve"></div></div>
      <div class="batt-scale"><span>0%</span><span data-k="res-l"></span><span>100%</span></div>
      <dl class="kv">
        <dt>Status</dt><dd data-k="status">–</dd>
        <dt data-k="eta-l">Time left</dt><dd data-k="eta">–</dd>
        <dt>Backup reserve</dt><dd data-k="reserve">–</dd>
        <dt>Mode</dt><dd data-k="mode">–</dd>
      </dl>
      <div class="units" data-k="units"></div>`;
    const k = n => body.querySelector(`[data-k="${n}"]`);
    return {
      live(d) {
        const b = d.battery || {}, blocks = b.blocks || [];
        const full = blocks.reduce((s, x) => s + x.full_kwh, 0), rem = blocks.reduce((s, x) => s + x.remaining_kwh, 0);
        const pct = d.battery_pct, reserve = b.reserve_pct;
        k("pct").textContent = `${Math.round(pct)}%`;
        k("kwh").textContent = full ? `${rem.toFixed(1)} of ${full.toFixed(1)} kWh` : "";
        k("fill").style.width = `${Math.max(0, Math.min(100, pct))}%`;
        k("res").style.left = reserve != null ? `calc(${reserve}% - 1px)` : "-10px";
        k("res-l").textContent = reserve != null ? `Reserve ${reserve}%` : "";
        const rate = d.battery_w / 1000;  // + discharging, - charging (kW)
        k("status").textContent = rate < -0.05 ? `Charging at ${kw1(d.battery_w)} kW` : rate > 0.05 ? `Supplying ${kw1(d.battery_w)} kW` : "Standby";
        if (full && rate < -0.05) { k("eta-l").textContent = "Full in"; k("eta").textContent = duration((full - rem) / -rate); }
        else if (full && rate > 0.05) { k("eta-l").textContent = "To reserve in"; k("eta").textContent = duration((rem - full * (reserve || 0) / 100) / rate); }
        else { k("eta-l").textContent = "Time left"; k("eta").textContent = pct >= 99.5 ? "Full" : "–"; }
        k("reserve").textContent = reserve != null ? `${reserve}%` : "–";
        k("mode").textContent = MODES[b.operation] || b.operation || "–";
        k("units").innerHTML = blocks.map((x, i) =>
          `<div class="unit"><span>Powerwall ${i + 1}${i === 0 ? " (leader)" : ""}</span><span class="muted">${x.remaining_kwh.toFixed(1)} / ${x.full_kwh.toFixed(1)} kWh</span></div>`).join("");
      },
    };
  },
});

defineBlock("energy", {
  title: "Energy", w: 8,
  create(body) {
    let period = "day", offset = 0, last = null;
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
          <p class="muted small" data-k="src" hidden>Includes hourly history imported from Tesla.</p>
        </div>
      </div>`;
    const c = $("canvas", body);
    const k = n => body.querySelector(`[data-k="${n}"]`);

    async function load() {
      try { last = await getJSON(`/api/energy?period=${period}&offset=${offset}`); } catch (e) { return; }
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
      g.font = "11px Barlow, sans-serif"; g.fillStyle = css("--muted"); g.strokeStyle = css("--rule"); g.lineWidth = 1;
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
        if (i % every === 0) { g.fillStyle = css("--muted"); g.textAlign = "center"; g.fillText(b.label, x0, H - 5); g.textAlign = "left"; }
      });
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

defineBlock("power", {
  title: "Power", w: 8,
  create(body) {
    let hours = 24, rows = [];
    body.innerHTML = `
      <header>
        <div class="legend">
          <span><i style="background:var(--solar)"></i>Solar</span><span><i style="background:var(--home)"></i>Home</span>
          <span><i style="background:var(--grid)"></i>Grid</span><span data-k="evl" hidden><i style="background:var(--car)"></i>Car</span>
          <span><i style="background:var(--battery)"></i>Powerwall %</span>
        </div>
        <div class="seg" role="group" aria-label="Time range">
          ${[[6, "6h"], [24, "24h"], [72, "3d"], [168, "7d"]].map(([h, l]) => `<button type="button" data-h="${h}" aria-pressed="${h === hours}">${l}</button>`).join("")}
        </div>
      </header>
      <canvas role="img" aria-label="Power over time"></canvas>`;
    const c = $("canvas", body);
    async function load() { try { rows = await getJSON(`/api/history?hours=${hours}`); } catch (e) { return; } draw(); }
    function draw() {
      const { g, W, H } = canvas2d(c);
      if (!rows.length) { g.fillStyle = css("--muted"); g.font = "14px Barlow, sans-serif"; g.fillText("History appears after the first few readings.", 8, 24); return; }
      const hasEv = rows.some(r => r.ev_w > 50);
      body.querySelector('[data-k="evl"]').hidden = !hasEv;
      const pad = { l: 34, r: 34, t: 18, b: 20 }, span = hours * 3600, now = Date.now() / 1000, t0 = now - span;
      const maxW = Math.max(1000, ...rows.map(r => Math.max(r.solar_w, r.home_w, Math.abs(r.grid_w))));
      const minW = Math.min(0, ...rows.map(r => r.grid_w));
      const x = t => pad.l + (t - t0) / span * (W - pad.l - pad.r);
      const y = w => pad.t + (maxW - w) / (maxW - minW) * (H - pad.t - pad.b);
      const yp = p => pad.t + (100 - p) / 100 * (H - pad.t - pad.b);
      g.strokeStyle = css("--rule"); g.fillStyle = css("--muted"); g.font = "11px Barlow, sans-serif"; g.lineWidth = 1;
      const step = maxW > 12000 ? 4000 : maxW > 6000 ? 2000 : 1000;
      for (let w = Math.ceil(minW / step) * step; w <= maxW; w += step) {
        g.beginPath(); g.moveTo(pad.l, y(w)); g.lineTo(W - pad.r, y(w)); g.stroke();
        g.fillText(`${w / 1000}`, 2, y(w) + 4);
      }
      g.fillText("kW", 2, 9);
      const tickH = hours <= 6 ? 1 : hours <= 24 ? 4 : hours <= 72 ? 12 : 24;
      const first = Math.ceil(t0 / 3600 / tickH) * tickH * 3600;
      g.textAlign = "center";
      for (let t = first; t <= now; t += tickH * 3600) {
        const d = new Date(t * 1000);
        const lab = tickH >= 24 ? d.toLocaleDateString([], { weekday: "short" }) : tickH >= 12 && d.getHours() === 0 ? d.toLocaleDateString([], { weekday: "short" }) : d.toLocaleTimeString([], { hour: "numeric" });
        g.fillText(lab, x(t), H - 4);
      }
      g.textAlign = "left";
      const line = (key, color, scale, width) => {
        g.strokeStyle = color; g.lineWidth = width; g.beginPath();
        let prev = null;
        rows.forEach(r => {
          const px = x(r.ts), py = scale(r[key]);
          if (prev && r.ts - prev > Math.max(900, span / 150)) g.moveTo(px, py); else if (prev) g.lineTo(px, py); else g.moveTo(px, py);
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
    body.addEventListener("click", ev => {
      const b = ev.target.closest("[data-h]"); if (!b) return;
      hours = Number(b.dataset.h); body.querySelectorAll("[data-h]").forEach(x => x.setAttribute("aria-pressed", x === b)); load();
    });
    load();
    const timer = setInterval(load, 60000);
    return { resize: draw, destroy: () => clearInterval(timer) };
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
  b.className = `banner ${worst}`;
  b.innerHTML = list.map(x => `<span><b>${esc(x.title)}</b> ${esc(x.detail || "")}</span>`).join("");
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
  for (const b of layout) {
    if (b.hidden) continue;
    const def = BLOCKS[b.id];
    const sec = document.createElement("section");
    sec.className = `block ${b.id}` + (b.w <= 6 ? " half" : "");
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
      <h2>${def.title}</h2><div class="body"></div>`;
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
  $("#edit-btn").hidden = on; $("#done-btn").hidden = !on; $("#reset-btn").hidden = !on;
}
// Light/dark switch: an explicit choice is saved; with none, the page follows the device setting.
const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
function isDark() {
  const t = document.documentElement.getAttribute("data-theme");
  return t ? t === "dark" : !!(darkQuery && darkQuery.matches);
}
function showThemeButton() {
  const btn = $("#theme-btn"), dark = isDark(), label = dark ? "Switch to light mode" : "Switch to dark mode";
  btn.textContent = dark ? "☀" : "☾";
  btn.setAttribute("aria-label", label); btn.title = label;
}
function themeChanged() {
  showThemeButton();
  instances.forEach((_v, id) => resizeBlock(id));  // charts re-read the theme colours when they redraw
}
$("#theme-btn").addEventListener("click", () => {
  const next = isDark() ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem("theme", next); } catch (e) {}
  themeChanged();
});
if (darkQuery && darkQuery.addListener) darkQuery.addListener(themeChanged);
showThemeButton();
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
  renderLayout();
  $("#site").textContent = "Bushey Powerwall";
  pollLive(); pollStrings(); pollToday();
  setInterval(pollLive, 5000);
  setInterval(pollStrings, 30000);
  setInterval(pollToday, 60000);
})();
})();
