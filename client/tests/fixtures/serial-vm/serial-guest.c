#define _DEFAULT_SOURCE
#if !defined(__aarch64__) || !defined(__linux__)
#error "Requires an ARM64 Linux fixture guest"
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#define TTY "/dev/ttyUSB0"
#define TTY_SYSFS "/sys/class/tty/ttyUSB0"
#define PORT TTY_SYSFS "/device"
#define USB_DEVICE PORT "/../.."

static const char expected[] =
    "{\"milliunits\":1234,\"unit\":\"volt\"}\n"
    "{\"milliunits\":2345,\"unit\":\"volt\"}\n";

static int read_line(const char *path, char *buffer, int size)
{
    FILE *file = fopen(path, "r");
    if (!file)
        return 0;
    int ok = fgets(buffer, size, file) && strchr(buffer, '\n') &&
        fgetc(file) == EOF && !ferror(file);
    return fclose(file) == 0 && ok;
}

static int fixture_boot(void)
{
    char cmdline[8192];
    if (!read_line("/proc/cmdline", cmdline, sizeof(cmdline)))
        return 0;
    int matches = 0;
    for (char *token = strtok(cmdline, " \t\r\n"); token;
         token = strtok(NULL, " \t\r\n")) {
        if (strcmp(token, "rete_fixture=usb-v1") == 0)
            matches++;
        else if (strncmp(token, "rete_fixture=", sizeof("rete_fixture=") - 1) == 0)
            return 0;
    }
    return matches == 1;
}

static int only_loopback(void)
{
    DIR *interfaces = opendir("/sys/class/net");
    if (!interfaces)
        return 0;
    struct dirent *entry;
    int ok = 1;
    errno = 0;
    while ((entry = readdir(interfaces)) != NULL) {
        const char *name = entry->d_name;
        if (strcmp(name, ".") && strcmp(name, "..") && strcmp(name, "lo")) {
            ok = 0;
            break;
        }
    }
    ok = ok && !errno;
    return closedir(interfaces) == 0 && ok;
}

static int64_t monotonic_ms(void)
{
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0)
        return -1;
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int wait_for_tty(struct stat *device)
{
    int64_t start = monotonic_ms();
    if (start < 0)
        return 0;
    for (;;) {
        if (lstat(TTY, device) == 0)
            return S_ISCHR(device->st_mode);
        if (errno != ENOENT)
            return 0;
        int64_t now = monotonic_ms();
        if (now < 0 || now - start >= 10000)
            return 0;
        const struct timespec pause = { .tv_nsec = 50000000 };
        nanosleep(&pause, NULL);
    }
}

static int attribute_is(const char *path, const char *expected_value)
{
    char value[128];
    return read_line(path, value, sizeof(value)) && strcmp(value, expected_value) == 0;
}

static int fixture_device(const struct stat *device)
{
    char driver[256];
    ssize_t length = readlink(PORT "/driver", driver, sizeof(driver) - 1);
    if (length <= 0 || (size_t)length >= sizeof(driver) - 1)
        return 0;
    driver[length] = '\0';
    const char *basename = strrchr(driver, '/');
    char dev_number[64];
    snprintf(dev_number, sizeof(dev_number), "%u:%u\n",
             major(device->st_rdev), minor(device->st_rdev));
    return basename && strcmp(basename + 1, "ftdi_sio") == 0 &&
        attribute_is(TTY_SYSFS "/dev", dev_number) &&
        attribute_is(USB_DEVICE "/idVendor", "0403\n") &&
        attribute_is(USB_DEVICE "/idProduct", "6001\n") &&
        attribute_is(USB_DEVICE "/serial", "RETE-FIXTURE-665\n");
}

static int configure_tty(int fd)
{
    struct termios settings;
    if (tcgetattr(fd, &settings) != 0)
        return 0;
    cfmakeraw(&settings);
    settings.c_cflag = (settings.c_cflag & ~(CRTSCTS | CSTOPB)) | CLOCAL | CREAD;
    settings.c_iflag &= ~(IXOFF | IXANY);
    settings.c_cc[VMIN] = 1;
    settings.c_cc[VTIME] = 0;
    return cfsetispeed(&settings, B115200) == 0 &&
        cfsetospeed(&settings, B115200) == 0 &&
        tcsetattr(fd, TCSAFLUSH, &settings) == 0;
}

static int receive_samples(int fd)
{
    int64_t start = monotonic_ms();
    if (start < 0)
        return 0;
    int64_t deadline = start + 10000;
    size_t received = 0;
    for (;;) {
        int64_t now = monotonic_ms();
        if (now < 0)
            return 0;
        int complete = received == sizeof(expected) - 1;
        struct pollfd input = { .fd = fd, .events = POLLIN };
        int ready = poll(&input, 1, now < deadline ? (int)(deadline - now) : 0);
        if (ready < 0 && errno == EINTR && now < deadline)
            continue;
        if (ready == 0)
            return complete;
        if (now >= deadline || ready != 1 || input.revents != POLLIN || complete)
            return 0;

        char chunk[sizeof(expected)];
        ssize_t count = read(fd, chunk, sizeof(chunk));
        if (count < 0 && (errno == EINTR || errno == EAGAIN))
            continue;
        if (count <= 0 || (size_t)count > sizeof(expected) - 1 - received ||
            memcmp(chunk, expected + received, (size_t)count) != 0)
            return 0;
        received += (size_t)count;
        if (received == sizeof(expected) - 1) {
            now = monotonic_ms();
            if (now < 0 || now >= deadline)
                return 0;
            deadline = now + 250;
        }
    }
}

int main(int argc, char **argv)
{
    (void)argv;
    struct stat before, after;
    if (argc != 1 || getppid() != 1 || !fixture_boot() || !only_loopback()) {
        fputs("Fixture guest guard failed\n", stderr);
        return 1;
    }
    if (!wait_for_tty(&before) || !fixture_device(&before)) {
        fputs("Fixture tty identity check failed\n", stderr);
        return 1;
    }
    int fd = open(TTY, O_RDONLY | O_NOCTTY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0 || fstat(fd, &after) != 0 || !S_ISCHR(after.st_mode) ||
        before.st_dev != after.st_dev || before.st_ino != after.st_ino ||
        before.st_rdev != after.st_rdev || !configure_tty(fd)) {
        fputs("Fixture tty setup failed\n", stderr);
        return 1;
    }

    int ok = puts("RETE_USB_READY") != EOF && fflush(stdout) == 0 && receive_samples(fd);
    if (close(fd) != 0 || !ok)
        return fputs("Fixture serial samples rejected\n", stderr), 1;
    return puts("RETE_USB_PASS") == EOF || fflush(stdout) != 0;
}
