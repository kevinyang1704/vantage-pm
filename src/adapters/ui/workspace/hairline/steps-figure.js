/**
 * Vendored from design-reference/steps.js (Hairline figure). Only the import
 * and export lines differ from the original.
 *
 * Steps: an empty roadmap. Four rounded plinths climb away from the viewer, one
 * per phase, each with a recessed bay on its top where planned work would sit.
 * The bays are empty. The plinth under the pointer rises; its neighbours rise
 * less, staggered outward from it. The read-out names the step and counts what
 * it holds: none. The slider is how far the chosen step rises.
 */
import { HL } from './hairline-kernel.js';

const {
  Cam, clamp, facing, fit, poly, prism, proj, ringAt, rings, rrect, unproj,
  tdone, tset, tval, tween, disposer, mk, put, solid, pointer, reflect, register,
} = HL;

const N = 4, W = 34, D = 40, G = 4, R = 7, B = 1.6, Z0 = 8, DZ = 12, STEP = 45;
const X = (i) => i * (W + G);
const REST = (i) => Z0 + (N - 1 - i) * DZ + (i === 1 ? 3 : 0); // one riser a little taller: the climb is not a ramp

function mount({ stage, svg, read }, value) {
  const bag = disposer();
  let rise = value;

  const C = Cam(45, 0.5, 1.75);
  const xN = X(N - 1) + W;
  fit(C, [[0, 0, 0], [xN, D, 0], [xN, 0, REST(N - 1) + 30], [0, D, 0], [0, 0, REST(0) + 30]], 200, 166);
  const P = proj(C), front = facing(C);

  const g = mk("g", {}, svg);
  const floor = rrect(-6, -6, xN + 6, D + 6, 9, 6);
  reflect(svg, g, P, front, floor, 0, 12);
  mk("path", { d: poly(ringAt(P, floor, 0)), class: "lo" }, g);

  const steps = [];
  for (let i = 0; i < N; i++) {
    const [ring, inner] = rings(X(i), 0, X(i) + W, D, R, B);
    const bay = rrect(X(i) + 7, 7, X(i) + W - 7, D - 7, 3.5, 4);
    const s = solid(g);
    const bayEl = mk("path", { class: "nf lo" }, s.g);
    steps.push({ ring, inner, bay, s, bayEl, z: tween(REST(i)), last: NaN });
  }
  steps[N - 1].s.sil.classList.add("hi"); // at rest, the first step (nearest, lowest) is where to start

  function draw(i, z) {
    const st = steps[i];
    if (z === st.last) return;
    st.last = z;
    put(st.s, prism(P, front, st.ring, st.inner, 0, z));
    st.bayEl.setAttribute("d", poly(ringAt(P, st.bay, z - 0.01)));
  }

  /** Stepped parts: unproject onto each step's RESTING top and take the one the pointer lands nearest the middle of. */
  function hit([sx, sy]) {
    let best = -1, bd = Infinity;
    for (let i = 0; i < N; i++) {
      const [wx, wy] = unproj(C, sx, sy, REST(i));
      const dx = (wx - (X(i) + W / 2)) / (W / 2 + G / 2), dy = (wy - D / 2) / (D / 2 + 4);
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      if (dist <= 1 && dist < bd) { bd = dist; best = i; }
    }
    return best;
  }

  const L = register(stage, (_dt, now) => {
    let moving = false;
    steps.forEach((st, i) => { draw(i, tval(st.z, now)); if (!tdone(st.z, now)) moving = true; });
    return moving;
  });
  bag.add(L.unregister);

  let act = -1;
  function setActive(a) {
    if (a === act) return;
    const now = performance.now(), from = a >= 0 ? a : act;
    act = a;
    steps.forEach((st, i) => {
      const k = a < 0 ? 0 : clamp(1 - Math.abs(i - a) * 0.55, 0, 1);
      tset(st.z, REST(i) + rise * k, now, Math.abs(i - from) * STEP);
      st.s.sil.classList.toggle("hi", a < 0 ? i === N - 1 : i === a);
    });
    read.textContent = a < 0 ? "rest" : "step " + (N - a) + " · 0";
    L.wake();
  }

  bag.add(pointer(stage, { move: (p) => setActive(hit(p)), leave: () => setActive(-1) }));
  bag.add(() => svg.replaceChildren());
  steps.forEach((_, i) => draw(i, REST(i)));

  return { set: (v) => { rise = v; }, destroy: bag.dispose };
}

export const stepsFigure = Object.freeze({
  name: "steps",
  means: "An empty roadmap: four phases climb, each with a bay for planned work and nothing in it yet.",
  rules: [1, 2, 5, 9],
  range: [8, 16, 26],
  tour: [[270, 240], [181, 164], null],
  mount,
});
