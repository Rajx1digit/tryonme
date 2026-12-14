/**
 * Automatic background removal for try-on product photos.
 *
 * Uses BiRefNet (MIT licence) through ONNX Runtime on the app server. The model
 * only predicts which pixels belong to the jewelry; the output keeps the
 * original photo pixels untouched and only adds transparency, so the piece
 * itself is never redrawn or altered.
 */
import path from "node:path";
import fs from "node:fs";
import sharp from "sharp";
import * as ort from "onnxruntime-node";

const MODEL_SIZE = 1024;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const MAX_OUTPUT_SIDE = 1200;

export type JewelryType = "earring" | "pendant" | "ring";

export interface CutoutResult {
  png: Buffer;
  width: number;
  height: number;
  /** True when a photo of a pair was split and only one piece was kept. */
  splitPair: boolean;
  /** True when the upload already had transparency and the model was skipped. */
  alreadyTransparent: boolean;
}

let sessionPromise: Promise<ort.InferenceSession> | null = null;

function modelPath() {
  return (
    process.env.TRYON_MODEL_PATH ||
    path.resolve(process.cwd(), "models", "birefnet-general-lite.onnx")
  );
}

function getSession() {
  if (!sessionPromise) {
    const file = modelPath();
    if (!fs.existsSync(file)) {
      throw new Error(
        `Background-removal model not found at ${file}. Run "npm run model:download".`,
      );
    }
    sessionPromise = ort.InferenceSession.create(file, {
      graphOptimizationLevel: "all",
      enableCpuMemArena: false,
      enableMemPattern: false,
      executionMode: "sequential",
    });
    sessionPromise.catch(() => {
      sessionPromise = null;
    });
  }
  return sessionPromise;
}

/** Predict an alpha mask (0-255) at the original image size. */
async function predictMask(
  rgb: Buffer,
  width: number,
  height: number,
): Promise<Buffer> {
  const session = await getSession();

  const resized = await sharp(rgb, { raw: { width, height, channels: 3 } })
    .resize(MODEL_SIZE, MODEL_SIZE, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer();

  let max = 1;
  for (let i = 0; i < resized.length; i++) if (resized[i] > max) max = resized[i];

  const plane = MODEL_SIZE * MODEL_SIZE;
  const tensorData = new Float32Array(3 * plane);
  for (let c = 0; c < 3; c++) {
    const lookup = new Float32Array(256);
    for (let v = 0; v < 256; v++) lookup[v] = (v / max - MEAN[c]) / STD[c];
    for (let p = 0; p < plane; p++) {
      tensorData[c * plane + p] = lookup[resized[p * 3 + c]];
    }
  }

  const input = new ort.Tensor("float32", tensorData, [1, 3, MODEL_SIZE, MODEL_SIZE]);
  const outputs = await session.run({ [session.inputNames[0]]: input });
  const out = outputs[session.outputNames[0]].data as Float32Array;

  // Sigmoid, then stretch to the full 0-255 range (same as rembg).
  const prob = new Float32Array(plane);
  let lo = Infinity;
  let hi = -Infinity;
  for (let p = 0; p < plane; p++) {
    const s = 1 / (1 + Math.exp(-out[p]));
    prob[p] = s;
    if (s < lo) lo = s;
    if (s > hi) hi = s;
  }
  const range = hi - lo || 1;
  const small = Buffer.alloc(plane);
  for (let p = 0; p < plane; p++) {
    small[p] = Math.round(((prob[p] - lo) / range) * 255);
  }

  return sharp(small, { raw: { width: MODEL_SIZE, height: MODEL_SIZE, channels: 1 } })
    .resize(width, height, { fit: "fill", kernel: "lanczos3" })
    .extractChannel(0)
    .raw()
    .toBuffer();
}

/** Drop faint mask values (soft shadows / reflections) and keep edges smooth. */
function cleanMask(mask: Buffer) {
  for (let i = 0; i < mask.length; i++) {
    const v = mask[i];
    if (v < 24) mask[i] = 0;
    else if (v > 235) mask[i] = 255;
  }
}

/**
 * If the photo shows a pair side by side, keep the left piece only.
 * Looks for a fully transparent vertical gap that separates two solid regions.
 */
function findPairSplit(alpha: Buffer, width: number, height: number): number | null {
  const colMass = new Float64Array(width);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) if (alpha[row + x] > 64) colMass[x] += 1;
  }
  let first = -1;
  let last = -1;
  for (let x = 0; x < width; x++) {
    if (colMass[x] > 0) {
      if (first < 0) first = x;
      last = x;
    }
  }
  if (first < 0) return null;

  const span = last - first;
  const minGap = Math.max(4, Math.round(span * 0.015));
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  for (let x = first; x <= last; x++) {
    const empty = colMass[x] <= 1;
    if (empty && runStart < 0) runStart = x;
    if ((!empty || x === last) && runStart >= 0) {
      const len = x - runStart;
      const mid = runStart + len / 2;
      const rel = (mid - first) / span;
      if (len >= minGap && rel > 0.25 && rel < 0.75 && len > bestLen) {
        bestStart = runStart;
        bestLen = len;
      }
      runStart = -1;
    }
  }
  if (bestStart < 0) return null;

  let left = 0;
  let right = 0;
  for (let x = first; x < bestStart; x++) left += colMass[x];
  for (let x = bestStart + bestLen; x <= last; x++) right += colMass[x];
  const ratio = Math.min(left, right) / Math.max(left, right);
  // Both sides must be similarly sized to count as a pair.
  if (ratio < 0.5) return null;
  return bestStart + Math.floor(bestLen / 2);
}

