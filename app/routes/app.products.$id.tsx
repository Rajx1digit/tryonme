import { useEffect, useState, type CSSProperties } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { removeBackground } from "../lib/cutout.server";
import { canRecolorFrom, recolorMetal } from "../lib/recolor.server";
import { deleteConfig, deleteFiles, getProduct, saveConfig, uploadModel, uploadPng } from "../lib/tryon.server";
import {
  DEFAULT_WIDTH_MM,
  emptyConfig,
  guessType,
  hasTryOn,
  parseTryOnType,
  toneForMaterial,
  TONES,
  type Tone,
  type TryOnConfig,
  type TryOnType,
} from "../lib/tryon.shared";

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_MODEL_BYTES = 50 * 1024 * 1024;
const TONE_LABEL: Record<Tone, string> = { white: "White", yellow: "Yellow", rose: "Rose" };

function productGid(id: string | undefined) {
  if (!id || !/^\d+$/.test(id)) throw new Response("Not found", { status: 404 });
  return `gid://shopify/Product/${id}`;
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const product = await getProduct(admin, productGid(params.id));
  if (!product) throw new Response("Product not found", { status: 404 });
  const suggestedType = guessType(`${product.productType} ${product.tags.join(" ")} ${product.title}`);
  return { product, suggestedType };
};

type ActionResult = {
  ok: boolean;
  saved: Tone[];
  removed: Tone[];
  errors: string[];
  notes: string[];
};

