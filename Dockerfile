# glibc-based image: the background-removal runtime (onnxruntime-node) does not support Alpine/musl.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

EXPOSE 3000

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json* ./

RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# Bake the background-removal model (~224 MB, MIT licence) into the image.
RUN node scripts/download-model.mjs

RUN npm run build

CMD ["npm", "run", "docker-start"]
