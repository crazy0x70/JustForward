import { randomInt } from "node:crypto";

export const LOCAL_CAPTCHA_WIDTH = 300;
export const LOCAL_CAPTCHA_HEIGHT = 156;
export const LOCAL_SLIDER_PIECE_SIZE = 44;
export const LOCAL_SLIDER_TOLERANCE_PX = 8;
export const LOCAL_WORD_CLICK_TOLERANCE_PX = 24;
export const LOCAL_ROTATE_TOLERANCE_DEG = 14;
export const LOCAL_CONCAT_TOLERANCE_PX = 8;

const WORD_POOL = [
  "春", "风", "山", "川", "星", "河", "云", "海", "明", "月",
  "清", "泉", "松", "竹", "梅", "兰", "归", "林", "晨", "光",
  "青", "岚", "白", "露", "长", "空", "微", "澜", "晴", "雪",
  "飞", "鸿", "孤", "帆", "远", "影", "翠", "微", "秋", "水",
];

type Palette = {
  skyTop: string;
  skyBottom: string;
  ridgeBack: string;
  ridgeFront: string;
  accent: string;
  grid: string;
  sun: string;
};

const PALETTES: readonly Palette[] = [
  { skyTop: "#0f172a", skyBottom: "#1e293b", ridgeBack: "#1e3a5f", ridgeFront: "#0d4a5a", accent: "#38bdf8", grid: "#334155", sun: "#7dd3fc" },
  { skyTop: "#111827", skyBottom: "#1f2937", ridgeBack: "#1b3b36", ridgeFront: "#134e4a", accent: "#2dd4bf", grid: "#374151", sun: "#5eead4" },
  { skyTop: "#14161f", skyBottom: "#222736", ridgeBack: "#2c3552", ridgeFront: "#1e293b", accent: "#60a5fa", grid: "#3b4259", sun: "#93c5fd" },
  { skyTop: "#16141c", skyBottom: "#252233", ridgeBack: "#36314d", ridgeFront: "#262338", accent: "#34d399", grid: "#3f3a52", sun: "#6ee7b7" },
];

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

function randomPalette(): Palette {
  return PALETTES[randomInt(PALETTES.length)];
}

function scenicLayers(width: number, height: number, palette: Palette, seedShift: number): string {
  const sunX = 48 + ((seedShift * 37) % Math.max(80, width - 96));
  const sunY = 30 + ((seedShift * 17) % 34);
  const p1 = 70 + ((seedShift * 19) % 30);
  const p2 = 54 + ((seedShift * 29) % 36);
  const p3 = 68 + ((seedShift * 13) % 28);
  const b1 = 96 + ((seedShift * 23) % 24);
  const b2 = 82 + ((seedShift * 31) % 28);
  const dots: string[] = [];
  for (let i = 0; i < 8; i++) {
    const cx = 18 + ((seedShift * 43 + i * 37) % (width - 36));
    const cy = 14 + ((seedShift * 19 + i * 21) % Math.floor(height * 0.45));
    const r = (i % 3 === 0) ? 1.8 : 1.1;
    dots.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${palette.sun}" opacity="${0.35 + (i % 3) * 0.18}"/>`);
  }
  return `
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${palette.skyTop}"/>
        <stop offset="100%" stop-color="${palette.skyBottom}"/>
      </linearGradient>
    </defs>
    <rect width="${width}" height="${height}" fill="url(#sky)"/>
    <g stroke="${palette.grid}" stroke-width="0.6" opacity="0.35">
      <line x1="0" y1="39" x2="${width}" y2="39"/>
      <line x1="0" y1="78" x2="${width}" y2="78"/>
      <line x1="0" y1="117" x2="${width}" y2="117"/>
      <line x1="75" y1="0" x2="75" y2="${height}"/>
      <line x1="150" y1="0" x2="150" y2="${height}"/>
      <line x1="225" y1="0" x2="225" y2="${height}"/>
    </g>
    ${dots.join("")}
    <circle cx="${sunX}" cy="${sunY}" r="14" fill="${palette.sun}" opacity="0.22"/>
    <circle cx="${sunX}" cy="${sunY}" r="8" fill="${palette.sun}" opacity="0.72"/>
    <path d="M0 ${height} L0 ${p1} L${Math.round(width * 0.28)} ${p2} L${Math.round(width * 0.56)} ${p1 + 14} L${Math.round(width * 0.82)} ${p3} L${width} ${p1 + 6} L${width} ${height} Z" fill="${palette.ridgeBack}"/>
    <path d="M0 ${height} L0 ${b1} L${Math.round(width * 0.34)} ${b2} L${Math.round(width * 0.68)} ${b1 + 10} L${width} ${b2 + 8} L${width} ${height} Z" fill="${palette.ridgeFront}"/>
    <path d="M18 ${height - 22} Q ${Math.round(width * 0.5)} ${height - 46} ${width - 18} ${height - 20}" stroke="${palette.accent}" stroke-width="2" fill="none" opacity="0.65"/>
    <circle cx="${Math.round(width * 0.25)}" cy="${height - 28}" r="3.5" fill="${palette.accent}" opacity="0.85"/>
    <circle cx="${Math.round(width * 0.75)}" cy="${height - 28}" r="3.5" fill="${palette.sun}" opacity="0.85"/>
  `;
}

