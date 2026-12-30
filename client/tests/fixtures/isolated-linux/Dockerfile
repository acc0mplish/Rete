FROM --platform=linux/arm64 ubuntu:24.04
RUN set -eu; \
    abi=6.8.0-163-generic; \
    apt-get update; \
    apt-get install -y --no-install-recommends busybox-static gcc libc6-dev linux-libc-dev cpio gzip zstd; \
    cd /tmp; \
    apt-get download "linux-image-unsigned-${abi}" "linux-modules-${abi}" "linux-modules-extra-${abi}"; \
    mkdir /staging /tmp/kernel; \
    for package in ./linux-*.deb; do dpkg-deb -x "$package" /tmp/kernel; done; \
    cp "/tmp/kernel/boot/vmlinuz-${abi}" /staging/Image; \
    mkdir -p /staging/lib/modules; \
    modules=/tmp/kernel/lib/modules; \
    if [ -d /tmp/kernel/usr/lib/modules ]; then modules=/tmp/kernel/usr/lib/modules; fi; \
    cp -a "${modules}/${abi}" /staging/lib/modules/; \
    printf '%s\n' "$abi" > /staging/abi; \
    chmod 0755 /staging /staging/lib /staging/lib/modules; \
    chmod 0644 /staging/Image /staging/abi; \
    rm -rf /tmp/kernel /tmp/linux-*.deb /var/lib/apt/lists/*
