// Each agent is a little blob with two eyes; shape and color are picked from its id.
const COLORS = ['#3f7ef7', '#57c27a', '#ec4fa6', '#ef4b4b', '#f59a2e', '#8b5cf6', '#1fb5ac', '#f2c12e'];
const EYE = '#15171c';
// Polygons drawn with a thick round stroke in the same color get soft, rounded corners.
const soft = (pts, w) => (f) => `<polygon points="${pts}" fill="${f}" stroke="${f}" stroke-width="${w}" stroke-linejoin="round"/>`;
const SHAPES = [
  { body: (f) => `<circle cx="24" cy="24" r="21" fill="${f}"/>`, eyes: [25, 12] },
  { body: (f) => `<g transform="rotate(14 24 24)">${soft('15.5,9.3 32.5,9.3 41,24 32.5,38.7 15.5,38.7 7,24', 11)(f)}</g>`, eyes: [24, 14] },
  { body: (f) => `<g fill="${f}"><circle cx="24" cy="25" r="17"/><circle cx="16" cy="19" r="11"/><circle cx="30" cy="16" r="11"/><circle cx="35" cy="29" r="10"/><circle cx="17" cy="33" r="10"/></g>`, eyes: [24, 13] },
  { body: soft('21,9 41,38 7,40', 10), eyes: [20, 21] },
  { body: (f) => `<rect x="7" y="7" width="34" height="34" rx="12" fill="${f}" transform="rotate(-8 24 24)"/>`, eyes: [24, 13] },
  { body: (f) => `<ellipse cx="24" cy="25" rx="22" ry="18" fill="${f}" transform="rotate(-10 24 24)"/>`, eyes: [25, 13] },
];
// Wrapped in groups so CSS can move them (looking at the pointer) and squash them (blinking) without losing the tilt.
const eyes = ([x, y]) => `<g class="eyes">${[0, 7].map((dx) =>
  `<g class="eye"><rect x="${x + dx}" y="${y}" width="4.2" height="9" rx="2.1" fill="${EYE}" transform="rotate(-18 ${x + dx + 2.1} ${y + 4.5})"/></g>`).join('')}</g>`;

// Each blob blinks on its own rhythm, also picked from its id.
// The look picked from the id, unless the agent has a chosen one ({shape, color} indexes, either may be missing).
export const SHAPE_COUNT = SHAPES.length, COLOR_LIST = COLORS;
export function lookOf(id, look) {
  const n = parseInt(id.slice(0, 6), 16) || 0;
  const ok = (v, max) => Number.isInteger(v) && v >= 0 && v < max;
  return {
    shape: ok(look?.shape, SHAPES.length) ? look.shape : n % SHAPES.length,
    color: ok(look?.color, COLORS.length) ? look.color : Math.floor(n / SHAPES.length) % COLORS.length,
  };
}
export function flag(id, working = false, look = null) {
  const n = parseInt(id.slice(0, 6), 16) || 0;
  const l = lookOf(id, look), s = SHAPES[l.shape], color = COLORS[l.color];
  // Delays come from the clock, so redrawing the list doesn't restart a blink mid-way.
  const period = 4000 + (n % 37) * 100, now = Date.now();
  const blink = `--blink:${period}ms;--blink-at:-${(now + n * 97) % period}ms`;
  if (!raf && px > -1e4) raf = requestAnimationFrame(followPointer); // keep looking after a redraw
  return `<svg class="flag${working ? ' working' : ''}" style="${blink}" viewBox="0 0 48 48" aria-hidden="true">${s.body(color)}${eyes(s.eyes)}</svg>`;
}

// Eyes follow the pointer when it comes near a blob.
let raf = 0, px = -1e5, py = -1e5;
function followPointer() {
  raf = 0;
  for (const svg of document.querySelectorAll('svg.flag')) {
    const r = svg.getBoundingClientRect();
    if (!r.width || r.bottom < 0 || r.top > innerHeight) continue;
    const dx = px - (r.left + r.width / 2), dy = py - (r.top + r.height / 2), d = Math.hypot(dx, dy);
    const g = svg.querySelector('.eyes');
    if (!g) continue;
    if (d > 260 || d < 1) { g.style.transform = ''; continue; }
    const k = Math.min(3, d / 12) / d; // up to 3 units (of 48) toward the pointer
    g.style.transform = `translate(${(dx * k).toFixed(2)}px, ${(dy * k).toFixed(2)}px)`;
  }
}
addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch') return;
  px = e.clientX; py = e.clientY;
  if (!raf) raf = requestAnimationFrame(followPointer);
}, { passive: true });
document.addEventListener('pointerleave', () => { px = py = -1e4; if (!raf) raf = requestAnimationFrame(followPointer); });
