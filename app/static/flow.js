// Energy-flow house graphic: an angled SVG drawing of the home with animated lines showing
// where power is moving between the ground-mount solar array, the Powerwalls, the grid, the house and the car.
(function () {
"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";

// The home, car and Powerwall are pictures rendered by tools/render-home.html in this file's X/Y/Z units.
// box = where the picture sits in the drawing; "day" goes with the light theme, "dusk" with the others.
const ART = { home: [-250, -150, 750, 360], car: [-5, 74, 135, 86], powerwall: [180, 55, 70, 80] };
const ART_VERSION = 1;
const light = () => document.documentElement.getAttribute("data-theme") === "calm" ? "day" : "dusk";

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
    this.svg = el("svg", { viewBox: "-250 -204 746 432", class: "flow-svg", role: "img" });
    container.appendChild(this.svg);
    this.art = [];
    this.build(2, 1);
    if (window.MutationObserver)
      new MutationObserver(() => this.relight()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  // Show the day or dusk pictures to suit the theme.
  relight() {
    const when = light();
    for (const a of this.art) {
      const url = `/static/home/${a.name}-${when}.png?v=${ART_VERSION}`;
      if (a.url !== url) { a.url = url; a.node.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", url); }
    }
  }

  build(nBatt, nCars) {
    this.shape = `${nBatt}/${nCars}`;
    const s = this.svg;
    s.innerHTML = "";
    const poly = (cls, list, parent) => el("polygon", { points: pts(list), class: cls }, parent || s);

    // a rendered picture, moved by (dx, dy) in world units from where it was rendered
    this.art = [];
    const art = (name, dx, dy, parent) => {
      const b = ART[name], o = P(dx, dy, 0);
      const node = el("image", { x: (b[0] + o[0]).toFixed(1), y: (b[1] + o[1]).toFixed(1), width: b[2], height: b[3] }, parent || s);
      this.art.push({ name: name, node: node, url: "" });
    };
    art("home", 0, 0);

    // service wire from the pole to the house
    const w0 = P(-60, 95, 109), w1 = P(0, 62, 40);
    const cx = (w0[0] + w1[0]) / 2 - 8, cy = Math.max(w1[1], (w0[1] + w1[1]) / 2 + 60);
    el("path", { d: `M${w0[0].toFixed(1)},${w0[1].toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${w1[0].toFixed(1)},${w1[1].toFixed(1)}`, class: "fl-wire" }, s);

    // Powerwalls on the garage side wall, each with a charge level on its edge
    this.battFill = [];
    const yStart = 25 - (nBatt * 13 - 3) / 2;
    for (let i = 0; i < nBatt; i++) {
      const y0 = yStart + i * 13;
      art("powerwall", 0, y0 - 30);
      this.battFill.push({ y: y0 + 10, node: poly("fl-pw-level", qY(190.8, 193.2, y0 + 10, 3, 3)) });
    }
    const bMid = 25;

    // wall chargers, on the right-hand post of each bay
    const BAY = 36;
    for (let i = 0; i < nCars; i++) {
      const x = 149.4 + i * BAY;
      poly("fl-charger-side", qX(x + 3.4, 60.8, 62.4, 11, 18));
      poly("fl-charger", qY(x, x + 3.4, 62.4, 11, 18));
      poly("fl-charger", flat(x, x + 3.4, 60.8, 62.4, 18));
    }

    // flow paths, run along the ground like conduit; forward = toward the panel
    const W = 60.2;
    const R = {
      grid: route([[-70, 95, 0], [-70, 64, 0], [97, 64, 0], [97, W, 0], [97, W, 14]]),
      solar: route([[215, -73, 0], [215, 72, 0], [99, 72, 0], [99, W, 0], [99, W, 14]]),
      batt: route([[194, bMid, 0], [204, bMid, 0], [204, 68, 0], [101, 68, 0], [101, W, 0], [101, W, 14]]),
      home: route([[96, W, 17], [93, W, 17], [93, W, 7], [71, W, 7]]),
    };
    // panel, over the garage doors, down to the charger
    const toCharger = (i, z) => [[102, W, 19], [106 - i * 2, W, 19], [106 - i * 2, W, z], [151 + i * BAY, W, z], [151 + i * BAY, W + 2, 18]];
    if (nCars > 0) R.car0 = route(toCharger(0, 29));
    if (nCars > 1) R.car1 = route(toCharger(1, 30.5));
    // Each route is three lines: the grey wire, a faint steady line in the source's colour while
    // power is moving, and a short bright pulse that travels along it.
    this.paths = {};
    const wire = (k, d, cls, parent) => {
      el("path", { d, class: cls }, parent);
      const lit = el("path", { d, class: "fl-lit" }, parent);
      // pathLength makes dash sizes a percentage of the route, so one animation fits every route.
      const pulse = el("path", { d, class: "fl-flow", pathLength: "100" }, parent);
      let len = 200;
      try { len = pulse.getTotalLength() || 200; } catch (e) {}
      const size = Math.max(8, Math.min(40, 36 / len * 100));   // about the same length on screen for every route
      pulse.setAttribute("stroke-dasharray", `${size.toFixed(1)} 200`);
      this.paths[k] = { pulse: pulse, lit: lit, len: len, dur: 0 };
    };
    for (const [k, d] of Object.entries(R)) wire(k, d, "fl-track", s);

    // The car sits nose-out on the driveway with its cable hanging from the charger to the port behind
    // the rear wheel. Both only show while something is plugged in.
    this.bays = [];
    for (let i = 0; i < nCars; i++) {
      const car = el("g", { class: "fl-car" }, s), dx = i * BAY;
      art("car", dx, 0, car);
      const a = P(151.2 + dx, 62.4, 12), z = P(144 + dx, 79.4, 10.2), low = P(154 + dx, 76, -7);
      wire(`cable${i}`, `M${a[0].toFixed(1)},${a[1].toFixed(1)} C${(a[0] + 2).toFixed(1)},${low[1].toFixed(1)} ${(z[0] + 14).toFixed(1)},${low[1].toFixed(1)} ${z[0].toFixed(1)},${z[1].toFixed(1)}`, "fl-cable", car);
      this.bays.push({ car });
    }
    this.relight();

    // labels: value + name, with a thin leader line to the thing they describe
    const TOP = -182, BOT = 206;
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
    if (nCars > 0) label("lCar0", "CAR", P(133, 131, 0)[0] - (nCars > 1 ? 50 : 0), BOT, [133, 131, 0]);
    if (nCars > 1) label("lCar1", "CAR", P(169, 131, 0)[0] + 22, BOT, [169, 131, 0]);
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
      const w = c.available ? c.power_w || 0 : 0;
      set(`car${i}`, w, true, homeColor);    // panel to charger
      set(`cable${i}`, w, true, homeColor);  // charger to car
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
