FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/data ./data
ENV PORT=8787 TWIGGY_DB_PATH=/app/storage/twiggy.db
VOLUME ["/app/storage"]
EXPOSE 8787
CMD ["node", "dist/server/index.js"]
