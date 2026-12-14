# Ouros Try On

Custom virtual try-on for **ourosjewels.com** (Shopify). Version 1 covers **earrings** and **pendants**.

- Shoppers press **Try On Me** on a product page, then use their camera or upload a photo.
- The real product photo is placed on their ears or neck in the browser (Google MediaPipe face and pose tracking).
  No camera frame or photo ever leaves the shopper's device, and no AI-generated images are used.
- Staff upload up to **3 photos per product, one per metal tone** (White, Yellow, Rose). The background is removed
  automatically on the app server (BiRefNet-lite, MIT licence). The cut-out keeps the original photo pixels and
  only adds transparency. A photo that shows a pair of earrings is split and one earring is kept.
- The try-on only offers tones that were uploaded, and opens on the tone that matches the selected **Material**:
  Silver/Argentium/Platinum → White, Gold → the first uploaded of Yellow, Rose, White. Shoppers can switch inside the popup.

## What's in here

| Path | What it does |
|---|---|
| `app/routes/app._index.tsx` | Admin: product list with try-on status and search |
| `app/routes/app.products.$id.tsx` | Admin: per-product settings, type, size in mm, one photo per tone |
| `app/lib/cutout.server.ts` | Automatic background removal (ONNX Runtime + BiRefNet-lite) |
| `app/lib/tryon.server.ts` | Shopify Admin API: app-owned metafield `$app:tryon.config`, upload to Shopify Files |
| `extensions/try-on/` | Theme app extension: the **Try On Me** app block, popup, tracking and drawing |
| `scripts/download-model.mjs` | Downloads the 224 MB cut-out model (checksum verified) |

Settings are stored per product in the app-owned JSON metafield `$app:tryon.config`:

```json
{
  "version": 1,
  "type": "earring",
  "widthMm": 10,
  "tones": {
    "yellow": { "url": "https://cdn.shopify.com/...png", "fileId": "gid://shopify/MediaImage/...", "width": 275, "height": 613 }
  }
}
```

Pendants can also have `dropMm` (how far below the neck it hangs) and `includesChain` (photo already shows the chain;
otherwise a fine chain in the tone's colour is drawn).

## Run it

Requirements: Node 22+, the [Shopify CLI](https://shopify.dev/docs/apps/tools/cli), and access to the store in a
Shopify Partner / Dev Dashboard account.

```shell
npm install
npm run model:download          # once, ~224 MB
shopify app config link         # creates the app and fills client_id
shopify app dev                 # runs the admin app and the theme extension against a dev store
```

Then in the store admin:

1. Open **Apps → Ouros Try On**, pick a product, choose the type, enter the width in mm and upload the tone photos. Save.
2. Go to **Online Store → Themes**, **duplicate** the live theme, and **Customize** the copy.
3. Open a product template, **Add block → Apps → Try On Me**, place it under the Add to cart button and save.
4. Preview the duplicate theme on a phone. Publish only when you're happy.

The block only shows on products that have at least one tone photo.

## Deploy

- Host the app on any Node host with **at least 2 GB RAM** (cut-outs peak at about 1.2 GB). The `Dockerfile` builds a
  glibc image and bakes the model in. Fly.io or Render work; expect roughly $10–25/month.
- Set `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL`, `SCOPES=write_products,write_files`, and a
  persistent database (`prisma/schema.prisma` uses SQLite by default).
- `shopify app deploy` publishes the theme extension.

The storefront part costs nothing per try-on: it runs on the shopper's device. MediaPipe's code loads from jsDelivr and
its models from Google's storage bucket, only when a shopper opens the try-on.

## Privacy note for the store's policy

> **Virtual Try-On.** When you use Try On Me, your camera feed or the photo you choose is processed only inside your
> browser to place the jewelry on the image. It is not uploaded to our servers or to any third party, and it is not
> stored. Face and body position are calculated on your device and discarded when you close the try-on.

## Known limits (v1)

- Placement uses average proportions (63 mm between pupils, neck below the chin). The size slider in the popup lets
  shoppers fine-tune. Real-world tuning on a few staff members is recommended before launch.
- Rings and bracelets (hand tracking) are planned for phase 2.
- Earring size is per product, not per carat variant.
