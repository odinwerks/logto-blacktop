# syntax=docker/dockerfile:1.7

###### [STAGE] Build ######
FROM node:26-alpine AS builder
WORKDIR /etc/logto
ENV CI=true

# Console's Vite build exceeds Node's default heap ceiling on hosted runners
# (fails ~1.7 GB with "JavaScript heap out of memory"); raise the ceiling for
# every Node process in the build stage.
ENV NODE_OPTIONS=--max-old-space-size=4096

# No need for Docker build
ENV PUPPETEER_SKIP_DOWNLOAD=true

### Install toolchain ###
RUN npm add --location=global pnpm@12.28.0
# https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md#node-gyp-alpine
RUN apk add --no-cache python3 make g++ rsync git

COPY . .

### Ensure git submodules are populated ###
# `.dockerignore` strips `.git`, so non-recursive build contexts leave submodule
# directories empty. Ensure the ubill connector submodule is present before dependency
# installation. No-op when the build context already populated it (e.g. via
# `git clone --recurse-submodules` or `git submodule update --init` before `docker build`).
# Pinned to the submodule gitlink commit — keep in sync with
# `git ls-tree HEAD packages/connectors/connector-ubill-sms`. A mutable branch ref would
# make the build non-reproducible and let remote changes ship unreviewed.
# The pinned commit carries the SSRF guard and is pushed to the submodule
# remote (branch ubill-blacktop-extended), so a non-recursive build can fetch it.
ARG ubill_connector_sha=7dbe277b66df012fa35cc0183ef01ffb397258b1
RUN if [ ! -f packages/connectors/connector-ubill-sms/package.json ]; then \
      echo "Submodule 'packages/connectors/connector-ubill-sms' not in build context; fetching pinned revision"; \
      mkdir -p packages/connectors/connector-ubill-sms; \
      git -C packages/connectors/connector-ubill-sms init -q; \
      git -C packages/connectors/connector-ubill-sms remote add origin \
        https://github.com/odinwerks/connector-ubill-sms.git; \
      git -C packages/connectors/connector-ubill-sms fetch -q --depth 1 origin "$ubill_connector_sha"; \
      git -C packages/connectors/connector-ubill-sms checkout -q --detach FETCH_HEAD; \
    fi

### Install dependencies and build ###
# Reuse the pnpm store between BuildKit runs to reduce duplicate downloads/writes.
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store pnpm i

# vite requires a sass implementation resolvable from each workspace package root
# (account/console/experience compile .scss). None is declared in the tree, and
# pnpm >= 12.25 no longer auto-attaches vite's optional-peer sass. Add the exact
# version already pinned by the committed lockfile at the WORKSPACE ROOT so every
# package resolves it via the root node_modules walk-up. This mutates only the
# container's copy of package.json/pnpm-lock.yaml; the dev dependency is dropped
# again by the --prod prune step below.
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
  pnpm add -w -D --save-exact --ignore-scripts sass@1.77.8

### Set if dev features enabled ###
ARG dev_features_enabled
ENV DEV_FEATURES_ENABLED=${dev_features_enabled}

# Build-time only: the value may be inlined into built assets by `pnpm -r build` and is
# visible in `docker history` for the builder stage. It is NOT carried into the final
# image's environment (the `app` stage below does not set it). Treat it as public
# configuration, not a secret.
ARG applicationinsights_connection_string
ENV APPLICATIONINSIGHTS_CONNECTION_STRING=${applicationinsights_connection_string}

ARG logto_oss_survey_endpoint=
ENV LOGTO_OSS_SURVEY_ENDPOINT=${logto_oss_survey_endpoint}

# Build only what the deployed image needs. The demo apps were retired from core
# (commit d9838dd8e0) and nothing consumes their dist, so exclude them from the
# build scope instead of shipping dead code. (The live scss packages — account,
# console, experience — are covered by the root sass added above.)
RUN pnpm --filter './packages/**' --filter '!./packages/demo-app' --filter '!./packages/device-demo-app' -r build

### Add official connectors ###
ARG additional_connector_args
ENV ADDITIONAL_CONNECTOR_ARGS=${additional_connector_args}
RUN pnpm cli connector link $ADDITIONAL_CONNECTOR_ARGS -p .

### Prune dependencies for production ###
# Since pnpm 10, use `--prod` to skip devDependencies.
# Keep prune + production install in one layer to avoid extra transient disk usage.
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
  rm -rf node_modules packages/*/node_modules packages/*/*/node_modules \
  && pnpm i --prod --frozen-lockfile

# Verify dev dependencies were pruned and core can still load the connector kit.
RUN test ! -e node_modules/husky \
  && test ! -e packages/toolkit/connector-kit/node_modules/.bin/vitest \
  && cd packages/core \
  && node --input-type=module -e "await import('@logto/connector-kit')"

### Sign build manifest (skipped when signing key secret is absent) ###
RUN --mount=type=secret,id=build_manifest_signing_key \
  node .scripts/build-manifest.js sign --key-file /run/secrets/build_manifest_signing_key

### Clean up ###
RUN rm -rf .scripts pnpm-*.yaml packages/cloud packages/integration-tests packages/create

###### [STAGE] Seal ######
FROM node:26-alpine AS app
WORKDIR /etc/logto
ARG logto_oss_survey_endpoint=
ARG private_key_rotation_grace_period=0
# Default to empty so external survey relaying stays opt-in for controlled builds/environments.
ENV LOGTO_OSS_SURVEY_ENDPOINT=${logto_oss_survey_endpoint}
ENV PRIVATE_KEY_ROTATION_GRACE_PERIOD=${private_key_rotation_grace_period}
# Own the app tree by the bundled `node` user while keeping group 0, so
# platforms that override the UID but keep GID 0 (e.g. OpenShift arbitrary
# UIDs) get the same read access — and the same group-writable
# alteration-scripts dir — as before.
COPY --from=builder --chown=node:0 /etc/logto .
RUN mkdir -p /etc/logto/packages/cli/alteration-scripts && chmod g+w /etc/logto/packages/cli/alteration-scripts
# Run as `node:0`, not plain `node`: `USER node` switches to the node user's own
# primary group (gid 1000), which is not the group that owns the tree. The
# folder above is group 0 and group-writable, so without the explicit `:0` the
# entrypoint's `db alteration deploy` cannot copy the alteration scripts into it
# and the container dies before `npm start`.
USER node:0
EXPOSE 3001
ENTRYPOINT ["npm", "run"]
CMD ["start"]
