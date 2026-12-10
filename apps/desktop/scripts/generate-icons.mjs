import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function blendOver(dst, idx, r, g, b, a) {
  const srcA = clamp(a, 0, 1);
  if (srcA <= 0) return;
  const dstA = dst[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  dst[idx] = Math.round((r * srcA + dst[idx] * dstA * (1 - srcA)) / outA);
  dst[idx + 1] = Math.round((g * srcA + dst[idx + 1] * dstA * (1 - srcA)) / outA);
  dst[idx + 2] = Math.round((b * srcA + dst[idx + 2] * dstA * (1 - srcA)) / outA);
  dst[idx + 3] = Math.round(outA * 255);
}

/** Renders the ThoughtTour compass-graph badge at any square pixel resolution. */
function renderIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.6 / size;

  const n1 = [-0.24, 0.20];
  const n2 = [0.02, -0.02];
  const n3 = [0.25, -0.22];

  for (let py = 0; py < size; py++) {
    const y = ((py + 0.5) / size) * 2 - 1;
    for (let px = 0; px < size; px++) {
      const x = ((px + 0.5) / size) * 2 - 1;
      const idx = (py * size + px) * 4;

      const boxDist = sdRoundedBox(x, y, 0.88, 0.88, 0.26);
      const boxAlpha = 1 - smoothstep(-aa, aa, boxDist);
      if (boxAlpha <= 0) continue;

      const grad = clamp((x * 0.35 - y * 0.55 + 0.9) * 0.55, 0, 1);
      const glow = Math.exp(-((x - 0.1) * (x - 0.1) + (y + 0.12) * (y + 0.12)) * 2.8);
      const bgR = 11 + grad * 10 + glow * 14;
      const bgG = 24 + grad * 28 + glow * 42;
      const bgB = 26 + grad * 26 + glow * 34;
      blendOver(rgba, idx, bgR, bgG, bgB, boxAlpha);

      const borderAlpha =
        (1 - smoothstep(0, aa * 1.4, Math.abs(boxDist + 0.032) - 0.012)) * boxAlpha * 0.45;
      blendOver(rgba, idx, 138, 218, 195, borderAlpha);

      const ringDist = Math.abs(Math.hypot(x, y) - 0.54) - 0.026;
      const ringAlpha = (1 - smoothstep(-aa, aa, ringDist)) * boxAlpha * 0.55;
      blendOver(rgba, idx, 138, 218, 195, ringAlpha);

      const seg1 = sdSegment(x, y, n1[0], n1[1], n2[0], n2[1]) - 0.036;
      const seg2 = sdSegment(x, y, n2[0], n2[1], n3[0], n3[1]) - 0.036;
      const trailAlpha = (1 - smoothstep(-aa, aa, Math.min(seg1, seg2))) * boxAlpha * 0.92;
      blendOver(rgba, idx, 94, 234, 212, trailAlpha);

      const d1 = Math.hypot(x - n1[0], y - n1[1]) - 0.095;
      blendOver(rgba, idx, 251, 191, 36, (1 - smoothstep(-aa, aa, d1)) * boxAlpha);

      const d2 = Math.hypot(x - n2[0], y - n2[1]) - 0.11;
      blendOver(rgba, idx, 52, 211, 153, (1 - smoothstep(-aa, aa, d2)) * boxAlpha);

      const d3 = Math.hypot(x - n3[0], y - n3[1]) - 0.12;
      blendOver(rgba, idx, 236, 253, 245, (1 - smoothstep(-aa, aa, d3)) * boxAlpha);
    }
  }
  return rgba;
}

/** Builds a Windows multi-size .ico container wrapping PNG frames (16/32/48/256). */
function encodeIco(pngFrames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngFrames.length, 4);

  const dirEntries = [];
  let offset = 6 + pngFrames.length * 16;
  for (const { size, data } of pngFrames) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += data.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngFrames.map((f) => f.data)]);
}

/** Builds a macOS Apple Icon Image (.icns) container wrapping PNG icon blocks (ic07/ic08/ic09). */
function encodeIcns(entries) {
  const chunks = entries.map(({ tag, data }) => {
    const head = Buffer.alloc(8);
    head.write(tag, 0, 4, "ascii");
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const totalLen = 8 + chunks.reduce((sum, buf) => sum + buf.length, 0);
  const header = Buffer.alloc(8);
  header.write("icns", 0, 4, "ascii");
  header.writeUInt32BE(totalLen, 4);
  return Buffer.concat([header, ...chunks]);
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <radialGradient id="bg" cx="55%" cy="44%" r="65%">
      <stop offset="0%" stop-color="#1d4944"/>
      <stop offset="100%" stop-color="#0b181a"/>
    </radialGradient>
  </defs>
  <rect x="30" y="30" width="452" height="452" rx="112" fill="url(#bg)" stroke="#8adac3" stroke-opacity="0.45" stroke-width="8"/>
  <circle cx="256" cy="256" r="138" fill="none" stroke="#8adac3" stroke-opacity="0.55" stroke-width="14"/>
  <path d="M194 307 L261 251 L320 200" fill="none" stroke="#5eead4" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="194" cy="307" r="24" fill="#fbbf24"/>
  <circle cx="261" cy="251" r="28" fill="#34d399"/>
  <circle cx="320" cy="200" r="30" fill="#ecfdf5"/>
</svg>
`;

export async function ensureTauriIcons(desktopRoot) {
  const iconsDir = join(desktopRoot, "src-tauri", "icons");
  await mkdir(iconsDir, { recursive: true });

  const png16 = encodePng(16, 16, renderIconRgba(16));
  const png32 = encodePng(32, 32, renderIconRgba(32));
  const png48 = encodePng(48, 48, renderIconRgba(48));
  const png128 = encodePng(128, 128, renderIconRgba(128));
  const png256 = encodePng(256, 256, renderIconRgba(256));
  const png512 = encodePng(512, 512, renderIconRgba(512));

  const icoBuffer = encodeIco([
    { size: 16, data: png16 },
    { size: 32, data: png32 },
    { size: 48, data: png48 },
    { size: 256, data: png256 }
  ]);
  const icnsBuffer = encodeIcns([
    { tag: "ic07", data: png128 },
    { tag: "ic08", data: png256 },
    { tag: "ic09", data: png512 }
  ]);

  await Promise.all([
    writeFile(join(iconsDir, "32x32.png"), png32),
    writeFile(join(iconsDir, "128x128.png"), png128),
    writeFile(join(iconsDir, "128x128@2x.png"), png256),
    writeFile(join(iconsDir, "icon.png"), png512),
    writeFile(join(iconsDir, "icon.ico"), icoBuffer),
    writeFile(join(iconsDir, "icon.icns"), icnsBuffer),
    writeFile(join(iconsDir, "icon.svg"), ICON_SVG, "utf8")
  ]);

  return { iconsDir };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
  const out = await ensureTauriIcons(desktopRoot);
  console.log(`Generated Tauri icons in ${out.iconsDir}`);
}
