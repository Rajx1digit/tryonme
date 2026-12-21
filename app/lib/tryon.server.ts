/**
 * Shopify Admin API helpers for the try-on settings stored on each product.
 *
 * Settings live in one app-owned JSON product metafield ($app:tryon.config), which the
 * theme app block reads directly in Liquid. Cut-out images are stored in
 * Shopify Files, so they are served from Shopify's CDN.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- Admin GraphQL responses are untyped here; add graphql-codegen types later if wanted. */
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

// App-owned namespace: only this app can write it, and the theme app block reads it
// in Liquid as product.metafields["$app:tryon"].config.
export const TRYON_NAMESPACE = "$app:tryon";
export const TRYON_KEY = "config";

import {
  DEFAULT_WIDTH_MM,
  emptyConfig,
  guessType,
  toneForMaterial,
  TONES,
  type Tone,
  type ToneImage,
  type TryOnConfig,
  type TryOnType,
} from "./tryon.shared";

export { DEFAULT_WIDTH_MM, emptyConfig, guessType, toneForMaterial, TONES };
export type { Tone, ToneImage, TryOnConfig, TryOnType };

type Admin = AdminApiContext;

async function gql<T = any>(admin: Admin, query: string, variables?: Record<string, unknown>) {
  const res = await admin.graphql(query, { variables });
  const json = (await res.json()) as { data?: T; errors?: unknown };
  if (json.errors) {
    throw new Error(`Shopify API error: ${JSON.stringify(json.errors)}`);
  }
  return json.data as T;
}

/** Create the metafield definition once so it shows in the product admin. */
export async function ensureDefinition(admin: Admin) {
  try {
    await createDefinition(admin);
  } catch (e) {
    // The definition is only a convenience; saving settings works without it.
    console.warn("[tryon] metafield definition skipped:", (e as Error).message);
  }
}

async function createDefinition(admin: Admin) {
  const data = await gql<any>(
    admin,
    `#graphql
    mutation tryOnDefinition($definition: MetafieldDefinitionInput!) {
      metafieldDefinitionCreate(definition: $definition) {
        createdDefinition { id }
        userErrors { field message code }
      }
    }`,
    {
      definition: {
        name: "Try On Me settings",
        namespace: TRYON_NAMESPACE,
        key: TRYON_KEY,
        type: "json",
        ownerType: "PRODUCT",
        description: "Managed by the Ouros Try On app. Edit it in the app, not here.",
      },
    },
  );
  const errors = data.metafieldDefinitionCreate.userErrors as { code: string }[];
  const fatal = errors.filter((e) => e.code !== "TAKEN");
  if (fatal.length) console.warn("[tryon] metafield definition", fatal);
}

export interface ProductSummary {
  id: string;
  title: string;
  productType: string;
  imageUrl: string | null;
  config: TryOnConfig | null;
}

export async function listProducts(
  admin: Admin,
  opts: { query?: string; after?: string | null },
) {
  const data = await gql<any>(
    admin,
    `#graphql
    query tryOnProducts($query: String, $after: String) {
      products(first: 25, query: $query, after: $after, sortKey: TITLE) {
        nodes {
          id
          title
          productType
          featuredMedia { preview { image { url(transform: { maxWidth: 120, maxHeight: 120 }) } } }
          metafield(namespace: "$app:tryon", key: "config") { jsonValue }
        }
        pageInfo { hasNextPage endCursor }
      }
    }`,
    { query: opts.query || null, after: opts.after || null },
  );
  const products: ProductSummary[] = data.products.nodes.map((p: any) => ({
    id: p.id,
    title: p.title,
    productType: p.productType,
    imageUrl: p.featuredMedia?.preview?.image?.url ?? null,
    config: (p.metafield?.jsonValue as TryOnConfig) ?? null,
  }));
  return { products, pageInfo: data.products.pageInfo as { hasNextPage: boolean; endCursor: string } };
}

export interface ProductDetail {
  id: string;
  title: string;
  handle: string;
  productType: string;
  tags: string[];
  options: { name: string; values: string[] }[];
  images: { url: string; alt: string | null }[];
  config: TryOnConfig | null;
}

export async function getProduct(admin: Admin, id: string): Promise<ProductDetail | null> {
  const data = await gql<any>(
    admin,
    `#graphql
    query tryOnProduct($id: ID!) {
      product(id: $id) {
        id
        title
        handle
        productType
        tags
        options { name values }
        media(first: 40) {
          nodes {
            ... on MediaImage { image { url altText } }
          }
        }
        metafield(namespace: "$app:tryon", key: "config") { jsonValue }
      }
    }`,
    { id },
  );
  const p = data.product;
  if (!p) return null;
  return {
    id: p.id,
    title: p.title,
    handle: p.handle,
    productType: p.productType,
    tags: p.tags,
    options: p.options,
    images: p.media.nodes
      .filter((m: any) => m?.image?.url)
      .map((m: any) => ({ url: m.image.url as string, alt: m.image.altText as string | null })),
    config: (p.metafield?.jsonValue as TryOnConfig) ?? null,
  };
}

