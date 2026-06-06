FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

COPY services/web-live/package.json ./package.json
COPY services/web-live/server.mjs ./server.mjs

EXPOSE 3000
CMD ["node", "server.mjs"]
