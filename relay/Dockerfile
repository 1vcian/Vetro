# The Node network gateway (ADR 0048) in a container, for a server or a
# computer that has Docker: `docker compose up -d` next to compose.yaml.
# Only the gateway: the page stays the public site, opened with
# ?gateway=<this gateway's URL>. Running the phone natively (QEMU) is Vetro
# Connect's job (relay/py), not this image's.
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8787/health || exit 1
CMD ["node", "src/node.mjs", "--host=0.0.0.0", "--port=8787"]
