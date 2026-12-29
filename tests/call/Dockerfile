# The browser call harness in a container with no network.
#
#   docker build -f tests/call/Dockerfile -t voiceml-rtc-mock-calls .
#   docker run --rm --network none voiceml-rtc-mock-calls
#
# `npm run test:call-docker` does both. The build context is the repository.
# The image is built from this checkout: its browser bundle is built inside, and
# nothing is downloaded when the container runs.

# The browser the harness pins (playwright-core 1.66.1), with its Chromium.
FROM mcr.microsoft.com/playwright:v1.66.1-noble

ENV CI=1 \
    npm_config_fund=false \
    npm_config_update_notifier=false \
    npm_config_ignore_scripts=true

WORKDIR /sdk

# The dependencies first, so a change to the sources does not reinstall them.
# The lifecycle scripts stay off: `prepare` builds, before the sources are here.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig*.json ./
COPY src ./src
COPY scripts ./scripts
COPY tests ./tests
COPY LICENSE README.md CHANGELOG.md ./
RUN npm run build

# Nothing outside loopback: two headless Chromium phones and the mock SIP edge.
CMD ["node", "tests/call/run.mjs"]
