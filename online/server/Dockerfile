# Kurviq's server image, built on the server itself from the public repo
# (deploy/kurviq-deploy.sh): docker build -f online/server/Dockerfile .
# (the context is the repo root: the server shares scenes-mcp/ with the app).
# No secrets in the image: they come from /opt/kurviq/.env at run time.
FROM node:22-alpine AS build
WORKDIR /src
COPY online/server/package.json online/server/package-lock.json online/server/
WORKDIR /src/online/server
RUN npm ci --ignore-scripts --no-audit --no-fund
WORKDIR /src
COPY scenes-mcp/ scenes-mcp/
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
