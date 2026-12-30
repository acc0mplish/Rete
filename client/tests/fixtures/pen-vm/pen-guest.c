#define _GNU_SOURCE
#if !defined(__aarch64__) || !defined(__linux__)
#error "pen-v1 requires aarch64 Linux"
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/uinput.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>
#define PEN_NAME "Rete PRD-664 fixture pen v1"
#define FRAME_COUNT 65
#ifdef RETE_PEN_DRAW
#define FIXTURE_TOKEN "rete_fixture=pen-draw-v1"
#else
#define FIXTURE_TOKEN "rete_fixture=pen-v1"
#define PASS_MARKER "RETE_PRD664_PEN_V1_PASS_65_FRAMES"
#endif
struct pen_sample {
    int x, y, pressure, tilt_x, tilt_y, contact;
};

static FILE *open_regular(const char *path)
{
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    struct stat st;
    if (fd < 0)
        return NULL;
    FILE *file = NULL;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode))
        file = fdopen(fd, "r");
    if (!file)
        close(fd);
    return file;
}

static size_t read_file(const char *path, char *buffer, size_t capacity)
{
    FILE *file = open_regular(path);
    if (!file)
        return 0;
    size_t length = fread(buffer, 1, capacity, file);
    bool complete = length < capacity && feof(file) && !ferror(file);
    fclose(file);
    return complete ? length : 0;
}

static bool fixture_boot(void)
{
    char compatible[64];
    const char machine[] = "linux,dummy-virt";
    if (getppid() != 1 ||
        read_file("/sys/firmware/devicetree/base/compatible",
                  compatible, sizeof compatible) != sizeof machine ||
        memcmp(compatible, machine, sizeof machine) != 0)
        return false;
    char cmdline[4097];
    size_t length = read_file("/proc/cmdline", cmdline, sizeof cmdline - 1);
    if (!length || memchr(cmdline, '\0', length) || memchr(cmdline, '"', length))
        return false;
    cmdline[length] = '\0';
    unsigned matches = 0;
    for (char *token = strtok(cmdline, " \t\n\r"); token; token = strtok(NULL, " \t\n\r")) {
        if (strcmp(token, FIXTURE_TOKEN) == 0)
            matches++;
        else if (strncmp(token, "rete_fixture=", sizeof "rete_fixture=" - 1) == 0 ||
                 strcmp(token, "rete_fixture") == 0)
            return false;
    }
    return matches == 1;
}
static bool loopback_only(void)
{
    DIR *net = opendir("/sys/class/net");
    if (!net)
        return false;
    bool loopback = false;
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(net))) {
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
            continue;
        if (strcmp(entry->d_name, "lo") != 0)
            break;
        loopback = true;
    }
    bool valid = !entry && !errno && loopback;
    closedir(net);
    return valid;
}

static bool fixture_trace(struct pen_sample samples[FRAME_COUNT])
{
    FILE *file = open_regular("/pen.trace");
    if (!file)
        return false;
    char row[64], expected[64];
    bool valid = fgets(row, sizeof row, file) && strcmp(row, "rete-pen-v1\n") == 0;
    for (int index = 0; valid && index < FRAME_COUNT; index++) {
        int tilt = (index == 64 ? 63 : index) - 32;
        snprintf(expected, sizeof expected, "16 32 %d %d %d %d\n",
                 index == 64 ? 0 : index + 1, tilt, -tilt, index != 64);
        valid = fgets(row, sizeof row, file) && strcmp(row, expected) == 0;
        struct pen_sample *sample = &samples[index];
        if (valid)
            valid = sscanf(row, "%d %d %d %d %d %d", &sample->x, &sample->y,
                           &sample->pressure, &sample->tilt_x, &sample->tilt_y,
                           &sample->contact) == 6;
    }
    valid = valid && fgetc(file) == EOF && feof(file) && !ferror(file);
    fclose(file);
    return valid;
}

