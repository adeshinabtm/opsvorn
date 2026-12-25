# Opsvorn private location runner, built from your workspace's download:
#
#   docker build -t opsvorn-runner https://opsvorn.example.com/install/opsvorn-runner.tgz
#
# Add --build-arg BROWSER=false for a smaller image without browser tests.
FROM node:22-bookworm-slim
ARG BROWSER=true
# A container's name changes with every start, so it isn't reported as a host.
ENV NODE_ENV=production OPSVORN_RUNNER_HOST_METRICS=false
# ping is for ICMP monitors and traceroute for network paths. tini reaps the processes Chromium leaves behind.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates iputils-ping tini traceroute \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/opsvorn-runner
COPY . .
RUN if [ "$BROWSER" = true ]; then \
      node opsvorn-runner.mjs install-browser --with-deps && rm -rf /var/lib/apt/lists/*; \
    fi
USER node
ENTRYPOINT ["/usr/bin/tini", "--", "node", "opsvorn-runner.mjs"]