export async function saveConfig(admin: Admin, productId: string, config: TryOnConfig) {
  const data = await gql<any>(
    admin,
    `#graphql
    mutation tryOnSave($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { id }
        userErrors { field message }
      }
    }`,
    {
      metafields: [
        {
          ownerId: productId,
          namespace: TRYON_NAMESPACE,
          key: TRYON_KEY,
          type: "json",
          value: JSON.stringify(config),
        },
      ],
    },
  );
  const errors = data.metafieldsSet.userErrors;
  if (errors.length) throw new Error(errors.map((e: any) => e.message).join("; "));
}

export async function deleteConfig(admin: Admin, productId: string) {
  await gql<any>(
    admin,
    `#graphql
    mutation tryOnDelete($metafields: [MetafieldIdentifierInput!]!) {
      metafieldsDelete(metafields: $metafields) {
        deletedMetafields { key }
        userErrors { field message }
      }
    }`,
    { metafields: [{ ownerId: productId, namespace: TRYON_NAMESPACE, key: TRYON_KEY }] },
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Upload a PNG to Shopify Files and wait until its CDN URL is ready. */
export async function uploadPng(
  admin: Admin,
  png: Buffer,
  filename: string,
  alt: string,
): Promise<{ fileId: string; url: string }> {
  return uploadFile(admin, png, filename, alt, "image");
}

/** Upload a ring's 3D model (GLB) to Shopify Files. */
export async function uploadModel(
  admin: Admin,
  glb: Buffer,
  filename: string,
  alt: string,
): Promise<{ fileId: string; url: string }> {
  return uploadFile(admin, glb, filename, alt, "model");
}

async function uploadFile(
  admin: Admin,
  body: Buffer,
  filename: string,
  alt: string,
  kind: "image" | "model",
): Promise<{ fileId: string; url: string }> {
  const mimeType = kind === "image" ? "image/png" : "model/gltf-binary";
  const resource = kind === "image" ? "IMAGE" : "MODEL_3D";
  const staged = await gql<any>(
    admin,
    `#graphql
    mutation tryOnStage($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets { url resourceUrl parameters { name value } }
        userErrors { field message }
      }
    }`,
    {
      input: [{ filename, mimeType, resource, httpMethod: "POST", fileSize: String(body.length) }],
    },
  );
  const stageErrors = staged.stagedUploadsCreate.userErrors;
  if (stageErrors.length) throw new Error(stageErrors.map((e: any) => e.message).join("; "));
  const target = staged.stagedUploadsCreate.stagedTargets[0];

  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append("file", new Blob([new Uint8Array(body)], { type: mimeType }), filename);
  const uploadRes = await fetch(target.url, { method: "POST", body: form });
  if (!uploadRes.ok) {
    throw new Error(`Upload to Shopify failed (${uploadRes.status})`);
  }

  const created = await gql<any>(
    admin,
    `#graphql
    mutation tryOnFile($files: [FileCreateInput!]!) {
      fileCreate(files: $files) {
        files { id fileStatus }
        userErrors { field message }
      }
    }`,
    { files: [{ originalSource: target.resourceUrl, contentType: resource, alt }] },
  );
  const fileErrors = created.fileCreate.userErrors;
  if (fileErrors.length) throw new Error(fileErrors.map((e: any) => e.message).join("; "));
  const fileId: string = created.fileCreate.files[0].id;

  for (let attempt = 0; attempt < 60; attempt++) {
    const polled = await gql<any>(
      admin,
      `#graphql
      query tryOnFileStatus($id: ID!) {
        node(id: $id) {
          ... on MediaImage { fileStatus image { url } }
          ... on Model3d { fileStatus sources { url format } }
        }
      }`,
      { id: fileId },
    );
    const node = polled.node;
    if (node?.fileStatus === "FAILED") {
      throw new Error(kind === "image" ? "Shopify could not process the image." : "Shopify could not process the 3D file. Check that it is a valid .glb file.");
    }
    if (kind === "image" && node?.image?.url) return { fileId, url: node.image.url };
    if (kind === "model" && node?.fileStatus === "READY") {
      const glb = (node.sources ?? []).find((s: any) => /glb/i.test(s.format) || /\.glb/i.test(s.url));
      if (glb?.url) return { fileId, url: glb.url };
    }
    await sleep(1000);
  }
  throw new Error("Shopify took too long to process the file. Please try again.");
}

export async function deleteFiles(admin: Admin, fileIds: string[]) {
  if (!fileIds.length) return;
  await gql<any>(
    admin,
    `#graphql
    mutation tryOnFileDelete($fileIds: [ID!]!) {
      fileDelete(fileIds: $fileIds) {
        deletedFileIds
        userErrors { field message }
      }
    }`,
    { fileIds },
  );
}
