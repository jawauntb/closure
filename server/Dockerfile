# Alternative to Railway's Nixpacks builder (see railway.json / nixpacks.toml).
# Point Railway (or any container platform) at this Dockerfile if you prefer
# an explicit image over auto-detected builds.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# Marketing site (closure/web), if present in the build context one level up.
# If you build with this Dockerfile from the closure/ directory rather than
# closure/server/, adjust the context/COPY paths accordingly -- see README.

EXPOSE 8080
CMD ["node", "dist/index.js"]
