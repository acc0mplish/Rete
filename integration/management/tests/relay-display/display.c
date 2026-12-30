#include <gtk/gtk.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { SCREEN = 1, INPUT = 2, HEADER_BYTES = 4, TARGETS = 4 };

static unsigned char fixture_byte(size_t index, int role, int generation)
{
    return (unsigned char)((index * 31 + role * 17 + generation * 13) & 255);
}

static gboolean read_frame(unsigned char *frame, size_t size, int role, int generation)
{
    if (fread(frame, 1, size, stdin) != size || fgetc(stdin) != EOF || ferror(stdin))
        return FALSE;

    size_t kib = size / 1024;
    if (frame[0] != generation || frame[1] != role ||
        frame[2] != (kib >> 8) || frame[3] != (kib & 255))
        return FALSE;

    for (size_t i = HEADER_BYTES; i < size; ++i) {
        if (frame[i] != fixture_byte(i, role, generation))
            return FALSE;
    }
    return TRUE;
}

static gboolean draw_frame(GtkWidget *area, cairo_t *cr, gpointer data)
{
    (void)area;
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_set_source_surface(cr, data, 0, 0);
    cairo_paint(cr);
    return TRUE;
}

static int painted_target(GdkPixbuf *pixbuf, const unsigned char *frame, int side)
{
    if (!pixbuf || gdk_pixbuf_get_width(pixbuf) != side ||
        gdk_pixbuf_get_height(pixbuf) != side ||
        gdk_pixbuf_get_colorspace(pixbuf) != GDK_COLORSPACE_RGB ||
        gdk_pixbuf_get_bits_per_sample(pixbuf) != 8)
        return -1;

    int channels = gdk_pixbuf_get_n_channels(pixbuf);
    if (channels != 3 && channels != 4)
        return -1;

    const guchar *pixels = gdk_pixbuf_read_pixels(pixbuf);
    for (int y = 0; y < side; ++y) {
        const guchar *row = pixels + y * gdk_pixbuf_get_rowstride(pixbuf);
        for (int x = 0; x < side; ++x) {
            if (memcmp(row + x * channels, frame + 4 * (y * side + x), 3) != 0)
                return -1;
        }
    }

    /* Red channel of the first pixel after the four-byte header. */
    return (pixels[channels] + 17) % TARGETS;
}

static int show_screen(const unsigned char *frame, int side)
{
    cairo_surface_t *surface = cairo_image_surface_create(CAIRO_FORMAT_RGB24, side, side);
    if (cairo_surface_status(surface) != CAIRO_STATUS_SUCCESS) {
        cairo_surface_destroy(surface);
        return -1;
    }

    unsigned char *pixels = cairo_image_surface_get_data(surface);
    int stride = cairo_image_surface_get_stride(surface);
    for (int y = 0; y < side; ++y) {
        guint32 *row = (guint32 *)(pixels + y * stride);
        for (int x = 0; x < side; ++x) {
            const unsigned char *rgb = frame + 4 * (y * side + x);
            row[x] = ((guint32)rgb[0] << 16) | ((guint32)rgb[1] << 8) | rgb[2];
        }
    }
    cairo_surface_mark_dirty(surface);

    GtkWidget *window = gtk_offscreen_window_new();
    GtkWidget *area = gtk_drawing_area_new();
    gtk_widget_set_size_request(area, side, side);
    gtk_container_add(GTK_CONTAINER(window), area);
    g_signal_connect(area, "draw", G_CALLBACK(draw_frame), surface);
    gtk_widget_show_all(window);
    GtkAllocation allocation = {0, 0, side, side};
    gtk_widget_size_allocate(window, &allocation);

    cairo_surface_t *backing =
        gtk_offscreen_window_get_surface(GTK_OFFSCREEN_WINDOW(window));
    if (!backing) {
        gtk_widget_destroy(window);
        cairo_surface_destroy(surface);
        return -1;
    }
    cairo_t *cr = cairo_create(backing);
    gtk_widget_draw(window, cr);
    cairo_destroy(cr);

    GdkPixbuf *pixbuf = gtk_offscreen_window_get_pixbuf(GTK_OFFSCREEN_WINDOW(window));
    int target = painted_target(pixbuf, frame, side);
    g_clear_object(&pixbuf);
    gtk_widget_destroy(window);
    cairo_surface_destroy(surface);
    return target;
}

struct Selection {
    GtkToggleButton *buttons[TARGETS];
    int signals;
    int target;
};

static void observe_click(GtkButton *clicked, gpointer data)
{
    struct Selection *selection = data;
    ++selection->signals;
    selection->target = -1;

    int active = 0;
    for (int i = 0; i < TARGETS; ++i) {
        GtkToggleButton *button = selection->buttons[i];
        if (gtk_toggle_button_get_active(button)) {
            ++active;
            if (GTK_BUTTON(button) == clicked)
                selection->target = i;
        }
    }
    if (active != 1)
        selection->target = -1;
}

static int select_input(int target)
{
    const char *labels[TARGETS] = {"0", "1", "2", "3"};
    struct Selection selection = {.target = -1};
    GtkWidget *window = gtk_offscreen_window_new();
    GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
    gtk_container_add(GTK_CONTAINER(window), box);

    for (int i = 0; i < TARGETS; ++i) {
        GtkWidget *button = gtk_toggle_button_new_with_label(labels[i]);
        selection.buttons[i] = GTK_TOGGLE_BUTTON(button);
        gtk_container_add(GTK_CONTAINER(box), button);
    }
    for (int i = 0; i < TARGETS; ++i)
        g_signal_connect_after(selection.buttons[i], "clicked", G_CALLBACK(observe_click), &selection);

    gtk_button_clicked(GTK_BUTTON(selection.buttons[target]));
    int result = selection.signals == 1 && selection.target == target ? target : -1;
    gtk_widget_destroy(window);
    return result;
}

int main(int argc, char **argv)
{
    if (argc != 4 || g_strcmp0(getenv("RETE_GTK_FIXTURE"), "1") != 0 ||
        g_strcmp0(getenv("DISPLAY"), ":97") != 0)
        return EXIT_FAILURE;

    int role = strcmp(argv[1], "screen") == 0 ? SCREEN :
               strcmp(argv[1], "input") == 0 ? INPUT : 0;
    if (!role || argv[2][0] < '1' || argv[2][0] > '4' || argv[2][1] != '\0')
        return EXIT_FAILURE;

    int side = strcmp(argv[3], "16384") == 0 ? 64 :
               strcmp(argv[3], "262144") == 0 ? 256 : 0;
    if (!side)
        return EXIT_FAILURE;

    int generation = argv[2][0] - '0';
    size_t size = (size_t)side * side * 4;
    unsigned char *frame = g_malloc(size);
    int target = -1;
    if (read_frame(frame, size, role, generation)) {
        gdk_set_allowed_backends("x11");
        if (gtk_init_check(NULL, NULL))
            target = role == SCREEN ? show_screen(frame, side) : select_input(frame[4] % TARGETS);
    }
    g_free(frame);

    if (target < 0)
        return EXIT_FAILURE;
    if (printf("OK %s %d %zu %d\n", argv[1], generation, size, target) < 0 ||
        fflush(stdout) == EOF)
        return EXIT_FAILURE;
    return EXIT_SUCCESS;
}
