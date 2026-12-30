#ifndef RETE_PEN_READER_H
#define RETE_PEN_READER_H

static int open_character(const char *path, dev_t device, int access)
{
    struct stat before, after;
    if (lstat(path, &before) != 0 || !S_ISCHR(before.st_mode) || before.st_rdev != device)
        return -1;
    int fd = open(path, access | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0)
        return -1;
    if (fstat(fd, &after) == 0 && S_ISCHR(after.st_mode) && after.st_rdev == device &&
        before.st_dev == after.st_dev && before.st_ino == after.st_ino)
        return fd;
    close(fd);
    return -1;
}

static bool numbered_name(const char *name, const char *prefix)
{
    size_t length = strlen(prefix);
    return strncmp(name, prefix, length) == 0 &&
           name[length] && strlen(name + length) <= 10 &&
           strspn(name + length, "0123456789") == strlen(name + length);
}

static int find_pen_reader(const char *directory)
{
    DIR *children = opendir(directory);
    if (!children)
        return -1;
    char event[16] = "";
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(children))) {
        if (!numbered_name(entry->d_name, "event"))
            continue;
        if (event[0])
            break;
        memcpy(event, entry->d_name, strlen(entry->d_name) + 1);
    }
    bool unique = !entry && !errno && event[0];
    closedir(children);
    if (!unique)
        return -1;

    char sysdev[128], device[64], number[32] = {0};
    snprintf(sysdev, sizeof sysdev, "%s/%s/dev", directory, event);
    size_t length = read_file(sysdev, number, sizeof number - 1);
    unsigned dev_major, dev_minor;
    int consumed = 0;
    if (!length || sscanf(number, "%u:%u%n", &dev_major, &dev_minor, &consumed) != 2 ||
        (size_t)consumed + 1 != length || number[consumed] != '\n' || dev_major != 13)
        return -1;
    snprintf(device, sizeof device, "/dev/input/%s", event);
    return open_character(device, makedev(dev_major, dev_minor), O_RDONLY);
}

static int open_pen_reader(int writer)
{
    char sysname[32] = {0};
    if (ioctl(writer, UI_GET_SYSNAME(sizeof sysname), sysname) < 0 ||
        !memchr(sysname, '\0', sizeof sysname) || !numbered_name(sysname, "input"))
        return -1;
    char directory[64];
    snprintf(directory, sizeof directory, "/sys/devices/virtual/input/%s", sysname);

    for (int attempt = 0; attempt < 100; attempt++) {
        int fd = find_pen_reader(directory);
        if (fd >= 0) {
            char name[sizeof PEN_NAME] = {0};
            struct input_id id;
            if (ioctl(fd, EVIOCGNAME(sizeof name), name) == (int)sizeof name &&
                memcmp(name, PEN_NAME, sizeof name) == 0 && ioctl(fd, EVIOCGID, &id) == 0 &&
                id.bustype == BUS_VIRTUAL && id.vendor == 0x5245 &&
                id.product == 0x0664 && id.version == 1)
                return fd;
            close(fd);
            return -1;
        }
        if (poll(NULL, 0, 20) != 0)
            return -1;
    }
    return -1;
}

struct pen_state {
    int values[7];
};

static bool observe_frame(int fd, struct pen_state *state, int index)
{
    static const unsigned short types[] = { EV_KEY, EV_KEY, EV_ABS, EV_ABS, EV_ABS, EV_ABS, EV_ABS };
    static const unsigned short codes[] = {
        BTN_TOUCH, BTN_TOOL_PEN, ABS_X, ABS_Y, ABS_PRESSURE, ABS_TILT_X, ABS_TILT_Y,
    };
    int contact = index < 64;
    int tilt = (contact ? index : 63) - 32;
    const int expected[] = { contact, contact, 16, 32, contact ? index + 1 : 0, tilt, -tilt };
    unsigned pending = 0;
    for (size_t field = 0; field < sizeof codes / sizeof codes[0]; field++) {
        if (state->values[field] != expected[field])
            pending |= 1u << field;
    }

    for (size_t count = 0; count <= sizeof codes / sizeof codes[0]; count++) {
        struct pollfd ready = { .fd = fd, .events = POLLIN };
        struct input_event event;
        if (poll(&ready, 1, 500) != 1 || ready.revents != POLLIN ||
            read(fd, &event, sizeof event) != (ssize_t)sizeof event)
            return false;
        if (event.type == EV_SYN)
            return event.code == SYN_REPORT && event.value == 0 && pending == 0;
        size_t field = 0;
        while (field < sizeof codes / sizeof codes[0] &&
               (event.type != types[field] || event.code != codes[field]))
            field++;
        if (field == sizeof codes / sizeof codes[0] ||
            !(pending & (1u << field)) || event.value != expected[field])
            return false;
        pending &= ~(1u << field);
        state->values[field] = event.value;
    }
    return false;
}

#endif
