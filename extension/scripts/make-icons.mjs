// Generates the PNG icons (blue rounded square with a white up arrow). No dependencies.
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
function png(size) {
  const S = 4; // supersampling
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const r = 0.22; // corner radius (fraction)
  const inside = (x, y) => {
    // rounded square
    const cx = Math.min(Math.max(x, r), 1 - r), cy = Math.min(Math.max(y, r), 1 - r);
    if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) return 0;
    // arrow: shaft + head (white)
    const shaft = Math.abs(x - 0.5) < 0.085 && y > 0.40 && y < 0.80;
    const head = y > 0.18 && y < 0.48 && Math.abs(x - 0.5) < (y - 0.18) * 1.05;
    return shaft || head ? 2 : 1;
  };
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let bg = 0, fg = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const v = inside((x + (sx + 0.5) / S) / size, (y + (sy + 0.5) / S) / size);
        if (v === 1) bg++; else if (v === 2) fg++;
      }
      const n = S * S, a = (bg + fg) / n, f = bg + fg ? fg / (bg + fg) : 0;
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = Math.round(0x2f + (255 - 0x2f) * f);
      raw[o + 1] = Math.round(0x6f + (255 - 0x6f) * f);
      raw[o + 2] = Math.round(0xdb + (255 - 0xdb) * f);
      raw[o + 3] = Math.round(255 * a);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const out = new URL("../static/icons/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const s of [16, 32, 48, 128]) writeFileSync(new URL(`icon-${s}.png`, out), png(s));
console.log("icons written");
