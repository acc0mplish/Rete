"""Private X11 presentation for the eight fixed synthetic session rounds."""

from contextlib import contextmanager

from display_fixture import ORDER, decode, quadrant_point, require, trusted_frames
from display_server import authenticated_display, deadline, private_server, require_guest

WINDOW_ORIGIN = 8
MAX_SIDE = 256
COLOR_MASK = 0xFFFFFF
RECOVERY_ROUNDS = ORDER[2:4]


def required_rounds(recovery):
    """Select only the fixed recovery suffix, never an untrusted custom order."""
    require(type(recovery) is bool, "invalid recovery selection")
    rounds = RECOVERY_ROUNDS if recovery else ORDER
    require(len(rounds) == (2 if recovery else 8)
            and rounds == (ORDER[2:4] if recovery else ORDER),
            "unexpected presentation order")
    return rounds


class PrivateView:
    def __init__(self, connection, frames, recovery=False):
        order = required_rounds(recovery)
        from Xlib import X

        self.connection = connection
        self.frames = frames
        self.order = order
        self.round = 0
        self.awaiting_point = False
        self.failed = False
        self.x_error = False
        connection.set_error_handler(self._record_error)
        screen = connection.screen()
        info = connection.display.info
        require(
            screen.root_depth == 24 and screen.width_in_pixels == 272
            and screen.height_in_pixels == 272 and info.image_byte_order in (X.LSBFirst, X.MSBFirst)
            and any(fmt.depth == 24 and fmt.bits_per_pixel == 32 and fmt.scanline_pad == 32
                    for fmt in info.pixmap_formats)
            and any(visual.visual_id == screen.root_visual
                    and visual.visual_class == X.TrueColor
                    and (visual.red_mask, visual.green_mask, visual.blue_mask)
                    == (0xFF0000, 0xFF00, 0xFF)
                    for depth in screen.allowed_depths for visual in depth.visuals),
            "unexpected private X pixel format",
        )
        self.zpixmap = X.ZPixmap
        self.byte_order = "little" if info.image_byte_order == X.LSBFirst else "big"
        self.pixels = {level: (level * 0x010101).to_bytes(4, self.byte_order)
                       for level in (16, 235)}
        self.root = screen.root
        self.window = self.root.create_window(
            WINDOW_ORIGIN, WINDOW_ORIGIN, MAX_SIDE, MAX_SIDE, 0, screen.root_depth,
            X.InputOutput, X.CopyFromParent, background_pixel=0, override_redirect=True,
        )
        self.gc = self.window.create_gc()
        self.window.map()
        self._sync()
        require(self.window.get_attributes().map_state == X.IsViewable, "private window not mapped")

    def _record_error(self, _error, _request):
        self.x_error = True

    def _sync(self):
        self.connection.sync()
        require(not self.x_error, "private X request failed")

    def _check_round(self, generation, side, awaiting_point):
        require(not self.failed and self.round < len(self.order)
                and self.awaiting_point == awaiting_point
                and type(generation) is int and type(side) is int
                and (generation, side) == self.order[self.round],
                "unexpected presentation round")
        self.failed = True

    def present(self, generation, side, payload_bytes):
        self._check_round(generation, side, False)
        luma = decode(payload_bytes, self.frames[generation, side], generation, side)
        self.window.configure(width=side, height=side)
        # Keep requests small even for the 256x256 frame.
        for top in range(0, side, 16):
            rows = luma[top * side:(top + 16) * side]
            pixels = b"".join(self.pixels[level] for level in rows)
            self.window.put_image(self.gc, 0, top, side, 16, self.zpixmap, 24, 0, pixels)
        self._sync()
        for quadrant in range(4):
            x, y = quadrant_point(quadrant, side)
            image = self.window.get_image(x, y, 1, 1, self.zpixmap, COLOR_MASK)
            expected = 235 if quadrant == generation - 1 else 16
            require(image.depth == 24 and len(image.data) == 4
                    and (int.from_bytes(image.data, self.byte_order) & COLOR_MASK)
                    == expected * 0x010101, "private X quadrant pixel differs")
        self.awaiting_point = True
        self.failed = False

    def point(self, generation, side, x, y):
        self._check_round(generation, side, True)
        require(type(x) is int and type(y) is int
                and (x, y) == quadrant_point(generation - 1, side),
                "unexpected private pointer target")
        self.window.warp_pointer(x, y)
        self._sync()
        pointer = self.window.query_pointer()
        root_pointer = self.root.query_pointer()
        require(pointer.same_screen and root_pointer.same_screen
                and root_pointer.child == self.window
                and (pointer.win_x, pointer.win_y) == (x, y)
                and (pointer.root_x, pointer.root_y) == (WINDOW_ORIGIN + x, WINDOW_ORIGIN + y)
                and pointer.mask == 0, "private pointer verification failed")
        self.round += 1
        self.awaiting_point = False
        self.failed = False


@contextmanager
def private_view(recovery=False):
    """Expose synchronous presentation and pointer checks to the timed coordinator."""
    order = required_rounds(recovery)
    require_guest()
    frames = trusted_frames()
    with private_server() as (server, channel, cookie):
        with deadline(5):
            view = PrivateView(authenticated_display(channel, cookie), frames, recovery)
            require(server.poll() is None, "private X server exited during setup")
        require(view.order == order and view.round == 0, "unexpected private view order")
        yield view
        require(view.round == len(order) and not view.failed and not view.awaiting_point,
                "incomplete private presentation")
        with deadline(2):
            require(server.poll() is None, "private X server exited during trial")
            view._sync()
