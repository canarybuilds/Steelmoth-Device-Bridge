FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends android-tools-adb ffmpeg ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json tsconfig.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev

EXPOSE 8095
CMD ["node", "dist/index.js"]
