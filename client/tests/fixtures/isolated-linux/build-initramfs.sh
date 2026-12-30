#!/bin/sh
set -eu
export LC_ALL=C
umask 022
sha256sum -c inputs.sha256 >&2
test "$(uname -m)" = aarch64
abi=$(cat /staging/abi)
test "$abi" = 6.8.0-163-generic
modules=/staging/lib/modules/$abi

mkdir -p root/bin root/dev root/proc root/sys root/modules out
cp /bin/busybox root/bin/busybox

stage_module() {
    set -- "$1" "$(find "$modules/kernel" -type f -name "$1.ko.zst")"
    test -f "$2"
    zstd -qdc "$2" > "root/modules/$1.ko"
}

stage_if_modular() {
    if find "$modules/kernel" -type f -name "$1.ko.zst" | grep -q .; then
        stage_module "$1"
    fi
}

case "$1" in
    pen)
        source=pen-guest.c
        cp pen.trace root/pen.trace
        chmod 0444 root/pen.trace
        stage_if_modular evdev
        stage_if_modular uinput
        ;;
    pen-draw)
        . ./build-drawing.sh
        cp pen.trace root/pen.trace
        chmod 0444 root/pen.trace
        stage_if_modular evdev
        stage_if_modular uinput
        stage_drawing
        ;;
    usb)
        source=serial-guest.c
        stage_if_modular xhci-hcd
        for module in xhci-pci-renesas xhci-pci usbserial ftdi_sio; do
            stage_module "$module"
        done
        ;;
    *) exit 2 ;;
esac
if test "$1" != pen-draw; then
    gcc -std=c11 -O2 -Wall -Wextra -Werror -static "$source" -o root/verify
fi

cat > root/init <<'INIT'
#!/bin/busybox sh
set -eu
export PATH=/bin
fail() {
    printf '\nRETE_FIXTURE_FAILED\n'
    /bin/busybox poweroff -f
    exit 1
}
/bin/busybox mount -t devtmpfs devtmpfs /dev || fail
/bin/busybox mount -t proc proc /proc || fail
/bin/busybox mount -t sysfs sysfs /sys || fail
INIT

for module in evdev uinput xhci-hcd xhci-pci-renesas xhci-pci usbserial ftdi_sio; do
    if test -f "root/modules/$module.ko"; then
        printf '/bin/busybox insmod /modules/%s.ko || fail\n' "$module" >> root/init
    fi
done
if test "$1" = pen-draw; then
    append_drawing_init >> root/init
fi
cat >> root/init <<'INIT'
/bin/busybox mkfifo -m 0600 /dev/fixture-status || fail
(
    while IFS= read -r line; do
        case "$line" in
            RETE_PEN_DRAW_V1_PASS_65_FRAMES)
                if test -n "${xvfb_pid:-}"; then printf '\n%s\n' "$line"; fi ;;
            RETE_USB_READY|RETE_USB_PASS|RETE_PRD664_PEN_V1_PASS_65_FRAMES|\
            'RETE_PEN_V1_FAIL preflight'|'RETE_PEN_V1_FAIL evdev'|\
            'Fixture guest guard failed'|'Fixture tty identity check failed'|\
            'Fixture tty setup failed'|'Fixture serial samples rejected')
                printf '\n%s\n' "$line" ;;
        esac
    done
) </dev/fixture-status &
relay_pid=$!
/verify </dev/null >/dev/fixture-status 2>&1 &
verify_pid=$!
verify_status=0
wait "$verify_pid" || verify_status=$?
wait "$relay_pid" || fail
if test -n "${xvfb_pid:-}"; then stop_drawing_server; fi
test "$verify_status" -eq 0 || fail
INIT
cat >> root/init <<'INIT'
printf '\nRETE_FIXTURE_SUCCESS\n'
exec /bin/busybox poweroff -f
INIT
chmod 0755 root/init
(
    cd root
    find . -exec touch -h -d @0 {} +
    find . -print | sort | cpio --quiet --reproducible --owner=0:0 -o -H newc > ../initramfs.cpio
)
gzip -n -c initramfs.cpio > out/initramfs
if test "$1" = pen-draw; then
    test "$(wc -c < out/initramfs)" -le 33554432
fi
cp /staging/Image out/Image
chmod 0644 out/Image out/initramfs
(
    cd out
    sha256sum Image initramfs > artifacts.sha256
    tar -cf - Image initramfs artifacts.sha256
)
