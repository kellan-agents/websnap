# The Playwright base image ships a Chromium matching the pinned playwright
# package version (1.65.1), so no browser download happens at build or run.
# Pinned by digest (mutable-tag hardening from the security review): the tag
# v1.65.1 currently resolves to this multi-arch index.
FROM mcr.microsoft.com/playwright@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

# Run as the image's non-root user: websnap renders untrusted pages, and a
# renderer escape must not land as container root.
USER pwuser

ENV PORT=8080
EXPOSE 8080

# WEBSNAP_TOKEN must be provided at runtime (-e WEBSNAP_TOKEN=...); the
# process refuses to start without it.
#
# The Chromium sandbox is ON. Inside plain Docker the sandbox needs user
# namespaces, which the default Docker seccomp profile blocks — run with
# Playwright's recommended seccomp profile:
#   docker run --security-opt seccomp=<path to playwright's seccomp profile> ...
# or on hosts that allow unprivileged userns, add --security-opt seccomp=unconfined
# only if you accept that trade-off.
CMD ["node", "src/main.js"]
