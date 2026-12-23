FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY db ./db
USER node
EXPOSE 3000
# api:    node dist/server.js   (Twilio webhooks + media websocket)
# worker: node dist/worker.js   (scheduler, SQS consumers, sweepers)
CMD ["node", "dist/server.js"]
