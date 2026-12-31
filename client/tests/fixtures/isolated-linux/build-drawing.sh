#!/bin/sh
# Both build entry points reach the same input checksum and ABI guards.
case "$0" in
    build-drawing.sh|*/build-drawing.sh)
        test "${1:-}" = pen-draw || exit 2
        exec /bin/sh ./build-initramfs.sh pen-draw
        ;;
esac

stage_drawing_dependencies() (
    # Read the ELF dependency list without executing the staged executable.
    dynamic=$(readelf -dW "$1")
    needed=$(printf '%s\n' "$dynamic" |
        awk '$2 == "(NEEDED)" { gsub(/^\[|\]$/, "", $NF); print $NF }')
    for library in $needed; do
        case "$library" in
            ''|*[!a-zA-Z0-9_.+-]*|.|..|libLLVM*|libgallium*) exit 1 ;;
        esac
        location=/lib/aarch64-linux-gnu/$library
        test -f "$location"
        if test ! -f "root$location"; then
            cp -L "$location" "root$location"
            stage_drawing_dependencies "$location"
        fi
    done
)

stage_drawing() {
    mkdir -p root/lib/aarch64-linux-gnu root/usr/bin root/usr/share/X11 \
        root/tmp root/var/lib/xkb
    chmod 1777 root/tmp
    ln -s busybox root/bin/sh
    cp -L /lib/ld-linux-aarch64.so.1 root/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1
    ln -s aarch64-linux-gnu/ld-linux-aarch64.so.1 root/lib/ld-linux-aarch64.so.1
    cp -L /usr/bin/Xvfb /usr/bin/xkbcomp root/usr/bin/
    cp -R /usr/share/X11/xkb root/usr/share/X11/
    gcc -std=c11 -O2 -Wall -Wextra -Werror -static -DRETE_PEN_DRAW \
        pen-guest.c -o root/verify
    gcc -std=c11 -O2 -Wall -Wextra -Werror -I/usr/include/libevdev-1.0 \
        draw-input.c -o root/draw-pen -levdev -lX11
    for executable in root/draw-pen /usr/bin/Xvfb /usr/bin/xkbcomp; do
        stage_drawing_dependencies "$executable"
    done
}

append_drawing_init() {
    cat <<'INIT'
stop_drawing_server() {
    kill -KILL "$xvfb_pid" 2>/dev/null || :
    wait "$xvfb_pid" 2>/dev/null || :
}
export PATH=/bin:/usr/bin DISPLAY=:88
/usr/bin/Xvfb :88 -screen 0 128x96x24 -nolisten tcp -extension GLX -noreset \
    -displayfd 3 3>/tmp/xvfb-ready </dev/null >/dev/null 2>&1 &
xvfb_pid=$!
attempt=0
while :; do
    if ! kill -0 "$xvfb_pid" 2>/dev/null || test "$attempt" -ge 50; then
        stop_drawing_server
        fail
    fi
    if IFS= read -r display_number </tmp/xvfb-ready && test "$display_number" = 88; then
        break
    fi
    /bin/busybox sleep 0.1
    attempt=$((attempt + 1))
done
INIT
}
