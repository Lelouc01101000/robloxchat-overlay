# Relay server image (works on Render, Fly.io, or any Docker host).
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
ENV NODE_ENV=production TRUST_PROXY=1
EXPOSE 8787
USER node
CMD ["node", "server.js"]
