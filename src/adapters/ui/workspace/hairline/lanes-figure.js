/**
 * Vendored Hairline figure, written for the Forecast board's empty state with
 * the hairline-create skill and checked with its validate.mjs and look.mjs.
 * Only the import and export lines differ from the checked lanes.js.
 *
 * Lanes: an empty sprint plan. Four shallow trays stand on a rail, one per
 * sprint, each numbered by dots on its front. The trays are empty. At rest the
 * next sprint sits pulled a little forward, bright, ready to be filled. The tray
 * under the pointer lifts; its neighbours lift less and close in toward it,
 * staggered outward. The read-out names the sprint and what it holds: nothing.
 * The slider is how far the chosen tray lifts.
 */
import { HL } from './hairline-kernel.js';

const {
  Cam, clamp, facing, fit, open, poly, prism, proj, ringAt, rings, rrect, run, unproj,
  tdone, tset, tval, tween, disposer, mk, place, put, solid, pointer, reflect, register,
} = HL;

const N = 4, W = 40, D = 50, G = 9, R = 6, WT = 2.6, WH = 10, ZR = 4, PULL = 9, LEAN = 3.5, STEP = 45;
const X = (i) => i * (W + G);
const XN = X(N - 1) + W;

function mount({ stage, svg, read }, value) {
  const bag = disposer();
  let rise = value;

  const C = Cam(45, 0.5, 1.6);
  fit(C, [[-18, 3, 0], [XN + 18, D - 3, 0], [0, D + PULL, ZR], [XN, D, ZR + WH + 26], [0, 0, ZR + WH + 26]], 200, 166);
  const P = proj(C), front = facing(C);

  const g = mk("g", {}, svg);
  // the rail: one long low plate the trays stand on
  const [rail, railIn] = rings(-18, 3, XN + 18, D - 3, 8, 1.6);
  reflect(svg, g, P, front, rail, 0, 12);
  put(solid(g), prism(P, front, rail, railIn, 0, ZR));

  const trays = [];
  for (let i = 0; i < N; i++) {
    const s = solid(g);
    const seam = mk("path", { class: "nf lo" }, s.g);
    const dots = [];
    for (let k = 0; k <= i; k++) dots.push(mk("circle", { r: 1.15, class: "dot off" }, s.g));
    // tray 0 is the next sprint: at rest it sits pulled forward off the line
    trays.push({ s, seam, dots, x: tween(0), y: tween(i === 0 ? PULL : 0), z: tween(0), last: "" });
  }

  function draw(i, dx, dy, dz) {
    const t = trays[i], key = dx.toFixed(2) + "," + dy.toFixed(2) + "," + dz.toFixed(2);
    if (key === t.last) return;
    t.last = key;
    const x0 = X(i) + dx, z0 = ZR + dz, z1 = z0 + WH;
    const [ring] = rings(x0, dy, x0 + W, D + dy, R, 1);
    const rim = rrect(x0 + WT, dy + WT, x0 + W - WT, D + dy - WT, R - WT, 4);
    put(t.s, { sil: prism(P, front, ring, rim, z0, z1).sil, crease: poly(ringAt(P, rim, z1)) });
    // the floor's seam along the far walls: the tray is hollow, and holds nothing
    t.seam.setAttribute("d", open(ringAt(P, run(rim, (q) => !front(q)), z0 + 1.4)));
    t.dots.forEach((el, k) => place(el, P(x0 + 7 + k * 4.2, D + dy, z0 + WH / 2)));
  }

  function mark(a) {
    trays.forEach((t, i) => {
      const on = i === a;
      t.s.sil.classList.toggle("hi", on);
      t.dots.forEach((el) => el.setAttribute("class", on ? "dot" : "dot off"));
    });
  }

  /** Raised parts: unproject onto the RESTING rim height, and pick by the trays' fixed slots on the rail. */
  function hit([sx, sy]) {
    const [wx, wy] = unproj(C, sx, sy, ZR + WH);
    if (wy < -4 || wy > D + PULL + 4) return -1;
    const i = Math.floor((wx + G / 2) / (W + G));
    return i >= 0 && i < N ? i : -1;
  }

  const L = register(stage, (_dt, now) => {
    let moving = false;
    trays.forEach((t, i) => {
      draw(i, tval(t.x, now), tval(t.y, now), tval(t.z, now));
      if (!tdone(t.x, now) || !tdone(t.y, now) || !tdone(t.z, now)) moving = true;
    });
    return moving;
  });
  bag.add(L.unregister);

  let act = -1;
  function setActive(a) {
    if (a === act) return;
    const now = performance.now(), from = a >= 0 ? a : act;
    act = a;
    trays.forEach((t, i) => {
      const d = Math.abs(i - (a < 0 ? 0 : a)), delay = Math.abs(i - from) * STEP;
      const k = a < 0 ? 0 : clamp(1 - d * 0.6, 0, 1);
      tset(t.z, rise * k, now, delay);
      tset(t.x, a < 0 || d !== 1 ? 0 : Math.sign(a - i) * LEAN, now, delay);
      tset(t.y, a < 0 && i === 0 ? PULL : 0, now, delay);
    });
    mark(a < 0 ? 0 : a);
    read.textContent = a < 0 ? "rest" : "sprint " + (a + 1) + " · 0 pts";
    L.wake();
  }

  bag.add(pointer(stage, { move: (p) => setActive(hit(p)), leave: () => setActive(-1) }));
  bag.add(() => svg.replaceChildren());
  trays.forEach((t, i) => draw(i, 0, i === 0 ? PULL : 0, 0));
  mark(0);

  return { set: (v) => { rise = v; }, destroy: bag.dispose };
}

export const lanesFigure = Object.freeze({
  name: "lanes",
  means: "An empty sprint plan: four trays on a rail, one per sprint, and nothing placed in any of them yet.",
  rules: [1, 2, 4, 5],
  range: [6, 12, 20],
  tour: [[200, 175], [270, 210], null],
  mount,
});