function jigsawPath(x: number, y: number, size: number): string {
  const tab = 8;
  const mid = size / 2;
  return [
    `M ${x} ${y}`,
    `L ${x + mid - tab} ${y}`,
    `C ${x + mid - tab} ${y - tab}, ${x + mid + tab} ${y - tab}, ${x + mid + tab} ${y}`,
    `L ${x + size} ${y}`,
    `L ${x + size} ${y + mid - tab}`,
    `C ${x + size + tab} ${y + mid - tab}, ${x + size + tab} ${y + mid + tab}, ${x + size} ${y + mid + tab}`,
    `L ${x + size} ${y + size}`,
    `L ${x} ${y + size}`,
    `Z`,
  ].join(" ");
}

export function generateSliderCaptcha() {
  const palette = randomPalette();
  const seed = randomInt(10, 999);
  const size = LOCAL_SLIDER_PIECE_SIZE;
  const targetX = randomInt(82, LOCAL_CAPTCHA_WIDTH - size - 24);
  const targetY = randomInt(24, LOCAL_CAPTCHA_HEIGHT - size - 22);
  const baseScene = scenicLayers(LOCAL_CAPTCHA_WIDTH, LOCAL_CAPTCHA_HEIGHT, palette, seed);
  const holePath = jigsawPath(targetX, targetY, size);

  const bgSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${LOCAL_CAPTCHA_WIDTH}" height="${LOCAL_CAPTCHA_HEIGHT}" viewBox="0 0 ${LOCAL_CAPTCHA_WIDTH} ${LOCAL_CAPTCHA_HEIGHT}">
    ${baseScene}
    <path d="${holePath}" fill="rgba(6,10,18,0.72)" stroke="#e2e8f0" stroke-width="1.5" stroke-dasharray="3 2"/>
  </svg>`;

  const pieceLocalPath = jigsawPath(6, targetY, size);
  const pieceWidth = size + 16;
  const pieceSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pieceWidth}" height="${LOCAL_CAPTCHA_HEIGHT}" viewBox="0 0 ${pieceWidth} ${LOCAL_CAPTCHA_HEIGHT}">
    <defs>
      <clipPath id="pieceClip"><path d="${pieceLocalPath}"/></clipPath>
    </defs>
    <g clip-path="url(#pieceClip)">
      <g transform="translate(${6 - targetX}, 0)">
        ${baseScene}
      </g>
    </g>
    <path d="${pieceLocalPath}" fill="none" stroke="${palette.accent}" stroke-width="2"/>
  </svg>`;

  return {
    targetX,
    targetY,
    width: LOCAL_CAPTCHA_WIDTH,
    height: LOCAL_CAPTCHA_HEIGHT,
    pieceWidth,
    maxSlideX: LOCAL_CAPTCHA_WIDTH - size - 12,
    bgDataUrl: svgDataUrl(bgSvg),
    pieceDataUrl: svgDataUrl(pieceSvg),
  };
}