export const action = async ({ request, params }: ActionFunctionArgs): Promise<ActionResult> => {
  const { admin } = await authenticate.admin(request);
  const id = productGid(params.id);
  const product = await getProduct(admin, id);
  if (!product) throw new Response("Product not found", { status: 404 });

  const form = await request.formData();
  const result: ActionResult = { ok: true, saved: [], removed: [], errors: [], notes: [] };

  if (form.get("intent") === "disable") {
    const fileIds = [
      ...TONES.map((t) => product.config?.tones?.[t]?.fileId),
      product.config?.model?.fileId,
    ].filter(Boolean) as string[];
    await deleteConfig(admin, id);
    await deleteFiles(admin, fileIds).catch((e) => console.warn("[tryon] file cleanup", e));
    result.removed = [...TONES];
    result.notes.push("Try-on turned off for this product.");
    return result;
  }

  const type: TryOnType = parseTryOnType(form.get("type"));
  const config: TryOnConfig = product.config
    ? { ...product.config, tones: { ...product.config.tones } }
    : emptyConfig(type);
  const typeChanged = config.type !== type;
  config.type = type;
  config.version = 1;

  const widthMm = Number(form.get("widthMm"));
  config.widthMm = widthMm > 0 && widthMm < 200 ? widthMm : DEFAULT_WIDTH_MM[type];
  if (type === "pendant") {
    const dropMm = Number(form.get("dropMm"));
    config.dropMm = dropMm > 0 && dropMm < 300 ? dropMm : undefined;
    config.includesChain = form.get("includesChain") === "1";
  } else {
    delete config.dropMm;
    delete config.includesChain;
  }

  const allowedSources = new Set(product.images.map((i) => i.url));
  const staleFileIds: string[] = [];
  const cutThisRound: Partial<Record<Tone, Buffer>> = {};

  for (const tone of TONES) {
    const existing = config.tones[tone];
    if (form.get(`remove_${tone}`) === "1") {
      if (existing) {
        staleFileIds.push(existing.fileId);
        delete config.tones[tone];
        result.removed.push(tone);
      }
      continue;
    }

    let input: Buffer | null = null;
    let source = "";
    const file = form.get(`file_${tone}`);
    const src = String(form.get(`src_${tone}`) || "");
    try {
      if (file && typeof file === "object" && file.size > 0) {
        if (file.size > MAX_UPLOAD_BYTES) throw new Error("the photo is larger than 20 MB");
        input = Buffer.from(await file.arrayBuffer());
        source = file.name;
      } else if (src) {
        // Only allow this product's own photos (no arbitrary URLs).
        if (!allowedSources.has(src)) throw new Error("that product photo was not found");
        const res = await fetch(src);
        if (!res.ok) throw new Error(`could not download the product photo (${res.status})`);
        input = Buffer.from(await res.arrayBuffer());
        source = src.split("/").pop()?.split("?")[0] || "product photo";
      }
      if (!input) continue;

      const cut = await removeBackground(input, type);
      const uploaded = await uploadPng(
        admin,
        cut.png,
        `tryon-${product.handle}-${tone}.png`,
        `${product.title} – ${TONE_LABEL[tone]} try-on cut-out`,
      );
      if (existing) staleFileIds.push(existing.fileId);
      cutThisRound[tone] = cut.png;
      config.tones[tone] = {
        url: uploaded.url,
        fileId: uploaded.fileId,
        width: cut.width,
        height: cut.height,
        source,
        updatedAt: new Date().toISOString(),
      };
      result.saved.push(tone);
      if (cut.splitPair) {
        result.notes.push(`${TONE_LABEL[tone]}: the photo showed a pair, so one earring was kept.`);
      }
      if (cut.alreadyTransparent) {
        result.notes.push(`${TONE_LABEL[tone]}: the photo already had a transparent background, so it was used as is.`);
      }
    } catch (e) {
      console.error("[tryon] tone", tone, e);
      result.ok = false;
      result.errors.push(`${TONE_LABEL[tone]}: ${(e as Error).message}`);
    }
  }

  // Rings: optional 3D model from the CAD file.
  if (type !== "ring" && config.model) {
    staleFileIds.push(config.model.fileId);
    delete config.model;
  } else if (type === "ring") {
    try {
      await handleModel();
    } catch (e) {
      console.error("[tryon] 3D model", e);
      result.ok = false;
      result.errors.push(`3D model: ${(e as Error).message}`);
    }
  }

  async function handleModel() {
    if (form.get("remove_model") === "1" && config.model) {
      staleFileIds.push(config.model.fileId);
      delete config.model;
      result.notes.push("3D model removed. The photos are used again.");
      return;
    }
    const offered = TONES.filter((t) => form.get(`modelTone_${t}`) === "1");
    const file = form.get("model_file");
    if (file && typeof file === "object" && file.size > 0) {
      if (!/\.glb$/i.test(file.name)) throw new Error("the 3D file was not converted. Choose it again and wait for “Converted” before saving.");
      if (file.size > MAX_MODEL_BYTES) throw new Error("the 3D file is larger than 50 MB. Export it with fewer details or compress it.");
      const glb = Buffer.from(await file.arrayBuffer());
      if (glb.subarray(0, 4).toString("ascii") !== "glTF") throw new Error("that file is not a valid .glb file.");
      const uploaded = await uploadModel(admin, glb, `tryon-${product!.handle}.glb`, `${product!.title} – 3D try-on model`);
      if (config.model) staleFileIds.push(config.model.fileId);
      config.model = {
        url: uploaded.url,
        fileId: uploaded.fileId,
        filename: file.name,
        updatedAt: new Date().toISOString(),
        tones: offered.length ? offered : [...TONES],
      };
      result.notes.push("3D model saved. Shoppers now see the 3D ring on their finger.");
    } else if (config.model && offered.length) {
      config.model = { ...config.model, tones: offered };
    }
  }

  if (form.get("autoTones") === "1") {
    try {
      await fillAutoTones();
    } catch (e) {
      console.error("[tryon] auto tones", e);
      result.ok = false;
      result.errors.push(`Automatic colours: ${(e as Error).message}`);
    }
  }

  async function fillAutoTones() {
    // Use a real (not auto-made) yellow or rose photo as the source.
    const sourceTone = (["yellow", "rose"] as Tone[]).find(
      (t) => config.tones[t] && !config.tones[t]!.auto && canRecolorFrom(t),
    );
    if (!sourceTone) {
      if (config.tones.white && !config.tones.yellow && !config.tones.rose) {
        result.notes.push(
          "Automatic colours need a yellow or rose gold photo. From a white metal photo the metal and the diamonds can't be told apart.",
        );
      }
      return;
    }
    const sourceChanged = !!cutThisRound[sourceTone];
    let sourcePng = cutThisRound[sourceTone];
    for (const tone of TONES) {
      if (tone === sourceTone || result.removed.includes(tone)) continue;
      const existing = config.tones[tone];
      if (existing && !existing.auto) continue; // a real photo always wins
      if (existing?.auto && !sourceChanged) continue; // already made from this photo
      if (!sourcePng) {
        const res = await fetch(config.tones[sourceTone]!.url);
        if (!res.ok) throw new Error(`could not read the ${TONE_LABEL[sourceTone]} cut-out (${res.status})`);
        sourcePng = Buffer.from(await res.arrayBuffer());
      }
      const png = await recolorMetal(sourcePng, tone);
      const meta = config.tones[sourceTone]!;
      const uploaded = await uploadPng(
        admin,
        png,
        `tryon-${product!.handle}-${tone}.png`,
        `${product!.title} – ${TONE_LABEL[tone]} try-on cut-out (recoloured from ${TONE_LABEL[sourceTone]})`,
      );
      if (existing) staleFileIds.push(existing.fileId);
      config.tones[tone] = {
        url: uploaded.url,
        fileId: uploaded.fileId,
        width: meta.width,
        height: meta.height,
        source: `Recoloured from the ${TONE_LABEL[sourceTone]} photo`,
        updatedAt: new Date().toISOString(),
        auto: true,
      };
      result.saved.push(tone);
      result.notes.push(`${TONE_LABEL[tone]}: made from the ${TONE_LABEL[sourceTone]} photo by changing only the metal colour.`);
    }
  }

  if (typeChanged && Object.keys(config.tones).length && !result.saved.length) {
    result.notes.push("You changed the jewelry type. Re-upload the photos so they are cut out for the new type.");
  }

  if (hasTryOn(config)) {
    await saveConfig(admin, id, config);
  } else if (product.config) {
    await deleteConfig(admin, id);
  }
  await deleteFiles(admin, staleFileIds).catch((e) => console.warn("[tryon] file cleanup", e));
  return result;
};

