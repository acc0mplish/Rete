#define _POSIX_C_SOURCE 200809L
#if !defined(__aarch64__) || !defined(__linux__)
#error "pen-draw requires aarch64 Linux"
#endif

#include <errno.h>
#include <fcntl.h>
#include <libevdev/libevdev.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <string.h>
#include <unistd.h>

#include "draw-surface.h"

enum {
    FRAME_COUNT = 65,
    INPUT_TIMEOUT_MS = 500,
    QUIET_TIMEOUT_MS = 100,
    RUN_TIMEOUT_SECONDS = 40,
};

static const struct {
    unsigned type;
    unsigned code;
} fields[] = {
    { EV_KEY, BTN_TOUCH },
    { EV_KEY, BTN_TOOL_PEN },
    { EV_ABS, ABS_X },
    { EV_ABS, ABS_Y },
    { EV_ABS, ABS_PRESSURE },
    { EV_ABS, ABS_TILT_X },
    { EV_ABS, ABS_TILT_Y },
};

enum { FIELD_COUNT = sizeof fields / sizeof fields[0], PRESSURE_FIELD = 4 };

static bool identify_pen(const struct libevdev *pen, int state[FIELD_COUNT])
{
    const char *name = libevdev_get_name(pen);
    if (!name || strcmp(name, "Rete PRD-664 fixture pen v1") != 0 ||
        libevdev_get_id_bustype(pen) != BUS_VIRTUAL ||
        libevdev_get_id_vendor(pen) != 0x5245 ||
        libevdev_get_id_product(pen) != 0x0664 ||
        libevdev_get_id_version(pen) != 1)
        return false;

    for (int field = 0; field < FIELD_COUNT; field++) {
        if (!libevdev_has_event_code(pen, fields[field].type, fields[field].code))
            return false;
        state[field] = libevdev_get_event_value(pen, fields[field].type, fields[field].code);
        if (state[field] != 0)
            return false;
    }
    return true;
}

static int next_event(struct libevdev *pen, struct input_event *event, int timeout_ms)
{
    // libevdev can have queued events even when the fd is no longer readable.
    int status = libevdev_next_event(pen, LIBEVDEV_READ_FLAG_NORMAL, event);
    if (status != -EAGAIN)
        return status;

    struct pollfd ready = { .fd = STDIN_FILENO, .events = POLLIN };
    int result = poll(&ready, 1, timeout_ms);
    if (result == 0)
        return -ETIMEDOUT;
    if (result != 1 || ready.revents != POLLIN)
        return -EIO;
    return libevdev_next_event(pen, LIBEVDEV_READ_FLAG_NORMAL, event);
}

static bool observe_frame(struct libevdev *pen, int state[FIELD_COUNT], int index)
{
    int contact = index < FRAME_COUNT - 1;
    int tilt = (contact ? index : FRAME_COUNT - 2) - 32;
    const int expected[FIELD_COUNT] = {
        contact, contact, 16, 32, contact ? index + 1 : 0, tilt, -tilt,
    };
    unsigned pending = 0;
    for (int field = 0; field < FIELD_COUNT; field++) {
        if (state[field] != expected[field])
            pending |= 1u << field;
    }

    for (int count = 0; count <= FIELD_COUNT; count++) {
        struct input_event event;
        if (next_event(pen, &event, INPUT_TIMEOUT_MS) != LIBEVDEV_READ_STATUS_SUCCESS)
            return false;
        if (event.type == EV_SYN)
            return event.code == SYN_REPORT && event.value == 0 && pending == 0;

        int field = 0;
        while (field < FIELD_COUNT &&
               (event.type != fields[field].type || event.code != fields[field].code))
            field++;
        if (field == FIELD_COUNT || !(pending & (1u << field)) ||
            event.value != expected[field])
            return false;
        state[field] = event.value;
        pending &= ~(1u << field);
    }
    return false;
}

static bool draw_frames(struct libevdev *pen, struct draw_surface *surface, int state[FIELD_COUNT])
{
    if (write(STDOUT_FILENO, "R", 1) != 1)
        return false;
    for (int index = 0; index < FRAME_COUNT; index++) {
        if (!observe_frame(pen, state, index) ||
            !surface_sample(surface, index, state[PRESSURE_FIELD]) ||
            write(STDOUT_FILENO, "F", 1) != 1)
            return false;
    }

    struct input_event extra;
    return next_event(pen, &extra, QUIET_TIMEOUT_MS) == -ETIMEDOUT;
}

int main(void)
{
    // Bound X11 round trips, pipe writes, input reads and cleanup as one run.
    struct sigaction watchdog = { .sa_handler = SIG_DFL };
    sigset_t alarms;
    if (sigemptyset(&watchdog.sa_mask) < 0 || sigemptyset(&alarms) < 0 ||
        sigaddset(&alarms, SIGALRM) < 0 || sigaction(SIGALRM, &watchdog, NULL) < 0 ||
        sigprocmask(SIG_UNBLOCK, &alarms, NULL) < 0)
        return 1;
    alarm(RUN_TIMEOUT_SECONDS);

    int flags = fcntl(STDIN_FILENO, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) != O_RDONLY || !(flags & O_NONBLOCK))
        return 1;

    struct libevdev *pen = NULL;
    if (libevdev_new_from_fd(STDIN_FILENO, &pen) < 0)
        return 1;

    struct draw_surface surface = {0};
    int state[FIELD_COUNT];
    bool opened = identify_pen(pen, state) && surface_open(&surface);
    bool passed = opened && draw_frames(pen, &surface, state);
    if (opened)
        surface_close(&surface);
    libevdev_free(pen);
    return passed ? 0 : 1;
}