export function generateWordClickCaptcha() {
  const palette = randomPalette();
  const seed = randomInt(10, 999);
  const baseScene = scenicLayers(LOCAL_CAPTCHA_WIDTH, LOCAL_CAPTCHA_HEIGHT, palette, seed);

  // Pick 4 distinct characters; first 3 are target prompt sequence.
  const pool = [...WORD_POOL];
  const chosen: string[] = [];
  for (let i = 0; i < 4; i++) {
    const idx = randomInt(pool.length);
    chosen.push(pool.splice(idx, 1)[0]);
  }

  // Place 4 glyphs in non-overlapping horizontal columns with vertical jitter.
  const colOrder = [0, 1, 2, 3].sort(() => randomInt(3) - 1);
  const glyphColors = ["#f8fafc", "#7dd3fc", "#5eead4", "#fde68a"];
  const placements: Array<{ char: string; x: number; y: number; angle: number; color: string }> = [];
  for (let i = 0; i < 4; i++) {
    const col = colOrder[i];
    const x = 36 + col * 68 + randomInt(-10, 11);
    const y = 42 + randomInt(0, 78);
    const angle = randomInt(-24, 25);
    placements.push({ char: chosen[i], x, y, angle, color: glyphColors[i % glyphColors.length] });
  }

  const glyphNodes = placements.map((item) => `
    <g transform="translate(${item.x}, ${item.y}) rotate(${item.angle})">
      <circle cx="0" cy="0" r="18" fill="rgba(9,11,15,0.46)" stroke="rgba(248,250,252,0.16)" stroke-width="1"/>
      <text x="0" y="7" text-anchor="middle" font-size="22" font-weight="700" font-family="system-ui, -apple-system, 'PingFang SC', 'Noto Sans CJK SC', sans-serif" fill="${item.color}">${item.char}</text>
    </g>
  `).join("");

  const bgSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${LOCAL_CAPTCHA_WIDTH}" height="${LOCAL_CAPTCHA_HEIGHT}" viewBox="0 0 ${LOCAL_CAPTCHA_WIDTH} ${LOCAL_CAPTCHA_HEIGHT}">
    ${baseScene}
    ${glyphNodes}
  </svg>`;

  const targets = placements.slice(0, 3).map(({ char, x, y }) => ({ char, x, y }));
  return {
    width: LOCAL_CAPTCHA_WIDTH,
    height: LOCAL_CAPTCHA_HEIGHT,
    promptChars: targets.map((t) => t.char),
    targets,
    bgDataUrl: svgDataUrl(bgSvg),
  };
}

export function generateRotateCaptcha() {
  const palette = randomPalette();
  const size = 148;
  const cx = size / 2;
  const cy = size / 2;
  const initialAngle = randomInt(55, 306); // guarantees non-trivial rotation needed

  // Clear upright geometric lighthouse / compass arrow + horizon mark
  const innerSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <defs>
      <clipPath id="disc"><circle cx="${cx}" cy="${cy}" r="62"/></clipPath>
      <linearGradient id="rsky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${palette.skyTop}"/>
        <stop offset="56%" stop-color="${palette.skyBottom}"/>
        <stop offset="56%" stop-color="${palette.ridgeFront}"/>
        <stop offset="100%" stop-color="${palette.ridgeBack}"/>
      </linearGradient>
    </defs>
    <g clip-path="url(#disc)">
      <rect width="${size}" height="${size}" fill="url(#rsky)"/>
      <line x1="0" y1="${cy + 10}" x2="${size}" y2="${cy + 10}" stroke="${palette.accent}" stroke-width="2" opacity="0.8"/>
      <polygon points="${cx},20 ${cx + 22},${cy + 10} ${cx - 22},${cy + 10}" fill="${palette.accent}" opacity="0.25"/>
      <path d="M ${cx} 24 L ${cx + 14} ${cy + 8} L ${cx} ${cy} L ${cx - 14} ${cy + 8} Z" fill="#f8fafc"/>
      <path d="M ${cx} 24 L ${cx + 14} ${cy + 8} L ${cx} ${cy} Z" fill="${palette.accent}"/>
      <rect x="${cx - 18}" y="${cy + 16}" width="36" height="6" rx="3" fill="#e2e8f0" opacity="0.85"/>
      <rect x="${cx - 10}" y="${cy + 27}" width="20" height="4" rx="2" fill="${palette.sun}" opacity="0.7"/>
      <circle cx="${cx - 32}" cy="44" r="5" fill="${palette.sun}" opacity="0.85"/>
    </g>
    <circle cx="${cx}" cy="${cy}" r="62" fill="none" stroke="${palette.accent}" stroke-width="2" opacity="0.75"/>
  </svg>`;

  return {
    size,
    initialAngle,
    targetAngle: (360 - initialAngle) % 360,
    imageDataUrl: svgDataUrl(innerSvg),
  };
}

