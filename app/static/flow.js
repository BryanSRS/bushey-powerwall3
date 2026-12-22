// Energy-flow house graphic: an angled SVG drawing of the home with animated lines showing
// where power is moving between the ground-mount solar array, the Powerwalls, the grid, the house and the car.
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

// Angled (axonometric) projection: world X runs along the house, Y toward the viewer, Z up.
const S = 1.4;
function P(X, Y, Z) { return [(0.9 * X - 0.75 * Y) * S, (0.32 * X + 0.42 * Y - Z) * S]; }
const pts = list => list.map(p => P(p[0], p[1], p[2]).map(n => n.toFixed(1)).join(",")).join(" ");
const qY = (x0, x1, y, z0, z1) => [[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]];   // face looking at us
const qX = (x, y0, y1, z0, z1) => [[x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1]];   // face looking right
const flat = (x0, x1, y0, y1, z) => [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];
const route = list => "M" + list.map(p => P(p[0], p[1], p[2]).map(n => n.toFixed(1)).join(",")).join(" L");

class EnergyFlow {
  constructor(container) {
    this.root = container;
    this.shape = "";
    this.svg = el("svg", { viewBox: "-250 -205 750 410", class: "flow-svg", role: "img" });
    container.appendChild(this.svg);
    this.build(2, 1);
  }

