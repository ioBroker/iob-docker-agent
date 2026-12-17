# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build

FROM node:22-alpine
ARG VERSION=0.0.0
LABEL org.opencontainers.image.title="iob-docker-agent" \
      org.opencontainers.image.description="Updates the image of an ioBroker container when ioBroker asks for it" \
      org.opencontainers.image.source="https://github.com/ioBroker/iob-docker-agent" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}"
ENV NODE_ENV=production
WORKDIR /app
# the agent has no runtime dependencies: only its own code goes into the image
COPY package.json ./
COPY --from=build /app/build ./build
# root, to use /var/run/docker.sock; the container opens no port
ENTRYPOINT ["node", "build/main.js"]
