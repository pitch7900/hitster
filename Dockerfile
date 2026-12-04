FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY playlists ./playlists
ENV NODE_ENV=production PORT=3000 CACHE_DIR=/cache
RUN mkdir -p /cache && chown node:node /cache
EXPOSE 3000
USER node
CMD ["node", "server.js"]