  build(nBatt, nCars) {
    this.shape = `${nBatt}/${nCars}`;
    const s = this.svg;
    s.innerHTML = "";
    const poly = (cls, list, parent) => el("polygon", { points: pts(list), class: cls }, parent || s);
    const line = (cls, a, b) => {
      const p = P(a[0], a[1], a[2]), q = P(b[0], b[1], b[2]);
      return el("line", { x1: p[0].toFixed(1), y1: p[1].toFixed(1), x2: q[0].toFixed(1), y2: q[1].toFixed(1), class: cls }, s);
    };

    // ground: lot, driveway
    poly("fl-slab", flat(-12, 205, -12, 78, 0));
    poly("fl-drive", [[116, 60, 0], [186, 60, 0], [196, 120, 0], [108, 120, 0]]);

    // ground-mount solar array (4 rows x 11 panels), beside the garage
    const SX0 = 150, SX1 = 300, YF = -75, YB = -108, ZF = 4, ZB = 30;
    const at = (X, t) => [X, YF + (YB - YF) * t, ZF + (ZB - ZF) * t];
    poly("fl-slab", flat(SX0, SX1, YB, YF + 6, 0));
    for (let i = 0; i < 12; i++) {
      const x = SX0 + 4 + i * (SX1 - SX0 - 8) / 11;
      if (i % 3 === 0) line("fl-post", [x, YB + 3, 0], [x, YB + 3, ZB - 2]);
      line("fl-post", [x, YF - 2, 0], [x, YF - 2, ZF + 1]);
    }
    poly("fl-pframe", [at(SX0, 0), at(SX1, 0), at(SX1, 1), at(SX0, 1)]);
    const cw = (SX1 - SX0 - 2) / 11;
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 11; c++) {
        const x0 = SX0 + 1 + c * cw, x1 = x0 + cw - 0.8, t0 = 0.02 + r * 0.24, t1 = t0 + 0.23;
        poly("fl-panel", [at(x0, t0), at(x1, t0), at(x1, t1), at(x0, t1)]);
      }
    }
    poly("fl-sheen", [at(SX0 + 70, 0.03), at(SX1 - 2, 0.03), at(SX1 - 2, 0.97), at(SX0 + 90, 0.97)]);

    // utility pole with a sagging service wire to the house
    line("fl-pole", [-70, 95, 0], [-70, 95, 115]);
    line("fl-pole arm", [-84, 95, 108], [-56, 95, 108]);
    line("fl-pole arm thin", [-80, 95, 98], [-60, 95, 98]);
    poly("fl-can", qY(-72, -66, 93, 80, 92));
    const w0 = P(-60, 95, 107), w1 = P(0, 62, 40);
    const cx = (w0[0] + w1[0]) / 2 - 8, cy = Math.max(w1[1], (w0[1] + w1[1]) / 2 + 60);
    el("path", { d: `M${w0[0].toFixed(1)},${w0[1].toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${w1[0].toFixed(1)},${w1[1].toFixed(1)}`, class: "fl-wire" }, s);

    // house: front wall, side wall + gable, roof, windows, door, electrical panel
    poly("fl-wf", qY(0, 110, 60, 0, 45));
    poly("fl-roof", [[-4, -4, 43], [114, -4, 43], [114, 30, 76], [-4, 30, 76]]);   // back slope: the gable wall hides all but its overhang
    poly("fl-ws", qX(110, 0, 60, 0, 45));
    poly("fl-ws", [[110, 0, 45], [110, 60, 45], [110, 30, 75]]);
    poly("fl-roof", [[-4, 64, 43], [114, 64, 43], [114, 30, 76], [-4, 30, 76]]);
    for (const x of [10, 26, 42, 80]) {
      poly("fl-frame", qY(x, x + 10, 60, 12, 34));
      poly("fl-glass", qY(x + 1.5, x + 8.5, 60, 13.5, 32.5));
      line("fl-mullion", [x + 5, 60, 13.5], [x + 5, 60, 32.5]);
      line("fl-mullion", [x + 1.5, 60, 23], [x + 8.5, 60, 23]);
    }
    poly("fl-door", qY(60, 70, 60, 0, 26));
    poly("fl-step", [[58, 60, 0], [72, 60, 0], [72, 66, 0], [58, 66, 0]]);

    // garage: two open bays; a wall charger (and the car, when plugged in) per charger
    poly("fl-wf", qY(110, 190, 60, 0, 35));
    this.bays = [];
    [118, 154].forEach((x0, i) => {
      poly("fl-opening", qY(x0, x0 + 30, 60, 0, 26));
      if (i < nCars) {
        poly("fl-charger", qY(x0 + 1.5, x0 + 4.5, 59.8, 10, 18));
        const car = el("g", { class: "fl-car" }, s);
        poly("fl-car-body", [[x0 + 6, 59.6, 1], [x0 + 29, 59.6, 1], [x0 + 29, 59.6, 12], [x0 + 25, 59.6, 18],
                             [x0 + 10, 59.6, 18], [x0 + 6, 59.6, 12]], car);
        poly("fl-car-glass", qY(x0 + 11, x0 + 24, 59.6, 13.5, 16.8), car);
        poly("fl-tail", qY(x0 + 7, x0 + 28, 59.6, 9, 10.6), car);
        this.bays.push({ car, x0 });
      }
      poly("fl-header", qY(x0, x0 + 30, 60, 24.5, 26));
    });
    poly("fl-roof", [[108, -4, 33], [194, -4, 33], [194, 30, 56], [108, 30, 56]]);
    poly("fl-ws", qX(190, 0, 60, 0, 35));
    poly("fl-ws", [[190, 0, 35], [190, 60, 35], [190, 30, 55]]);
    poly("fl-roof", [[108, 64, 33], [194, 64, 33], [194, 30, 56], [108, 30, 56]]);
    poly("fl-lamp", qX(190, 46, 50, 16, 22));

    // Powerwalls on the garage side wall
    this.battFill = [];
    const yStart = 30 - (nBatt * 14 - 4) / 2;
    for (let i = 0; i < nBatt; i++) {
      const y0 = yStart + i * 14;
      poly("fl-pw-front", qX(194, y0, y0 + 10, 0, 24));
      poly("fl-pw-side", qY(190, 194, y0 + 10, 0, 24));
      poly("fl-pw-slot", qY(190.8, 193.2, y0 + 10, 3, 21));
      this.battFill.push({ y: y0 + 10, node: poly("fl-pw-level", qY(190.8, 193.2, y0 + 10, 3, 3)) });
      poly("fl-pw-top", flat(190, 194, y0, y0 + 10, 24));
    }
    const bMid = 30;

    // electrical panel (hub) on the front wall
    poly("fl-hub", qY(96, 102, 60.1, 14, 24));

    // flow paths, run along the ground like conduit; forward = toward the panel
    const W = 60.2;
    const R = {
      grid: route([[-70, 95, 0], [-70, 64, 0], [97, 64, 0], [97, W, 0], [97, W, 14]]),
      solar: route([[215, YF + 2, 0], [215, 72, 0], [99, 72, 0], [99, W, 0], [99, W, 14]]),
      batt: route([[194, bMid, 0], [204, bMid, 0], [204, 68, 0], [101, 68, 0], [101, W, 0], [101, W, 14]]),
      home: route([[96, W, 17], [93, W, 17], [93, W, 7], [71, W, 7]]),
    };
    if (nCars > 0) R.car0 = route([[102, W, 19], [121, W, 19], [121, W, 18]]);
    if (nCars > 1) R.car1 = route([[102, W, 21], [110, W, 21], [110, W, 29], [157, W, 29], [157, W, 18]]);
    // Each route is three lines: the grey wire, a faint steady line in the source's colour while
    // power is moving, and a short bright pulse that travels along it.
    this.paths = {};
    for (const [k, d] of Object.entries(R)) {
      el("path", { d, class: "fl-track" }, s);
      const lit = el("path", { d, class: "fl-lit" }, s);
      // pathLength makes dash sizes a percentage of the route, so one animation fits every route.
      const pulse = el("path", { d, class: "fl-flow", pathLength: "100" }, s);
      let len = 200;
      try { len = pulse.getTotalLength() || 200; } catch (e) {}
      const size = Math.max(8, Math.min(40, 36 / len * 100));   // about the same length on screen for every route
      pulse.setAttribute("stroke-dasharray", `${size.toFixed(1)} 200`);
      this.paths[k] = { pulse: pulse, lit: lit, len: len, dur: 0 };
    }

    // labels: value + name, with a thin leader line to the thing they describe
    const TOP = -182, BOT = 174;
    const label = (key, name, tx, ty, target) => {
      const p = P(target[0], target[1], target[2]);
      const y0 = ty < 0 ? ty + 24 : ty - 26;
      el("path", { d: `M${tx.toFixed(1)},${y0} L${tx.toFixed(1)},${((y0 + p[1]) / 2).toFixed(1)} L${p[0].toFixed(1)},${p[1].toFixed(1)}`, class: "fl-tick", fill: "none" }, s);
      const t = el("text", { x: tx.toFixed(1), y: ty, "text-anchor": "middle", class: "fl-val" }, s);
      const n = el("text", { x: tx.toFixed(1), y: ty + 17, "text-anchor": "middle", class: "fl-name" }, s);
      n.textContent = name;
      this[key] = t; this[key + "Name"] = n;
    };
    label("lGrid", "GRID", P(-70, 95, 0)[0], TOP, [-70, 95, 116]);
    label("lHome", "HOME", P(40, 45, 0)[0], TOP, [40, 45, 58]);
    label("lSolar", "SOLAR", P(225, -92, 0)[0], TOP, [225, -92, 18]);
    label("lBatt", "POWERWALL", P(194, bMid, 0)[0] + 22, BOT, [194, bMid, 6]);
    if (nCars > 0) label("lCar0", "CAR", P(133, 60, 0)[0] - 14, BOT, [133, 60, 3]);
    if (nCars > 1) label("lCar1", "CAR", P(169, 60, 0)[0] + 14, TOP, [169, 60, 20]);
  }

  update(d) {
    const blocks = (d.battery && d.battery.blocks) || [];
    const chargers = d.chargers || [];
    const n = Math.max(1, Math.min(4, blocks.length || 2));
    const nCars = Math.max(1, Math.min(2, chargers.length));  // the garage has two bays
    if (`${n}/${nCars}` !== this.shape) this.build(n, nCars);
    const f = splitFlows(d);
    const evW = chargers.reduce((t, c) => t + (c.available ? Math.max(0, c.power_w || 0) : 0), 0);
    const houseW = Math.max(0, d.home_w - evW);
    const C = { solar: "var(--solar)", batt: "var(--battery)", grid: "var(--grid)" };

    // What's feeding the house right now (for coloring the house/car lines)
    const feeds = [["solar", f.solarHome], ["batt", f.battHome], ["grid", f.gridHome]].sort((a, b) => b[1] - a[1]);
    const homeColor = C[feeds[0][0]];

    const set = (key, watts, forward, color) => {
      const r = this.paths[key], p = r.pulse;
      const on = watts >= 40;
      p.classList.toggle("on", on);
      r.lit.classList.toggle("on", on);
      p.classList.toggle("rev", !forward);
      if (!on) return;
      p.style.color = r.lit.style.color = color;
      // Bigger flows move faster: the pulse crosses about 95 units a second at 100 W, 275 at 10 kW.
      const speed = 60 + 90 * (Math.log10(watts) - 1.6);
      const dur = Math.max(0.6, r.len * 1.4 / speed);
      if (Math.abs(dur - r.dur) > r.dur * 0.15) {   // small changes would only make the pulse jump
        r.dur = dur;
        p.style.animationDuration = `${dur.toFixed(2)}s`;
      }
      p.style.strokeWidth = (2 + Math.min(1.5, watts / 6000)).toFixed(1);   // a thin line of light; the glow does the rest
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
    for (const b of this.battFill) b.node.setAttribute("points", pts(qY(190.8, 193.2, b.y, 3, 3 + 18 * pct / 100)));
    this.svg.setAttribute("aria-label",
      `Solar ${kw(d.solar_w)}, home ${kw(houseW)}, battery ${Math.round(pct)}%, grid ${kw(d.grid_w)}` + (evW ? `, car charging ${kw(evW)}` : ""));
  }
}

window.EnergyFlow = EnergyFlow;
window.splitFlows = splitFlows;
})();
