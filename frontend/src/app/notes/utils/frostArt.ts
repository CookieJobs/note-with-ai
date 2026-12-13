const CARD_FROST_HEIGHTS = [0, 24, 31, 39, 47, 56];

export function frostHeaderHeight(layers: number) {
  return CARD_FROST_HEIGHTS[Math.min(layers, CARD_FROST_HEIGHTS.length - 1)] ?? 0;
}

export function hashSeed(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

type Point = [number, number];
type FrostBand = { ctx: CanvasRenderingContext2D; width: number; height: number };


function randomSequence(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function mix(from: number, to: number, progress: number) {
  return from + (to - from) * progress;
}

function ink(tone: string, opacity: number) {
  return `rgba(${tone},${Math.max(0, Math.min(1, opacity))})`;
}

function radialWash(ctx: CanvasRenderingContext2D, width: number, height: number, tones: [number, string][]) {
  ctx.save();
  ctx.scale(width, height);
  const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  tones.forEach(([stop, color]) => gradient.addColorStop(stop, color));
  ctx.fillStyle = gradient;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}
function stroke(ctx: CanvasRenderingContext2D, points: Point[], color: string | CanvasGradient, width: number) {
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (const point of points.slice(1)) ctx.lineTo(...point);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
}

// A thin, irregular snow ridge follows the rounded top lip.
function rimPoint(x: number, width: number, radius: number) {
  const dx = Math.max(0, radius - x, x - width + radius);
  return radius - Math.sqrt(Math.max(0, radius * radius - dx * dx));
}
function drawRim(ctx: CanvasRenderingContext2D, width: number, amount: number, dark: boolean, seed: number) {
  const random = randomSequence(seed ^ 73923);
  const radius = 14;
  const extent = amount / 5;
  const visibility = Math.min(1, amount);
  const baseDepth = .78 + extent * .95;
  const left = 6 + (1 - extent) * width * .76;
  const right = width - 6;
  const edge: Point[] = [];
  const ridge: Point[] = [];
  for (let i = 0; i <= 150; i++) {
    const t = i / 150;
    const x = mix(left, right, t);
    const y = rimPoint(x, width, radius);
    const coverage = Math.pow(t, 2.1) * .64 + Math.pow(1 - t, 5) * .32 + .11;
    const taper = Math.sin(Math.PI * t) ** .24;
    const lumps = Math.pow(Math.max(0, Math.sin(x * .21 + Math.cos(x * .077))), 7);
    const peaks = Math.pow(random(), 4) * 1.1 + lumps * 2.8;
    const texture = (peaks + 2.6 * Math.pow(t, 12)) * (.4 + coverage * .6);
    const depth = (baseDepth * (.8 + coverage * .45) + texture) * taper * visibility;
    edge.push([x, y]);
    ridge.push([x, y + depth]);
  }
  const alpha = dark ? .86 : .84;
  ctx.beginPath();
  ctx.moveTo(...edge[0]);
  for (const point of edge.slice(1)) ctx.lineTo(...point);
  for (let index = ridge.length - 1; index >= 0; index--) ctx.lineTo(...ridge[index]);
  ctx.closePath();
  ctx.fillStyle = ink(dark ? '202,225,243' : '147,184,212', alpha * visibility * (.68 + .32 * extent));
  ctx.fill();
  stroke(ctx, ridge, ink(dark ? '248,253,255' : '178,204,227', (dark ? .68 : .6) * visibility), 1.05);
}

// Draw a crystal spine and alternating side branches pointing back toward its tip.
function drawSprig(
  ctx: CanvasRenderingContext2D, random: () => number, x: number, y: number, angle: number,
  length: number, alpha: number, tone: string, detail = true,
) {
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const endX = x + dx * length;
  const endY = y + dy * length;
  const branchColor = ctx.createLinearGradient(x, y, endX, endY);
  branchColor.addColorStop(0, ink(tone, alpha * .85));
  branchColor.addColorStop(.58, ink(tone, alpha));
  branchColor.addColorStop(1, ink(tone, 0));
  const bend = (random() - .5) * 4;
  stroke(ctx, [[x, y], [x + dx * length * .57 - dy * bend, y + dy * length * .57 + dx * bend], [endX, endY]], branchColor, detail ? .64 : .42);
  if (!detail) return;
  const count = Math.max(2, Math.round(length / 6));
  for (let i = 0; i < count; i++) {
    const t = .17 + i / count * .67;
    const bx = x + dx * t * length - dy * bend * Math.sin(t * Math.PI);
    const by = y + dy * t * length + dx * bend * Math.sin(t * Math.PI);
    for (const side of [-1, 1]) {
      const branchAngle = angle + side * (.64 + random() * .49);
      const branchLength = (1 - t) * length * (.19 + random() * .20);
      drawSprig(ctx, random, bx, by, branchAngle, branchLength, alpha * (.43 + random() * .29), tone, branchLength > 7.5);
    }
  }
}
function drawCorner(
  ctx: CanvasRenderingContext2D, width: number, height: number, amount: number,
  dark: boolean, upper: boolean, seed: number,
) {
  const progress = amount / 5;
  const fade = Math.min(1, amount) * (upper ? 1 : .62 + progress * .38);
  const reach = upper ? 65 + progress * Math.min(99, width * .25) : 49 + progress * 49;
  const depth = upper ? 19 + progress * 52 : 15 + progress * 20;
  const tone = dark ? '220,238,250' : '83,128,167';
  const grain = dark ? '209,233,249' : '108,154,190';
  const wash = dark ? '161,201,229' : '185,215,241';
  ctx.save();
  if (upper) {
    ctx.translate(width, 0);
    ctx.scale(-1, 1);
  } else {
    ctx.translate(0, height);
    ctx.scale(1, -1);
  }
  radialWash(ctx, reach * 1.13, depth * 1.17, [
    [0, ink(wash, fade * (dark ? .32 : .48))],
    [.37, ink(wash, fade * (dark ? .11 : .19))],
    [1, ink(wash, 0)]
  ]);
  const random = randomSequence(seed ^ (upper ? 79199 : 19371));
  const dustCount = upper ? 440 : 190;
  for (let i = 0; i < dustCount; i++) {
    const x = Math.pow(random(), 1.95) * reach;
    const y = Math.pow(random(), 1.8) * depth;
    const edgeY = rimPoint(x, width, 14);
    const radius = .17 + Math.pow(random(), 2.8) * .93;
    const opacity = Math.max(0, 1 - Math.hypot(x / reach, y / depth)) * (.09 + random() * .56) * fade;
    if (y < edgeY) continue;
    ctx.fillStyle = ink(grain, opacity * (dark ? .91 : .71));
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
  }

  for (let i = 0; i < (upper ? 28 : 16); i++) {
    const sprig = randomSequence(seed ^ Math.imul(i + (upper ? 21 : 50), 0x9e3779b9));
    const alongTop = i % 4 !== 0;
    const x = alongTop ? 5 + Math.pow(sprig(), 2.06) * reach : .5;
    const y = alongTop ? rimPoint(x, width, 14) : 12 + sprig() * depth * .84;
    const angle = alongTop ? .35 + sprig() * 1.79 : -.53 + sprig() * 1.19;
    const weight = 1 - Math.min(.93, Math.hypot(x / reach, y / depth));
    const length = (8 + Math.pow(sprig(), 1.1) * depth * .79) * (.24 + .76 * weight);
    const alpha = fade * (.25 + .75 * weight) * (.25 + sprig() * .55) * (dark ? .84 : .69);
    drawSprig(ctx, sprig, x, y, angle, length, alpha, tone);
  }
  ctx.restore();
}

export function drawFrostBand(
  { ctx, width, height }: FrostBand, amount: number, dark: boolean, upper: boolean, seed: number,
) {
  ctx.clearRect(0, 0, width, height);
  if (amount <= 0) return;
  if (upper) drawRim(ctx, width, amount, dark, seed);
  drawCorner(ctx, width, height, amount, dark, upper, seed);
}

export function drawShedSnow({ ctx, width }: FrostBand, seed: number, dark: boolean, progress: number) {
  const random = randomSequence(seed);
  const tone = dark ? '222,239,250' : '109,153,188';
  for (let index = 0; index < 25; index++) {
    const x = width - 8 - Math.pow(random(), 1.7) * Math.min(width / 2, 118);
    const y = 8 + Math.pow(random(), 1.55) * 36;
    const dx = -3 - random() * 12;
    const dy = 5 + random() * 16;
    const radius = .25 + random() * .85;
    ctx.fillStyle = ink(tone, .62 * (1 - progress) ** 1.5 * Math.min(1, progress * 7));
    ctx.beginPath();
    ctx.arc(x + dx * progress, y + dy * progress, radius, 0, 2 * Math.PI);
    ctx.fill();
  }
}