static bool setup_pen(int fd)
{
    const struct uinput_setup setup = {
        .id = { .bustype = BUS_VIRTUAL, .vendor = 0x5245, .product = 0x0664, .version = 1 },
        .name = PEN_NAME,
    };
    if (ioctl(fd, UI_SET_EVBIT, EV_KEY) < 0 || ioctl(fd, UI_SET_EVBIT, EV_ABS) < 0 ||
        ioctl(fd, UI_SET_KEYBIT, BTN_TOUCH) < 0 || ioctl(fd, UI_SET_KEYBIT, BTN_TOOL_PEN) < 0)
        return false;
    const unsigned short axes[] = { ABS_X, ABS_Y, ABS_PRESSURE, ABS_TILT_X, ABS_TILT_Y };
    for (size_t index = 0; index < sizeof axes / sizeof axes[0]; index++) {
        struct uinput_abs_setup axis = {
            .code = axes[index],
            .absinfo = { .minimum = index < 3 ? 0 : -90, .maximum = index < 3 ? 64 : 90 },
        };
        if (ioctl(fd, UI_ABS_SETUP, &axis) < 0)
            return false;
    }
    return ioctl(fd, UI_DEV_SETUP, &setup) == 0 && ioctl(fd, UI_DEV_CREATE) == 0;
}

#include "pen-reader.h"
#ifdef RETE_PEN_DRAW
#include "pen-draw-child.h"
#else
#define replay_pen(writer, reader, samples) replay(writer, reader, samples, -1)
#endif
static bool replay(int writer, int reader, const struct pen_sample samples[FRAME_COUNT], int progress)
{
    (void)progress;
    struct pen_state observed = {0};
    for (int index = 0; index < FRAME_COUNT; index++) {
        const struct pen_sample *sample = &samples[index];
        const struct input_event frame[] = {
            { .type = EV_KEY, .code = BTN_TOUCH, .value = sample->contact },
            { .type = EV_KEY, .code = BTN_TOOL_PEN, .value = sample->contact },
            { .type = EV_ABS, .code = ABS_X, .value = sample->x },
            { .type = EV_ABS, .code = ABS_Y, .value = sample->y },
            { .type = EV_ABS, .code = ABS_PRESSURE, .value = sample->pressure },
            { .type = EV_ABS, .code = ABS_TILT_X, .value = sample->tilt_x },
            { .type = EV_ABS, .code = ABS_TILT_Y, .value = sample->tilt_y },
            { .type = EV_SYN, .code = SYN_REPORT },
        };
        if (write(writer, frame, sizeof frame) != (ssize_t)sizeof frame ||
            !observe_frame(reader, &observed, index))
            return false;
#ifdef RETE_PEN_DRAW
        if (!draw_expect(progress, 'F'))
            return false;
#endif
    }
    struct pollfd pending = { .fd = reader, .events = POLLIN };
    return poll(&pending, 1, 100) == 0;
}

int main(int argc, char **argv)
{
    (void)argv;
    struct pen_sample samples[FRAME_COUNT];
    if (argc != 1 || !fixture_boot() || !loopback_only() || !fixture_trace(samples)) {
        fputs("RETE_PEN_V1_FAIL preflight\n", stderr);
        return 1;
    }
    int writer = open_character("/dev/uinput", makedev(10, 223), O_WRONLY);
    bool created = writer >= 0 && setup_pen(writer);
    int reader = created ? open_pen_reader(writer) : -1;
    bool passed = reader >= 0 && replay_pen(writer, reader, samples);
    if (reader >= 0 && close(reader) != 0)
        passed = false;
    if (created && ioctl(writer, UI_DEV_DESTROY) != 0)
        passed = false;
    if (writer >= 0 && close(writer) != 0)
        passed = false;
    if (!passed) {
        fputs("RETE_PEN_V1_FAIL evdev\n", stderr);
        return 1;
    }
    return puts(PASS_MARKER) == EOF || fflush(stdout) == EOF;
}
