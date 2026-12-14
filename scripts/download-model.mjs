// Downloads the BiRefNet-lite background-removal model (MIT licence) used by the admin cut-out tool.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const URL =
  "https://github.com/danielgatis/rembg/releases/download/v0.0.0/BiRefNet-general-bb_swin_v1_tiny-epoch_232.onnx";
const MD5 = "4fab47adc4ff364be1713e97b7e66334";
const target = process.env.TRYON_MODEL_PATH || path.resolve("models", "birefnet-general-lite.onnx");

function md5(file) {
  return crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex");
}

if (fs.existsSync(target) && md5(target) === MD5) {
  console.log(`Model already present: ${target}`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(target), { recursive: true });
console.log("Downloading background-removal model (~224 MB)…");
const res = await fetch(URL);
if (!res.ok) throw new Error(`Download failed: ${res.status}`);
const buf = Buffer.from(await res.arrayBuffer());
fs.writeFileSync(target, buf);
if (md5(target) !== MD5) {
  fs.unlinkSync(target);
  throw new Error("Model checksum mismatch; download removed.");
}
console.log(`Saved ${target}`);
