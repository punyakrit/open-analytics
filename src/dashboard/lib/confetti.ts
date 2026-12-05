/**
 * Confetti for a new payment, over the whole screen: two cannons fire from the bottom corners, then a shower
 * falls from the top. Drawn on a canvas laid over the page for a few seconds and then removed. Skipped when the
 * system asks for reduced motion.
 *
 * `celebrate()` is the one entry point: it plays once per payment id, however many parts of the page notice the
 * same payment (the Live payments switch, the live rail, the live map), and tells any map on the page where the
 * buyer is, so it can mark the spot.
 */
const COLORS = ['#3355f0', '#f5b840', '#3ddba6', '#ff6b8b', '#a07cf0', '#ffd166', '#ffffff'];

interface Bit {
  x: number;
  y: number;
  vx: number;
  vy: number;
  rot: number;
  vr: number;
  w: number;
  h: number;
  color: string;
  shape: 0 | 1 | 2; // ribbon, square, dot
  wobble: number;
  life: number;
}

let active: { add: (bits: Bit[]) => void } | null = null;

function stage() {
  if (active) return active;
  const canvas = document.createElement('canvas');
  Object.assign(canvas.style, { position: 'fixed', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '95' });
  canvas.setAttribute('aria-hidden', 'true');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const resize = () => {
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
  };
  resize();
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  const bits: Bit[] = [];
  let last = performance.now();
  window.addEventListener('resize', resize);

  const frame = (now: number) => {
    const dt = Math.min(48, now - last) / 16.67;
    last = now;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    for (let i = bits.length - 1; i >= 0; i--) {
      const b = bits[i];
      b.vy += 0.22 * dt; // gravity
      b.vx *= 0.985 ** dt; // air
      b.vy *= 0.985 ** dt;
      b.wobble += 0.12 * dt;
      b.x += (b.vx + Math.sin(b.wobble) * 0.6) * dt;
      b.y += b.vy * dt;
      b.rot += b.vr * dt;
      b.life -= dt;
      if (b.y > window.innerHeight + 40 || b.life <= 0) {
        bits.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.globalAlpha = Math.min(1, b.life / 40);
      ctx.translate(b.x, b.y);
      ctx.rotate(b.rot);
      ctx.fillStyle = b.color;
      if (b.shape === 2) {
        ctx.beginPath();
        ctx.arc(0, 0, b.w / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Ribbons turn in the air: squash one axis as they spin.
        ctx.scale(1, Math.abs(Math.cos(b.wobble)) * 0.8 + 0.2);
        ctx.fillRect(-b.w / 2, -b.h / 2, b.w, b.h);
      }
      ctx.restore();
    }
    if (bits.length) requestAnimationFrame(frame);
    else {
      window.removeEventListener('resize', resize);
      canvas.remove();
      active = null;
    }
  };
  requestAnimationFrame(frame);
  active = { add: (more) => bits.push(...more) };
  return active;
}

function bit(x: number, y: number, angle: number, speed: number): Bit {
  const shape = (Math.random() < 0.55 ? 0 : Math.random() < 0.6 ? 1 : 2) as Bit['shape'];
  return {
    x,
    y,
    vx: Math.cos(angle) * speed,
    vy: Math.sin(angle) * speed,
    rot: Math.random() * Math.PI,
    vr: (Math.random() - 0.5) * 0.3,
    w: shape === 0 ? 6 + Math.random() * 5 : 7 + Math.random() * 4,
    h: shape === 0 ? 12 + Math.random() * 8 : 7 + Math.random() * 4,
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
    shape,
    wobble: Math.random() * 10,
    life: 240 + Math.random() * 120,
  };
}

/** One full-screen burst. `strength` scales the amount (1 = one payment). */
export function confetti(strength = 1) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const s = stage();
  const w = window.innerWidth;
  const h = window.innerHeight;
  const n = Math.round(Math.min(2.5, strength) * 110);
  // Two cannons from the bottom corners, aimed up and in.
  const cannons: Bit[] = [];
  for (let i = 0; i < n; i++) {
    const left = i % 2 === 0;
    const angle = (left ? -Math.PI / 3 : (-2 * Math.PI) / 3) + (Math.random() - 0.5) * 0.7;
    cannons.push(bit(left ? -10 : w + 10, h * 0.92, angle, 14 + Math.random() * 12));
  }
  s.add(cannons);
  // Then a shower across the top.
  setTimeout(() => {
    const rain: Bit[] = [];
    for (let i = 0; i < n * 0.9; i++) {
      const b = bit(Math.random() * w, -20 - Math.random() * h * 0.3, Math.PI / 2, 1 + Math.random() * 3);
      b.vx = (Math.random() - 0.5) * 3;
      rain.push(b);
    }
    stage().add(rain);
  }, 380);
}

export interface PaymentCelebration {
  id: string;
  site_id?: string;
  amount: number;
  /** Formatted amount, e.g. "$29". */
  label: string;
  lat?: number | null;
  lon?: number | null;
  country?: string | null;
}

export const PAYMENT_EVENT = 'oa:payment';
const done = new Set<string>();

/** Confetti for a payment, once per payment id; maps on the page pick up the event and mark where the buyer is. */
export function celebrate(p: PaymentCelebration, strength = 1): boolean {
  if (done.has(p.id)) return false;
  done.add(p.id);
  confetti(strength);
  window.dispatchEvent(new CustomEvent<PaymentCelebration>(PAYMENT_EVENT, { detail: p }));
  return true;
}

/** Mark payments already on screen as seen, so opening a page doesn't throw confetti for old ones. */
export function markSeen(ids: string[]) {
  for (const id of ids) done.add(id);
}
