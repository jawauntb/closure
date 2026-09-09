# Multi-stage build for the Closure server + marketing site.
# Build context is the closure/ directory (Railway service root = closure/), so
# both server/ (the paid backend) and web/ (the marketing site) are visible to
# COPY. The runtime resolves the marketing site as ../web relative to server/,
# so we preserve that layout inside the image.

FROM node:20-slim AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json* ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build

FROM node:20-slim
WORKDIR /app/server
ENV NODE_ENV=production
COPY server/package.json server/package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=build /app/server/dist ./dist
# Marketing site lives at /app/web so server/src/app.ts's
# join(__dirname, "..", "..", "web") = /app/web resolves.
COPY web /app/web
EXPOSE 8080
CMD ["node", "dist/index.js"]
