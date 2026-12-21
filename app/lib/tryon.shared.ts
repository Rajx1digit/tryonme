/** Types and helpers shared by the admin UI and the server. */

export const TONES = ["white", "yellow", "rose"] as const;
export type Tone = (typeof TONES)[number];
export type TryOnType = "earring" | "pendant" | "ring";
export const TRYON_TYPES: TryOnType[] = ["earring", "pendant", "ring"];

export interface ToneImage {
  url: string;
  fileId: string;
  width: number;
  height: number;
  /** Where the photo came from, for the admin's reference. */
  source?: string;
  updatedAt: string;
  /** True when this tone was made automatically by recolouring another tone's photo. */
  auto?: boolean;
}

export interface TryOnConfig {
  version: 1;
  type: TryOnType;
  /**
   * Real width of one piece in millimetres: one earring, the pendant, or for rings the
   * outer width of the ring seen from the top (an average ring finger is about 17 mm wide).
   */
  widthMm: number;
  /** Pendants only: how far below the neck the pendant hangs, in millimetres. */
  dropMm?: number;
  /** Pendants only: true when the photo already shows the chain. */
  includesChain?: boolean;
  tones: Partial<Record<Tone, ToneImage>>;
  /** Rings only: a 3D model (GLB) made from the ring's CAD file. Shown instead of the photos. */
  model?: RingModel;
}

export interface RingModel {
  url: string;
  fileId: string;
  filename: string;
  updatedAt: string;
  /** Metal tones offered for this ring; the 3D metal is coloured to match. */
  tones: Tone[];
}

/** True when a product has something to show in the try-on. */
export function hasTryOn(config: TryOnConfig | null | undefined): boolean {
  if (!config) return false;
  if (config.type === "ring" && config.model?.url) return true;
  return TONES.some((t) => config.tones?.[t]?.url);
}

export const DEFAULT_WIDTH_MM: Record<TryOnType, number> = {
  earring: 10,
  pendant: 14,
  ring: 20,
};

export function emptyConfig(type: TryOnType = "earring"): TryOnConfig {
  return { version: 1, type, widthMm: DEFAULT_WIDTH_MM[type], tones: {} };
}

/** Guess earring, pendant or ring from the product's type, tags and title. */
export function guessType(text: string): TryOnType {
  if (/pendant|necklace|chain/i.test(text)) return "pendant";
  // \b keeps "earrings" from matching "ring".
  if (/\b(rings?|bands?|solitaire|eternity)\b/i.test(text)) return "ring";
  return "earring";
}

export function parseTryOnType(value: unknown): TryOnType {
  return TRYON_TYPES.includes(value as TryOnType) ? (value as TryOnType) : "earring";
}

export const TYPE_LABEL: Record<TryOnType, string> = {
  earring: "Earring",
  pendant: "Pendant",
  ring: "Ring",
};

/** Pick the starting tone for a variant's Material text (mirrors the storefront logic). */
export function toneForMaterial(material: string, available: Tone[]): Tone | null {
  if (!available.length) return null;
  const text = material.toLowerCase();
  let wanted: Tone | undefined;
  if (/rose/.test(text)) wanted = "rose";
  else if (/yellow/.test(text)) wanted = "yellow";
  else if (/white|silver|platinum|argentium/.test(text)) wanted = "white";
  else if (/gold/.test(text)) wanted = (["yellow", "rose", "white"] as Tone[]).find((t) => available.includes(t));
  return wanted && available.includes(wanted) ? wanted : available[0];
}
