# Build from a verified local arm64 fixture image with --pull=false.
FROM rete-isolated-guest:local-679
USER 0:0
RUN apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libx11-dev libevdev-dev xvfb x11-xkb-utils xkb-data && test -x /usr/bin/Xvfb && test -x /usr/bin/xkbcomp && rm -rf /var/lib/apt/lists/*
USER 1000:1000
