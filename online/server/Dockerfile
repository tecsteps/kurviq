# Kurviq's server image, built on the server itself from the public repo
# (deploy/kurviq-deploy.sh): docker build -f online/server/Dockerfile .
# (the context is the repo root: the server shares scenes-mcp/ and a few
# files of the app and the Worker, see Dockerfile.dockerignore).
# No secrets in the image: they come from /opt/kurviq/.env at run time.
FROM node:22-alpine AS build
RUN apk add --no-cache git
WORKDIR /src
COPY online/server/package.json online/server/package-lock.json online/server/
WORKDIR /src/online/server
RUN npm ci --ignore-scripts --no-audit --no-fund
WORKDIR /src
# the remote MCP bundles the upstream excalidraw-mcp tools from their source, at the commit scripts/setup.mjs pins
COPY scripts/setup.mjs scripts/
COPY online/server/upstream-mcp.sh online/server/
RUN sh online/server/upstream-mcp.sh /src
COPY scenes-mcp/ scenes-mcp/
COPY scenes-plugin/src/online/frames.ts scenes-plugin/src/online/pubName.ts scenes-plugin/src/online/
COPY online/worker/skill.ts online/worker/
COPY online/google.json online/
COPY online/server/ online/server/
WORKDIR /src/online/server
RUN node build.mjs

FROM node:22-alpine
RUN apk add --no-cache postgresql17-client age
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/online/server/dist/ ./
USER node
EXPOSE 8080
CMD ["node", "--enable-source-maps", "server.mjs"]
