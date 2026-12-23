FROM node:25-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:25-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
COPY assets ./assets
# /app/voip: pastas compartilhadas com o Asterisk (mesmo uid 1000 dos dois lados)
RUN mkdir -p /app/storage /app/logs /app/voip/config /app/voip/sounds /app/voip/allow && chown -R node:node /app/storage /app/logs /app/voip
ENV MEDIA_DIR=/app/storage
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3001/api/health || exit 1
# Atende a porta e liga ou desliga motores (dist/main.js) conforme o uso; num servidor pequeno, roda um motor só, direto.
CMD ["node", "dist/start.js"]