export function generateConcatCaptcha() {
  const palette = randomPalette();
  const seed = randomInt(10, 999);
  const splitY = randomInt(64, 92);
  const targetX = randomInt(54, LOCAL_CAPTCHA_WIDTH - 64);
  const baseScene = scenicLayers(LOCAL_CAPTCHA_WIDTH, LOCAL_CAPTCHA_HEIGHT, palette, seed);
  // Add crisp vertical landmark bars across the seam so alignment is unmistakable
  const seamMarkers = `
    <g opacity="0.9">
      <rect x="66" y="28" width="12" height="98" rx="4" fill="${palette.accent}" opacity="0.78"/>
      <rect x="144" y="20" width="14" height="108" rx="4" fill="#f8fafc" opacity="0.85"/>
      <rect x="224" y="34" width="12" height="92" rx="4" fill="${palette.sun}" opacity="0.78"/>
    </g>
  `;
  const fullScene = baseScene + seamMarkers;

  const bottomSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${LOCAL_CAPTCHA_WIDTH}" height="${LOCAL_CAPTCHA_HEIGHT}" viewBox="0 0 ${LOCAL_CAPTCHA_WIDTH} ${LOCAL_CAPTCHA_HEIGHT}">
    ${fullScene}
  </svg>`;

  // Top slice shifted horizontally by -targetX (wrapped modulo width), so dragging slider by +targetX realigns it!
  const topSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${LOCAL_CAPTCHA_WIDTH}" height="${splitY}" viewBox="0 0 ${LOCAL_CAPTCHA_WIDTH} ${splitY}">
    <g transform="translate(${-targetX}, 0)">${fullScene}</g>
    <g transform="translate(${LOCAL_CAPTCHA_WIDTH - targetX}, 0)">${fullScene}</g>
    <line x1="0" y1="${splitY - 1}" x2="${LOCAL_CAPTCHA_WIDTH}" y2="${splitY - 1}" stroke="${palette.accent}" stroke-width="1.5"/>
  </svg>`;

  return {
    width: LOCAL_CAPTCHA_WIDTH,
    height: LOCAL_CAPTCHA_HEIGHT,
    splitY,
    targetX,
    maxSlideX: LOCAL_CAPTCHA_WIDTH,
    bgDataUrl: svgDataUrl(bottomSvg),
    topDataUrl: svgDataUrl(topSvg),
  };
}