export default function ProductTryOn() {
  const { product, suggestedType } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const config = product.config;
  const [type, setType] = useState<TryOnType>(config?.type ?? suggestedType);
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data) {
      if (fetcher.data.ok) shopify.toast.show("Try-on saved");
      else shopify.toast.show("Some photos could not be saved", { isError: true });
    }
  }, [fetcher.state, fetcher.data, shopify]);

  // Re-mount the form (clearing chosen files) whenever the saved settings change.
  const formKey = JSON.stringify([
    config?.type,
    config?.widthMm,
    TONES.map((t) => config?.tones?.[t]?.updatedAt ?? ""),
    config?.model?.updatedAt ?? "",
    config?.model?.tones?.join(",") ?? "",
  ]);
  const model = config?.type === "ring" ? config.model : undefined;
  const available = model?.url ? model.tones : TONES.filter((t) => config?.tones?.[t]?.url);
  const materialOption =
    product.options.find((o) => /material|metal/i.test(o.name)) ?? product.options[0];

  return (
    <s-page heading={product.title}>
      <s-link slot="breadcrumb-actions" href="/app">
        Try On Me
      </s-link>

      {fetcher.data?.errors?.length ? (
        <s-banner tone="critical" heading="Some photos could not be saved">
          {fetcher.data.errors.map((e) => (
            <s-paragraph key={e}>{e}</s-paragraph>
          ))}
        </s-banner>
      ) : null}
      {fetcher.data?.notes?.length ? (
        <s-banner tone="info">
          {fetcher.data.notes.map((n) => (
            <s-paragraph key={n}>{n}</s-paragraph>
          ))}
        </s-banner>
      ) : null}

      <fetcher.Form method="post" encType="multipart/form-data" key={formKey}>
        <s-section heading="Jewelry type and size">
          <div style={grid2}>
            <label style={field}>
              <span style={labelText}>Type</span>
              <select
                name="type"
                value={type}
                onChange={(e) => setType(e.target.value as TryOnType)}
                style={inputStyle}
              >
                <option value="earring">Earrings (shown on both ears)</option>
                <option value="pendant">Pendant / necklace</option>
                <option value="ring">Ring / wedding band (shown on the ring finger)</option>
              </select>
            </label>
            <label style={field}>
              <span style={labelText}>
                {type === "earring"
                  ? "Width of one earring (mm)"
                  : type === "pendant"
                    ? "Width of the pendant (mm)"
                    : "Ring width seen from the top (mm)"}
              </span>
              <input
                type="number"
                name="widthMm"
                min={1}
                max={199}
                step={0.5}
                defaultValue={config?.widthMm ?? DEFAULT_WIDTH_MM[type]}
                style={inputStyle}
              />
              <span style={help}>
                {type === "ring"
                  ? "Outside width of the ring from side to side, seen from above (about 20 mm for most rings). The ring is sized to the shopper's finger."
                  : "The widest part, measured straight on. This sets the true size on the shopper."}
              </span>
            </label>
            {type === "pendant" && (
              <>
                <label style={field}>
                  <span style={labelText}>Drop below the neck (mm, optional)</span>
                  <input
                    type="number"
                    name="dropMm"
                    min={1}
                    max={299}
                    step={1}
                    defaultValue={config?.dropMm ?? ""}
                    placeholder="Theme default"
                    style={inputStyle}
                  />
                  <span style={help}>Longer chains hang lower. Leave empty to use the theme setting.</span>
                </label>
                <label style={{ ...field, flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <input type="checkbox" name="includesChain" value="1" defaultChecked={!!config?.includesChain} />
                  <span>The photo already shows the chain (otherwise a fine chain is drawn for you)</span>
                </label>
              </>
            )}
          </div>
        </s-section>

        {type === "ring" && (
          <s-section heading="3D ring (most realistic)">
            <s-paragraph>
              Upload the ring&apos;s 3D file made from its CAD design: <strong>.obj, .fbx, .stl or .glb</strong>. It
              is converted automatically. Shoppers then see a real 3D ring on their finger: the
              back of the band hides behind the finger and the metal and stones catch the light as they move. The metal
              colour is set for each tone below, so no photos are needed. Keep the model in its normal CAD position,
              in millimetres.
            </s-paragraph>
            {model?.url ? (
              <s-paragraph>
                <s-badge tone="success">3D model in use</s-badge> {model.filename}
              </s-paragraph>
            ) : null}
            <div style={{ display: "grid", gap: 10, marginTop: 8 }}>
              <ModelFileInput />
              <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13 }}>
                <span>Tones offered:</span>
                {TONES.map((t) => (
                  <label key={t} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      name={`modelTone_${t}`}
                      value="1"
                      defaultChecked={model?.tones ? model.tones.includes(t) : true}
                    />
                    {TONE_LABEL[t]}
                  </label>
                ))}
              </div>
              {model?.url ? (
                <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
                  <input type="checkbox" name="remove_model" value="1" /> Remove the 3D model (use the photos instead)
                </label>
              ) : null}
            </div>
          </s-section>
        )}

        <s-section heading="Photos by metal tone">
          <s-paragraph>
            {type === "ring"
              ? "Use the ring's main front photo on a plain background (the usual studio shot). Side or on-hand photos won't work."
              : "Upload a front-facing photo for each tone you sell, or pick one of this product\u2019s photos."}{" "}
            The background is removed automatically on save. Only the jewelry is kept; it is not
            redrawn or changed. Leave a tone empty if you don&apos;t offer it.
          </s-paragraph>
          <div style={toneGrid}>
            {TONES.map((tone) => (
              <ToneCard
                key={tone}
                tone={tone}
                current={config?.tones?.[tone]?.url}
                images={product.images}
              />
            ))}
          </div>
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 12 }}>
            <input type="checkbox" name="autoTones" value="1" defaultChecked />
            <span>
              <strong>Make the missing tones automatically.</strong> From a yellow or rose gold photo, the other
              tones are made by changing only the metal colour of your photo. Diamonds and shape stay exactly as
              photographed. A photo you upload for a tone always replaces the automatic one.
            </span>
          </label>
        </s-section>

        <s-section heading="Which tone shoppers see first">
          {available.length === 0 ? (
            <s-paragraph>Upload at least one photo to turn on the try-on for this product.</s-paragraph>
          ) : materialOption ? (
            <div style={{ display: "grid", gap: 4 }}>
              {materialOption.values.map((v) => (
                <div key={v} style={{ fontSize: 13 }}>
                  {v} → <strong>{TONE_LABEL[toneForMaterial(v, available) as Tone]}</strong>
                </div>
              ))}
              <span style={help}>Shoppers can switch to any other uploaded tone inside the try-on.</span>
            </div>
          ) : (
            <s-paragraph>Shoppers start with {TONE_LABEL[available[0]]} and can switch tones.</s-paragraph>
          )}
        </s-section>

        <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "16px 0", flexWrap: "wrap" }}>
          <button type="submit" name="intent" value="save" disabled={busy} style={primaryButton}>
            {busy ? "Saving…" : "Save"}
          </button>
          {busy && (
            <span style={help}>Removing backgrounds takes about 10 to 20 seconds per photo.</span>
          )}
          {config && !busy && (
            <button
              type="submit"
              name="intent"
              value="disable"
              style={dangerButton}
              onClick={(e) => {
                if (!window.confirm("Turn off try-on for this product and delete its cut-out photos?")) {
                  e.preventDefault();
                }
              }}
            >
              Turn off try-on
            </button>
          )}
        </div>
      </fetcher.Form>
    </s-page>
  );
}