// Run one cut-out at a time so memory use stays predictable on a small server.
let queue: Promise<unknown> = Promise.resolve();

export function removeBackground(input: Buffer, type: JewelryType): Promise<CutoutResult> {
  const job = queue.then(() => removeBackgroundNow(input, type));
  queue = job.catch(() => undefined);
  return job;
}

async function removeBackgroundNow(input: Buffer, type: JewelryType): Promise<CutoutResult> {
  const base = sharp(input, { failOn: "none" }).rotate();
  const { data, info } = await base
    .clone()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const pixels = width * height;

  // Skip the model when the merchant already uploaded a transparent cutout.
  let transparentPixels = 0;
  for (let p = 0; p < pixels; p++) if (data[p * 4 + 3] < 250) transparentPixels++;
  const alreadyTransparent = transparentPixels > pixels * 0.05;

  const rgba = Buffer.from(data);
  if (!alreadyTransparent) {
    const rgb = Buffer.alloc(pixels * 3);
    for (let p = 0; p < pixels; p++) {
      rgb[p * 3] = data[p * 4];
      rgb[p * 3 + 1] = data[p * 4 + 1];
      rgb[p * 3 + 2] = data[p * 4 + 2];
    }
    const mask = await predictMask(rgb, width, height);
    cleanMask(mask);
    for (let p = 0; p < pixels; p++) rgba[p * 4 + 3] = mask[p];
  }

  let image = sharp(rgba, { raw: { width, height, channels: 4 } });
  let splitPair = false;

  if (type === "earring") {
    const alpha = Buffer.alloc(pixels);
    for (let p = 0; p < pixels; p++) alpha[p] = rgba[p * 4 + 3];
    const split = findPairSplit(alpha, width, height);
    if (split !== null) {
      splitPair = true;
      image = sharp(
        await image.extract({ left: 0, top: 0, width: split, height }).raw().toBuffer(),
        { raw: { width: split, height, channels: 4 } },
      );
    }
  }

  // Trim the empty border, then cap the size.
  const trimmed = await image
    .png()
    .toBuffer()
    .then((buf) => sharp(buf).trim({ threshold: 1 }).png().toBuffer());

  const png = await sharp(trimmed)
    .resize(MAX_OUTPUT_SIDE, MAX_OUTPUT_SIDE, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
  const meta = await sharp(png).metadata();

  return {
    png,
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    splitPair,
    alreadyTransparent,
  };
}
