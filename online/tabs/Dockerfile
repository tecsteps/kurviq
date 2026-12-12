# Kurviq's server tabs image (docs/server/RUNBOOK.md, "Server tabs"): Chromium + the
# control API (`node main.mjs`) and the CONNECT proxy (`node main.mjs proxy`).
# Built on the server by deploy/kurviq-deploy.sh, context = this folder:
#   docker build --build-arg APT_WEEK="$(date -u +%G-%V)" -f online/tabs/Dockerfile -t kurviq-tabs:<sha> online/tabs
# APT_WEEK changes every week, so the apt layer (Chromium's security fixes) is fetched
# again at least weekly; within a week it stays cached. No secrets in the image.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim
ARG APT_WEEK=unset
LABEL org.kurviq.image="tabs"
# Debian's Chromium (security updates through bookworm-security) and the fonts that make
# renders match a desktop: Noto (Latin, Greek, Cyrillic, …), CJK, colour emoji, Liberation
# (metric-compatible Arial / Times / Courier); fc-cache so nothing writes a cache at run time
RUN echo "apt week: ${APT_WEEK}" \
  && apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    fonts-noto-core \
  && fc-cache -f \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    CHROME=/usr/bin/chromium \
    HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_CACHE_HOME=/tmp/.cache
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json main.mjs ./
COPY src/ ./src/
# the image's non-root user (uid 1000); Chromium's sandbox needs the seccomp profile
# chromium-seccomp.json (compose `security_opt`), never --no-sandbox
USER node
EXPOSE 8091 3128
CMD ["node", "main.mjs"]
