/**
 * Makes the other metal tones from one cut-out by recolouring only the metal.
 *
 * This is a plain colour adjustment of the shop's own photo (like a hue/tint change in a photo
 * editor). Nothing is generated or redrawn: diamonds and the shape stay exactly as photographed.
 * It works from a yellow or rose gold photo, where the metal is clearly coloured and the stones
 * are not. A white metal photo can't be recoloured reliably, because the metal and the diamonds
 * are both colourless.
 */
import sharp from "sharp";
import type { Tone } from "./tryon.shared";

/** Target hue (degrees) and saturation multiplier for each coloured metal. */
const TARGET: Record<Exclude<Tone, "white">, { hue: number; sat: number; minSat: number }> = {
  yellow: { hue: 42, sat: 1.05, minSat: 0.38 },
  rose: { hue: 14, sat: 0.85, minSat: 0.3 },
};

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return [h, s, l];
}

function hueToRgb(p: number, q: number, t: number): number {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hk = h / 360;
  return [hueToRgb(p, q, hk + 1 / 3), hueToRgb(p, q, hk), hueToRgb(p, q, hk - 1 / 3)];
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** True when the cut-out's metal is coloured enough (yellow or rose) to recolour from. */
export function canRecolorFrom(tone: Tone): boolean {
  return tone === "yellow" || tone === "rose";
}

export async function recolorMetal(png: Buffer, to: Tone): Promise<Buffer> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const out = Buffer.from(data);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] === 0) continue;
    const r = out[i] / 255;
    const g = out[i + 1] / 255;
    const b = out[i + 2] / 255;
    const [h, s, l] = rgbToHsl(r, g, b);
    // Metal = warm, clearly coloured pixels. Diamonds and highlights are near-colourless and stay as they are.
    const warm = h <= 70 || h >= 340 ? 1 : 1 - smoothstep(70, 95, h);
    const weight = smoothstep(0.1, 0.28, s) * warm;
    if (weight <= 0) continue;
    let nr: number;
    let ng: number;
    let nb: number;
    if (to === "white") {
      // White gold / platinum: neutral, slightly cool and a little brighter.
      const v = Math.min(1, l * 1.06 + 0.03);
      nr = v * 0.98;
      ng = v * 0.99;
      nb = Math.min(1, v * 1.02);
    } else {
      const t = TARGET[to];
      [nr, ng, nb] = hslToRgb(t.hue, Math.min(1, Math.max(s * t.sat, t.minSat * weight)), l);
    }
    out[i] = Math.round((r + (nr - r) * weight) * 255);
    out[i + 1] = Math.round((g + (ng - g) * weight) * 255);
    out[i + 2] = Math.round((b + (nb - b) * weight) * 255);
  }
  return sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
}
