#define _POSIX_C_SOURCE 200809L
#include <ghostty/vt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

enum { ROUNDS = 7, COLS = 80, ROWS = 24 };
static const uint8_t alternate_exit[] = "\x1b[?1049l";

static void require(int condition, const char *message) {
    if (!condition) {
        fprintf(stderr, "%s\n", message);
        exit(EXIT_FAILURE);
    }
}

static double now_ms(void) {
    struct timespec now;
    require(clock_gettime(CLOCK_MONOTONIC, &now) == 0, "Monotonic clock failed");
    return (double)now.tv_sec * 1000 + (double)now.tv_nsec / 1000000;
}

static void check_screen(GhosttyTerminal terminal, GhosttyTerminalScreen expected) {
    GhosttyTerminalScreen screen;
    require(ghostty_terminal_get(terminal, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN,
                                 &screen) == GHOSTTY_SUCCESS &&
            screen == expected, "Unexpected active screen");
}

static void check_line(GhosttyTerminal terminal, GhosttyPointTag tag, uint32_t row,
                       const char *suffix) {
    // The two wide Korean characters occupy columns 0–3.
    for (uint16_t i = 0; i < 2; i++) {
        GhosttyGridRef ref;
        GhosttyPoint point = { .tag = tag, .value.coordinate = { 2 * i, row } };
        uint32_t cp;
        size_t count;
        require(ghostty_terminal_grid_ref(terminal, point, &ref) == GHOSTTY_SUCCESS &&
                ghostty_grid_ref_graphemes(&ref, &cp, 1, &count) == GHOSTTY_SUCCESS &&
                count == 1 && cp == (i == 0 ? 0xd55cU : 0xae00U), "Unexpected Korean cell");
    }

    for (uint16_t i = 0; ; i++) {
        GhosttyGridRef ref;
        GhosttyPoint point = { .tag = tag, .value.coordinate = { 4 + i, row } };
        uint32_t cp;
        size_t count;
        require(ghostty_terminal_grid_ref(terminal, point, &ref) == GHOSTTY_SUCCESS &&
                ghostty_grid_ref_graphemes(&ref, &cp, 1, &count) == GHOSTTY_SUCCESS,
                "Could not read line suffix");
        if (!suffix[i]) {
            require(count == 0 || (count == 1 && cp == ' '), "Expected blank after line");
            break;
        }
        require(count == 1 && cp == (uint32_t)suffix[i], "Unexpected line suffix");
    }
}

static double measure_round(const uint8_t *input, size_t length, size_t split) {
    GhosttyTerminal terminal;
    require(ghostty_terminal_new(NULL, &terminal, COLS, ROWS) == GHOSTTY_SUCCESS,
            "Terminal creation failed");
    size_t lines = 1000;
    size_t bytes = SIZE_MAX;
    require(ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES,
                                 &lines) == GHOSTTY_SUCCESS &&
            ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES,
                                 &bytes) == GHOSTTY_SUCCESS, "Scrollback setup failed");

    double start = now_ms();
    ghostty_terminal_vt_write(terminal, input, split);
    double elapsed = now_ms() - start;
    check_screen(terminal, GHOSTTY_TERMINAL_SCREEN_ALTERNATE);
    check_line(terminal, GHOSTTY_POINT_TAG_ACTIVE, 0, " ALT");
    GhosttyPoint point = { .tag = GHOSTTY_POINT_TAG_ACTIVE };
    GhosttyGridRef ref;
    GhosttyStyle style;
    require(ghostty_terminal_grid_ref(terminal, point, &ref) == GHOSTTY_SUCCESS &&
            ghostty_grid_ref_style(&ref, &style) == GHOSTTY_SUCCESS &&
            style.fg_color.tag == GHOSTTY_STYLE_COLOR_PALETTE &&
            style.fg_color.value.palette == 1, "Expected red foreground");

    start = now_ms();
    ghostty_terminal_vt_write(terminal, input + split, length - split);
    elapsed += now_ms() - start;
    check_screen(terminal, GHOSTTY_TERMINAL_SCREEN_PRIMARY);
    size_t history;
    require(ghostty_terminal_get(terminal, GHOSTTY_TERMINAL_DATA_SCROLLBACK_ROWS,
                                 &history) == GHOSTTY_SUCCESS &&
            history == 489, "Unexpected scrollback length");
    check_line(terminal, GHOSTTY_POINT_TAG_HISTORY, 0, " log");
    check_line(terminal, GHOSTTY_POINT_TAG_ACTIVE, ROWS - 1, " MAIN");

    uint16_t cols, rows;
    require(ghostty_terminal_resize(terminal, 100, ROWS, 8, 16) == GHOSTTY_SUCCESS &&
            ghostty_terminal_get(terminal, GHOSTTY_TERMINAL_DATA_COLS, &cols) == GHOSTTY_SUCCESS &&
            ghostty_terminal_get(terminal, GHOSTTY_TERMINAL_DATA_ROWS, &rows) == GHOSTTY_SUCCESS &&
            cols == 100 && rows == ROWS, "Resize failed");
    check_line(terminal, GHOSTTY_POINT_TAG_ACTIVE, ROWS - 1, " MAIN");
    ghostty_terminal_free(terminal);
    return elapsed;
}

static int compare_times(const void *a, const void *b) {
    double left = *(const double *)a, right = *(const double *)b;
    return (left > right) - (left < right);
}

int main(void) {
    const char *version = ghostty_version();
    require(strcmp(GHOSTTY_VT_VERSION, "1.1.0") == 0 &&
            strncmp(version, "1.1.0", 5) == 0 &&
            (version[5] == '\0' || version[5] == '-' || version[5] == '+'),
            "Expected libghostty-vt 1.1.0 headers and library");

    uint8_t input[65536];
    size_t length = fread(input, 1, sizeof(input), stdin);
    size_t tail = sizeof(alternate_exit) - 1;
    require(!ferror(stdin) && feof(stdin) && length > tail, "Invalid VT corpus size");
    size_t split = length - tail;
    require(memcmp(input + split, alternate_exit, tail) == 0, "Invalid VT corpus suffix");

    measure_round(input, length, split);
    double times[ROUNDS];
    for (size_t i = 0; i < ROUNDS; i++) {
        times[i] = measure_round(input, length, split);
    }
    qsort(times, ROUNDS, sizeof(times[0]), compare_times);
    printf("{\"engine\":\"ghostty\",\"version\":\"%s\",\"bytes\":%zu,"
           "\"rounds\":%d,\"median_ms\":%.6f}\n", version, length, ROUNDS, times[ROUNDS / 2]);
    return EXIT_SUCCESS;
}