/** File picker for the ring's 3D file. OBJ / FBX / STL / glTF are turned into GLB in the browser. */
function ModelFileInput() {
  const [state, setState] = useState<{ busy: boolean; message: string; error: boolean }>({
    busy: false,
    message: "",
    error: false,
  });
  const onChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return setState({ busy: false, message: "", error: false });
    const { convertToGlb, modelExtension } = await import("../lib/model-convert.client");
    if (modelExtension(file.name) === "glb") {
      return setState({ busy: false, message: `${file.name} is ready. Click Save.`, error: false });
    }
    setState({ busy: true, message: `Converting ${file.name}…`, error: false });
    try {
      const glb = await convertToGlb(file);
      const dt = new DataTransfer();
      dt.items.add(glb);
      input.files = dt.files;
      const mb = (glb.size / 1024 / 1024).toFixed(1);
      setState({ busy: false, message: `Converted to ${glb.name} (${mb} MB). Click Save.`, error: false });
    } catch (err) {
      console.error("[tryon] convert", err);
      input.value = "";
      setState({ busy: false, message: `Could not read that file: ${(err as Error).message}`, error: true });
    }
  };
  return (
    <div style={{ display: "grid", gap: 4 }}>
      <input type="file" name="model_file" accept=".glb,.gltf,.obj,.fbx,.stl" onChange={onChange} />
      {state.message ? (
        <span style={{ fontSize: 13, color: state.error ? "#8e1f0b" : "#616161" }}>{state.message}</span>
      ) : null}
    </div>
  );
}

