FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force && node -e "require('@solana/surfpool')"
COPY public/ ./public/
COPY gateway.mjs server.mjs hugetail.so fork-markets.json ./
USER node
CMD ["node", "gateway.mjs"]
