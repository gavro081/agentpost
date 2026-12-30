FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts
COPY src src
COPY web web
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production AGENTPOST_DB=/data/hub.sqlite HOST=0.0.0.0 PORT=8787
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
RUN printf '#!/bin/sh\nexec node /app/dist/hub/main.js "$@"\n' > /usr/local/bin/agentpost-hub \
  && chmod +x /usr/local/bin/agentpost-hub && mkdir /data && chown node /data
USER node
VOLUME /data
EXPOSE 8787
CMD ["agentpost-hub", "serve"]
