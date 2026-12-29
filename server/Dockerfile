FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
COPY src ./src
COPY public ./public

# No npm dependencies: Node built-in http/fetch only.
USER node

EXPOSE 10000
CMD ["node", "src/index.js"]
