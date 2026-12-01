// Energy-flow house graphic: an SVG drawing of the home with animated lines showing
// where power is moving between the solar roof, the Powerwalls, the grid, the house and the car.
(function () {
"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";

// How power moves right now, split into source -> destination flows (all in watts, >= 0).
function splitFlows(d) {
  const solar = Math.max(0, d.solar_w), home = Math.max(0, d.home_w);
  const battOut = Math.max(0, d.battery_w), battIn = Math.max(0, -d.battery_w);
  const gridIn = Math.max(0, d.grid_w);
  const f = { solarHome: 0, solarBatt: 0, solarGrid: 0, battHome: 0, battGrid: 0, gridHome: 0, gridBatt: 0 };
  f.solarHome = Math.min(solar, home);
  let solarLeft = solar - f.solarHome;
  f.solarBatt = Math.min(solarLeft, battIn); solarLeft -= f.solarBatt;
  f.gridBatt = Math.max(0, battIn - f.solarBatt);
  f.solarGrid = Math.max(0, solarLeft);
  const homeLeft = home - f.solarHome;
  f.battHome = Math.min(battOut, homeLeft);
  f.battGrid = Math.max(0, battOut - f.battHome);
  f.gridHome = Math.max(0, Math.min(gridIn, homeLeft - f.battHome));
  return f;
}

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

class EnergyFlow {
  constructor(container) {
    this.root = container;
    this.shape = "";
    this.svg = el("svg", { viewBox: "0 86 720 344", class: "flow-svg", role: "img" });
    container.appendChild(this.svg);
    this.build(2, 1);
  }

  build(nBatt, nCars) {
    this.shape = `${nBatt}/${nCars}`;
    const s = this.svg;
    s.innerHTML = "";
    const defs = el("defs", {}, s);
    const sky = el("linearGradient", { id: "flow-ground", x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    // CSS variables only work in style="", not in SVG presentation attributes, on older Safari
    el("stop", { offset: 0, style: "stop-color: var(--flow-ground); stop-opacity: 1" }, sky);
    el("stop", { offset: 1, style: "stop-color: var(--flow-ground); stop-opacity: 0" }, sky);

    // ground
    el("rect", { x: 0, y: 372, width: 720, height: 58, fill: "url(#flow-ground)" }, s);
    el("line", { x1: 10, y1: 372, x2: 710, y2: 372, class: "fl-edge" }, s);

    // utility pole + wire
    el("line", { x1: 62, y1: 372, x2: 62, y2: 150, class: "fl-pole" }, s);
    el("line", { x1: 38, y1: 162, x2: 86, y2: 162, class: "fl-pole" }, s);
    el("line", { x1: 44, y1: 178, x2: 80, y2: 178, class: "fl-pole thin" }, s);

    // house body, roof, solar panels
    el("rect", { x: 190, y: 236, width: 330, height: 136, class: "fl-wall" }, s);
    el("polygon", { points: "172,240 250,148 462,148 538,240", class: "fl-roof" }, s);
    const g = el("g", { class: "fl-panels" }, s);
    const rows = 2, cols = 6;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const y0 = 160 + r * 36, y1 = y0 + 32;
        const lx = t => 250 - (t - 148) * (78 / 92);  // left roof edge x at height t
        const rx = t => 462 + (t - 148) * (76 / 92);
        const xa = y => lx(y) + 14 + c * ((rx(y) - lx(y) - 28) / cols);
        const xb = y => lx(y) + 14 + (c + 1) * ((rx(y) - lx(y) - 28) / cols) - 3;
        el("polygon", { points: `${xa(y0)},${y0} ${xb(y0)},${y0} ${xb(y1)},${y1} ${xa(y1)},${y1}` }, g);
      }
    }
    // window (home) + door
    el("rect", { x: 395, y: 268, width: 70, height: 50, rx: 3, class: "fl-window" }, s);
    el("line", { x1: 430, y1: 268, x2: 430, y2: 318, class: "fl-frame" }, s);
    el("rect", { x: 345, y: 300, width: 34, height: 72, rx: 2, class: "fl-door" }, s);

    // garage: one bay (door, charger, car) per EV charger, up to two
    const two = nCars > 1;
    el("rect", { x: 520, y: 268, width: two ? 186 : 150, height: 104, class: "fl-wall" }, s);
    el("polygon", { points: two ? "512,272 530,250 698,250 714,272" : "512,272 530,250 662,250 678,272", class: "fl-roof" }, s);
    this.bays = [];
    for (let i = 0; i < nCars; i++) {
      const doorX = two ? 536 + i * 88 : 536, doorW = two ? 78 : 118, chX = doorX - 8;
      el("rect", { x: doorX, y: 290, width: doorW, height: 82, class: "fl-garage-door" }, s);
      el("rect", { x: chX, y: 300, width: 7, height: 18, rx: 2, class: "fl-charger" }, s);
      const scale = two ? 0.78 : 1, cx = two ? doorX + 2 : 548, cy = two ? 331 : 318;
      const car = el("g", { class: "fl-car", transform: `translate(${cx} ${cy}) scale(${scale})` }, s);
      el("path", { d: "M2 38 L2 26 Q4 18 16 16 L28 6 Q34 2 44 2 L66 2 Q76 3 82 12 L88 17 Q96 19 96 28 L96 38 Z", class: "fl-car-body" }, car);
      el("path", { d: "M31 8 L44 6 L44 16 L22 16 Z M50 6 L64 6 Q71 7 76 14 L76 16 L50 16 Z", class: "fl-car-glass" }, car);
      el("circle", { cx: 22, cy: 39, r: 9, class: "fl-tire" }, car);
      el("circle", { cx: 76, cy: 39, r: 9, class: "fl-tire" }, car);
      this.bays.push({ car, chX });
    }

    // Powerwalls on the left wall
    this.battFill = [];
    const bw = 24, gap = 8, x0 = 212, top = 290, h = 74;
    for (let i = 0; i < nBatt; i++) {
      const x = x0 + i * (bw + gap);
      el("rect", { x, y: top, width: bw, height: h, rx: 4, class: "fl-pw" }, s);
      el("rect", { x: x + bw / 2 - 1.5, y: top + 10, width: 3, height: h - 20, rx: 1.5, class: "fl-pw-slot" }, s);
      this.battFill.push(el("rect", { x: x + bw / 2 - 1.5, y: top + 10, width: 3, height: 0, rx: 1.5, class: "fl-pw-level" }, s));
    }
    const battX = x0 + nBatt * (bw + gap) - gap;

    // hub (electrical panel)
    const hub = { x: 312, y: 300 };
    el("rect", { x: hub.x - 9, y: hub.y - 13, width: 18, height: 26, rx: 2, class: "fl-hub" }, s);

    // flow paths: drawn from the source side toward the hub (forward = into the hub)
    const P = {
      solar: `M330,228 L330,262 L${hub.x},262 L${hub.x},${hub.y - 13}`,
      grid: `M62,170 Q130,240 190,262 L${hub.x - 9},262 L${hub.x - 9},${hub.y - 6}`,
      batt: `M${battX},${hub.y + 6} L${hub.x - 9},${hub.y + 6}`,
      home: `M${hub.x + 9},${hub.y} L395,${hub.y - 7}`,
    };
    this.bays.forEach((b, i) => {
      P[`car${i}`] = `M${hub.x + 9},${hub.y + 8} L500,${hub.y + 8} L500,282 L${b.chX + 3.5},282 L${b.chX + 3.5},300`;
    });
    this.paths = {};
    for (const [k, d] of Object.entries(P)) {
      el("path", { d, class: "fl-track" }, s);
      this.paths[k] = el("path", { d, class: "fl-flow" }, s);
    }

    // labels
    const label = (x, y, anchor, key, name) => {
      const t = el("text", { x, y, "text-anchor": anchor, class: "fl-val" }, s);
      const n = el("text", { x, y: y + 17, "text-anchor": anchor, class: "fl-name" }, s);
      n.textContent = name;
      el("line", { x1: x + (anchor === "end" ? 4 : -4), y1: y - 20, x2: x + (anchor === "end" ? 4 : -4), y2: y + 22, class: "fl-tick" }, s);
      this[key] = t; this[key + "Name"] = n;
    };
    label(338, 108, "start", "lSolar", "SOLAR");
    label(196, 108, "start", "lHome", "HOME");
    const carSpots = nCars > 1 ? [[548, 140], [548, 200]] : [[560, 196]];
    carSpots.forEach(([x, y], i) => label(x, y, "start", `lCar${i}`, "CAR"));
    label(72, 404, "start", "lGrid", "GRID");
    label(214, 404, "start", "lBatt", "POWERWALL");
  }

  update(d) {
    const blocks = (d.battery && d.battery.blocks) || [];
    const chargers = d.chargers || [];
    const n = Math.max(1, Math.min(4, blocks.length || 2));
    const nCars = Math.max(1, Math.min(2, chargers.length));
    if (`${n}/${nCars}` !== this.shape) this.build(n, nCars);
    const f = splitFlows(d);
    const evW = chargers.reduce((t, c) => t + (c.available ? Math.max(0, c.power_w || 0) : 0), 0);
    const houseW = Math.max(0, d.home_w - evW);
    const C = { solar: "var(--solar)", batt: "var(--battery)", grid: "var(--grid)" };

    // What's feeding the house right now (for coloring the house/car lines)
    const feeds = [["solar", f.solarHome], ["batt", f.battHome], ["grid", f.gridHome]].sort((a, b) => b[1] - a[1]);
    const homeColor = C[feeds[0][0]];

    const set = (key, watts, forward, color) => {
      const p = this.paths[key];
      const on = watts >= 40;
      p.classList.toggle("on", on);
      p.classList.toggle("rev", !forward);
      if (!on) return;
      p.style.stroke = color;
      // bigger flows move faster: ~3 s per cycle at 100 W, ~0.5 s at 10 kW
      p.style.animationDuration = `${Math.max(0.45, 3.2 - Math.log10(watts) * 0.7).toFixed(2)}s`;
      p.style.strokeWidth = (2.5 + Math.min(3, watts / 3000)).toFixed(1);
    };
    set("solar", d.solar_w, true, C.solar);
    const gridOut = f.solarGrid + f.battGrid;
    set("grid", Math.abs(d.grid_w), d.grid_w >= 0, d.grid_w >= 0 ? C.grid : (f.battGrid > f.solarGrid ? C.batt : C.solar));
    set("batt", Math.abs(d.battery_w), d.battery_w >= 0, d.battery_w >= 0 ? C.batt : (f.gridBatt > f.solarBatt ? C.grid : C.solar));
    set("home", houseW, true, homeColor);  // drawn from the panel to the house
    this.bays.forEach((b, i) => {
      const c = chargers[i] || {};
      set(`car${i}`, c.available ? c.power_w || 0 : 0, true, homeColor);  // panel to charger
    });

    const kw = w => `${(Math.abs(w) / 1000).toFixed(1)} kW`;
    this.lSolar.textContent = kw(d.solar_w);
    this.lHome.textContent = kw(houseW);
    this.lGrid.textContent = kw(d.grid_w);
    this.lGridName.textContent = d.grid_status !== "UP" ? "GRID · DOWN" : d.grid_w > 40 ? "GRID · BUYING" : gridOut > 40 ? "GRID · SELLING" : "GRID";
    this.lBatt.textContent = `${kw(d.battery_w)} · ${Math.round(d.battery_pct)}%`;
    this.lBattName.textContent = `POWERWALL · ${n}×`;

    this.bays.forEach((b, i) => {
      const c = chargers[i] || {}, name = (c.name || "Car").toUpperCase();
      const val = this[`lCar${i}`], lab = this[`lCar${i}Name`];
      b.car.classList.toggle("parked", !!(c.available && c.state !== "unplugged"));
      if (!chargers[i]) { val.textContent = "—"; lab.textContent = "NO CHARGER SET UP"; }
      else if (!c.available) { val.textContent = "—"; lab.textContent = `${name} · NO DATA`; }
      else if (c.state === "charging") { val.textContent = kw(c.power_w); lab.textContent = `${name} · CHARGING`; }
      else if (c.state === "plugged_in") { val.textContent = "Plugged in"; lab.textContent = name; }
      else { val.textContent = "Not plugged in"; lab.textContent = name; }
    });

    const pct = Math.max(0, Math.min(100, d.battery_pct));
    for (const r of this.battFill) {
      const full = 54;
      r.setAttribute("height", (full * pct / 100).toFixed(1));
      r.setAttribute("y", (290 + 10 + full * (1 - pct / 100)).toFixed(1));
    }
    this.svg.setAttribute("aria-label",
      `Solar ${kw(d.solar_w)}, home ${kw(houseW)}, battery ${Math.round(pct)}%, grid ${kw(d.grid_w)}` + (evW ? `, car charging ${kw(evW)}` : ""));
  }
}

window.EnergyFlow = EnergyFlow;
window.splitFlows = splitFlows;
window.EnergyFlow = EnergyFlow;
window.splitFlows = splitFlows;
})();
