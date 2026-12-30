#ifndef RETE_PEN_DRAW_SURFACE_H
#define RETE_PEN_DRAW_SURFACE_H

#include <stdbool.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>

enum {
    DRAW_WIDTH = 128,
    DRAW_HEIGHT = 96,
    DRAW_LEFT = 8,
    DRAW_TOP = 8,
    DRAW_STROKE_ROWS = 64,
};

struct draw_surface {
    Display *display;
    Window window;
    GC gc;
    unsigned long black;
    unsigned long white;
    int next_index;
};

static void surface_close(struct draw_surface *surface)
{
    if (surface->display) {
        if (surface->gc)
            XFreeGC(surface->display, surface->gc);
        if (surface->window)
            XDestroyWindow(surface->display, surface->window);
        XCloseDisplay(surface->display);
    }
    *surface = (struct draw_surface){0};
}

static bool surface_verify_pixels(const struct draw_surface *surface, int painted_rows)
{
    XImage *image = XGetImage(surface->display, surface->window, 0, 0,
                             DRAW_WIDTH, DRAW_HEIGHT, AllPlanes, ZPixmap);
    if (!image)
        return false;

    bool valid = true;
    for (int y = 0; valid && y < DRAW_HEIGHT; y++) {
        int row_number = y - DRAW_TOP + 1;
        int expected_width = row_number > 0 && row_number <= painted_rows
                             ? row_number : 0;
        int white_pixels = 0;
        for (int x = 0; valid && x < DRAW_WIDTH; x++) {
            unsigned long pixel = XGetPixel(image, x, y);
            if (pixel == surface->white) {
                // Every white run must start at the left margin and have no gaps.
                valid = x - DRAW_LEFT == white_pixels;
                white_pixels++;
            } else {
                valid = pixel == surface->black;
            }
        }
        valid = valid && white_pixels == expected_width;
    }
    XDestroyImage(image);
    return valid;
}

static bool surface_open(struct draw_surface *surface)
{
    *surface = (struct draw_surface){0};
    Display *display = XOpenDisplay(":88");
    if (!display)
        return false;
    surface->display = display;

    int screen = DefaultScreen(display);
    if (DisplayWidth(display, screen) != DRAW_WIDTH ||
        DisplayHeight(display, screen) != DRAW_HEIGHT ||
        DefaultDepth(display, screen) != 24)
        goto failed;

    surface->black = BlackPixel(display, screen);
    surface->white = WhitePixel(display, screen);
    if (surface->black == surface->white)
        goto failed;

    surface->window = XCreateSimpleWindow(display, RootWindow(display, screen),
                                           0, 0, DRAW_WIDTH, DRAW_HEIGHT, 0,
                                           surface->black, surface->black);
    if (!surface->window)
        goto failed;

    XGCValues values = { .foreground = surface->white };
    surface->gc = XCreateGC(display, surface->window, GCForeground, &values);
    if (!surface->gc)
        goto failed;

    XMapWindow(display, surface->window);
    XSync(display, False);
    XWindowAttributes attributes;
    if (!XGetWindowAttributes(display, surface->window, &attributes) ||
        attributes.map_state != IsViewable || attributes.x != 0 || attributes.y != 0 ||
        attributes.width != DRAW_WIDTH || attributes.height != DRAW_HEIGHT ||
        attributes.depth != 24 || !surface_verify_pixels(surface, 0))
        goto failed;

    return true;

failed:
    surface_close(surface);
    return false;
}

static bool surface_sample(struct draw_surface *surface, int index, int pressure)
{
    if (!surface->display || index < 0 || index > DRAW_STROKE_ROWS ||
        index != surface->next_index ||
        (index == DRAW_STROKE_ROWS ? pressure != 0 : pressure < 1 || pressure > 64))
        return false;

    if (pressure > 0)
        XFillRectangle(surface->display, surface->window, surface->gc,
                       DRAW_LEFT, DRAW_TOP + index, (unsigned int)pressure, 1);

    // The trace prescribes one additional pixel per contact row, regardless of
    // the pressure used to draw it. The release row stays part of the background.
    int painted_rows = index == DRAW_STROKE_ROWS ? DRAW_STROKE_ROWS : index + 1;
    if (!surface_verify_pixels(surface, painted_rows))
        return false;
    surface->next_index++;
    return true;
}

#endif