function ToneCard({
  tone,
  current,
  images,
}: {
  tone: Tone;
  current?: string;
  images: { url: string; alt: string | null }[];
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const [src, setSrc] = useState("");
  const [remove, setRemove] = useState(false);

  useEffect(() => {
    return () => {
      if (preview?.startsWith("blob:")) URL.revokeObjectURL(preview);
    };
  }, [preview]);

  return (
    <div style={card}>
      <div style={{ fontWeight: 600 }}>{TONE_LABEL[tone]}</div>
      <div style={checker}>
        {remove ? (
          <span style={help}>Will be removed</span>
        ) : preview || src ? (
          <img src={preview || src} alt="" style={previewImg} />
        ) : current ? (
          <img src={current} alt={`${TONE_LABEL[tone]} cut-out`} style={previewImg} />
        ) : (
          <span style={help}>No photo</span>
        )}
      </div>
      {(preview || src) && !remove && <span style={help}>New photo: background is removed when you save.</span>}

      <label style={field}>
        <span style={labelText}>Upload photo</span>
        <input
          type="file"
          name={`file_${tone}`}
          accept="image/png,image/jpeg,image/webp"
          onChange={(e) => {
            const f = e.target.files?.[0];
            setSrc("");
            setRemove(false);
            setPreview(f ? URL.createObjectURL(f) : null);
          }}
        />
      </label>

      {images.length > 0 && (
        <label style={field}>
          <span style={labelText}>Or use a product photo</span>
          <select
            name={`src_${tone}`}
            value={src}
            onChange={(e) => {
              setSrc(e.target.value);
              setPreview(null);
              setRemove(false);
            }}
            style={inputStyle}
          >
            <option value="">—</option>
            {images.map((img, i) => (
              <option key={img.url} value={img.url}>
                Photo {i + 1}
                {img.alt ? `: ${img.alt.slice(0, 60)}` : ""}
              </option>
            ))}
          </select>
        </label>
      )}

      {current && (
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
          <input
            type="checkbox"
            name={`remove_${tone}`}
            value="1"
            checked={remove}
            onChange={(e) => setRemove(e.target.checked)}
          />
          Remove this tone
        </label>
      )}
    </div>
  );
}

const grid2: CSSProperties = { display: "grid", gap: 16, gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))" };
const toneGrid: CSSProperties = { display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", marginTop: 12 };
const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4 };
const labelText: CSSProperties = { fontSize: 13, fontWeight: 500 };
const help: CSSProperties = { fontSize: 12, color: "#616161" };
const inputStyle: CSSProperties = { padding: "7px 9px", border: "1px solid #8a8a8a", borderRadius: 8, font: "inherit" };
const card: CSSProperties = { display: "flex", flexDirection: "column", gap: 10, padding: 12, border: "1px solid #e3e3e3", borderRadius: 10 };
const checker: CSSProperties = {
  height: 180,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  borderRadius: 8,
  backgroundColor: "#fff",
  backgroundImage:
    "linear-gradient(45deg,#eee 25%,transparent 25%),linear-gradient(-45deg,#eee 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#eee 75%),linear-gradient(-45deg,transparent 75%,#eee 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0,0 8px,8px -8px,-8px 0",
};
const previewImg: CSSProperties = { maxWidth: "100%", maxHeight: 170, objectFit: "contain" };
const primaryButton: CSSProperties = {
  padding: "9px 18px",
  border: 0,
  borderRadius: 8,
  background: "#303030",
  color: "#fff",
  font: "inherit",
  cursor: "pointer",
};
const dangerButton: CSSProperties = { ...primaryButton, background: "#fff", color: "#8e1f0b", border: "1px solid #8e1f0b" };

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
