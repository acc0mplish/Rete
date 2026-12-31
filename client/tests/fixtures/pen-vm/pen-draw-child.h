#ifndef RETE_PEN_DRAW_CHILD_H
#define RETE_PEN_DRAW_CHILD_H

#include <signal.h>
#include <sys/wait.h>

#define PASS_MARKER "RETE_PEN_DRAW_V1_PASS_65_FRAMES"

static bool replay(int writer, int reader, const struct pen_sample samples[FRAME_COUNT], int progress);

static void draw_exec(int input, int output)
{
    char *const args[] = { "/draw-pen", NULL };
    char *const env[] = { "DISPLAY=:88", "LC_ALL=C", NULL };
    if (dup2(input, STDIN_FILENO) == STDIN_FILENO &&
        dup2(output, STDOUT_FILENO) == STDOUT_FILENO &&
        close_range(STDERR_FILENO, ~0U, 0) == 0)
        execve(args[0], args, env);
    _exit(127);
}

static bool draw_expect(int progress, char expected)
{
    struct pollfd ready = { .fd = progress, .events = POLLIN };
    char byte;
    return poll(&ready, 1, expected == 'R' ? 5000 : 2000) == 1 &&
           (ready.revents & POLLIN) && read(progress, &byte, 1) == 1 && byte == expected;
}

static bool draw_wait(pid_t *child, int *status)
{
    for (int attempt = 0; attempt <= 200; attempt++) {
        pid_t result = waitpid(*child, status, WNOHANG);
        if (result == *child) {
            *child = -1;
            return true;
        }
        if (result < 0 && errno != EINTR) {
            if (errno == ECHILD)
                *child = -1;
            return false;
        }
        if (attempt < 200)
            (void)poll(NULL, 0, 10);
    }
    return false;
}

static bool replay_pen(int writer, int reader, const struct pen_sample samples[FRAME_COUNT])
{
    int input = open_pen_reader(writer);
    if (input < 0)
        return false;

    int progress[2];
    if (pipe2(progress, O_CLOEXEC | O_NONBLOCK) != 0) {
        close(input);
        return false;
    }

    // Keep dup2 sources distinct from the standard descriptors.
    pid_t child = -1;
    if (input > STDERR_FILENO && progress[0] > STDERR_FILENO && progress[1] > STDERR_FILENO)
        child = fork();
    if (child == 0)
        draw_exec(input, progress[1]);

    bool closed_input = close(input) == 0;
    bool closed_output = close(progress[1]) == 0;
    int status;
    char extra;
    bool passed = child > 0 && closed_input && closed_output &&
                  draw_expect(progress[0], 'R') && replay(writer, reader, samples, progress[0]) &&
                  draw_wait(&child, &status) && WIFEXITED(status) && WEXITSTATUS(status) == 0 &&
                  read(progress[0], &extra, 1) == 0;
    if (close(progress[0]) != 0)
        passed = false;
    if (child > 0) {
        (void)kill(child, SIGKILL);
        (void)draw_wait(&child, &status);
    }
    return passed;
}

#endif
