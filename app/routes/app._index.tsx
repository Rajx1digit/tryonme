import type { CSSProperties } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, Link, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { ensureDefinition, listProducts } from "../lib/tryon.server";
import { TONES, TYPE_LABEL } from "../lib/tryon.shared";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const url = new URL(request.url);
  const q = url.searchParams.get("q")?.trim() || "";
  const after = url.searchParams.get("after");
  const onlyEnabled = url.searchParams.get("enabled") === "1";

  await ensureDefinition(admin);

  const terms = q ? `title:*${q.replace(/["\\*:()]/g, " ").trim()}*` : "";
  const result = await listProducts(admin, { query: terms || undefined, after });
  // Filter on this page of results (app-owned metafields can't be used in product search).
  const products = onlyEnabled ? result.products.filter((p) => p.config) : result.products;
  return { products, pageInfo: result.pageInfo, q, onlyEnabled };
};

const toneLabel = { white: "White", yellow: "Yellow", rose: "Rose" } as const;

export default function Index() {
  const { products, pageInfo, q, onlyEnabled } = useLoaderData<typeof loader>();
  const nav = useNavigation();

  return (
    <s-page heading="Try On Me">
      <s-section heading="How it works">
        <s-paragraph>
          Pick a product, choose earring, pendant or ring, and upload up to three photos, one for each
          metal tone (White, Yellow, Rose). The background is removed automatically. Shoppers see a
          Try On Me button on that product once the app block is added to your product template in
          the theme editor.
        </s-paragraph>
      </s-section>

      <s-section heading="Products">
        <Form method="get" style={formRow}>
          <input
            name="q"
            defaultValue={q}
            placeholder="Search products by title"
            aria-label="Search products"
            style={inputStyle}
          />
          <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
            <input type="checkbox" name="enabled" value="1" defaultChecked={onlyEnabled} />
            Only products with try-on
          </label>
          <button type="submit" style={buttonStyle}>
            {nav.state === "loading" ? "Searching…" : "Search"}
          </button>
        </Form>

        {products.length === 0 ? (
          <s-paragraph>No products found.</s-paragraph>
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {products.map((p) => {
              const tones = TONES.filter((t) => p.config?.tones?.[t]?.url);
              const numericId = p.id.split("/").pop();
              return (
                <Link key={p.id} to={`/app/products/${numericId}`} style={rowStyle}>
                  {p.imageUrl ? (
                    <img
                      src={p.imageUrl}
                      alt=""
                      width={48}
                      height={48}
                      style={{ objectFit: "cover", borderRadius: 6 }}
                    />
                  ) : (
                    <div style={{ width: 48, height: 48, background: "#f1f1f1", borderRadius: 6 }} />
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={titleStyle}>{p.title}</div>
                    <div style={{ fontSize: 12, color: "#616161" }}>{p.productType || "No product type"}</div>
                  </div>
                  {p.config?.type === "ring" && p.config.model?.url ? (
                    <s-badge tone="success">Ring · 3D</s-badge>
                  ) : tones.length ? (
                    <s-badge tone="success">
                      {TYPE_LABEL[p.config?.type ?? "earring"] ?? "Earring"} ·{" "}
                      {tones.map((t) => toneLabel[t]).join(", ")}
                    </s-badge>
                  ) : (
                    <s-badge>Not set up</s-badge>
                  )}
                </Link>
              );
            })}
          </div>
        )}

        {pageInfo.hasNextPage && (
          <div style={{ marginTop: 12 }}>
            <Link
              to={`?${new URLSearchParams({
                ...(q ? { q } : {}),
                ...(onlyEnabled ? { enabled: "1" } : {}),
                after: pageInfo.endCursor,
              }).toString()}`}
            >
              Next page →
            </Link>
          </div>
        )}
      </s-section>
    </s-page>
  );
}

const formRow: CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
  marginBottom: 12,
  flexWrap: "wrap",
};

const inputStyle: CSSProperties = {
  flex: "1 1 240px",
  padding: "8px 10px",
  border: "1px solid #8a8a8a",
  borderRadius: 8,
  font: "inherit",
};

const buttonStyle: CSSProperties = {
  padding: "8px 14px",
  border: 0,
  borderRadius: 8,
  background: "#303030",
  color: "#fff",
  font: "inherit",
  cursor: "pointer",
};

const rowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 12,
  padding: 8,
  border: "1px solid #e3e3e3",
  borderRadius: 8,
  textDecoration: "none",
  color: "inherit",
};

const titleStyle: CSSProperties = {
  fontWeight: 600,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
