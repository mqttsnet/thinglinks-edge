# Build from a dedicated context prepared as described in verify-onboarding.md.
# Supply locally verified images explicitly; no business data enters this image.
ARG MANAGER_IMAGE=thinglinks-edge-manager:verify-onboarding
ARG NODE_RED_IMAGE=thinglinks-edge-node-red:5.0.7-24-minimal
FROM ${NODE_RED_IMAGE} AS node-red
FROM ${MANAGER_IMAGE}
COPY --from=node-red /usr/src/node-red /opt/node-red
COPY node_modules /opt/protocols/node_modules
COPY onboarding-devices.mjs verify-onboarding-runtime.mjs /app/scripts/
ENV HOME=/tmp NODE_ENV=production LISTEN_PORT=19130 KEEP_PREVIEW=0
HEALTHCHECK NONE
CMD ["node", "scripts/verify-onboarding-runtime.mjs"]
