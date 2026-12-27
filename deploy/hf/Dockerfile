# Hugging Face Spaces (Docker SDK) variant of the Twiggy image.
#
# Spaces run the container as an arbitrary non-root uid. To keep that working we:
#   - create a writable /app/storage directory (SQLite DB location) and /home/node,
#   - rely on the code finding the dataset under /app/data (SERVER_ROOT detection),
#   - listen on the port from $PORT (Spaces set PORT=7860 by default; some Spaces use 7860 explicitly).
FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts=false
COPY . .
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/data ./data
RUN mkdir -p /app/storage && chmod -R 777 /app/storage
ENV PORT=7860 TWIGGY_DB_PATH=/app/storage/twiggy.db
VOLUME ["/app/storage"]
EXPOSE 7860
CMD ["node", "dist/server/index.js"]
