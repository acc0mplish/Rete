use super::{BgraFrame, Blocked, Composition, NonZeroU32};

// Five rows of three bits per digit, most-significant bit on the left.
const DIGITS: [[u8; 5]; 10] = [
    [7, 5, 5, 5, 7],
    [2, 6, 2, 2, 7],
    [7, 1, 7, 4, 7],
    [7, 1, 7, 1, 7],
    [5, 5, 7, 1, 1],
    [7, 4, 7, 1, 7],
    [7, 4, 7, 5, 7],
    [7, 1, 2, 2, 2],
    [7, 5, 7, 5, 7],
    [7, 5, 7, 1, 7],
];
const SCALE: usize = 3;
const TILE_HEIGHT: usize = 7 * SCALE;
const GAP: usize = 4 * SCALE;

pub(super) fn render(number: NonZeroU32, frame: BgraFrame<'_>) -> Result<Composition, Blocked> {
    let row_bytes = frame.width.checked_mul(4).ok_or(Blocked::InvalidLayout)?;
    let length = frame
        .stride
        .checked_mul(frame.height)
        .ok_or(Blocked::InvalidLayout)?;
    if row_bytes == 0 || frame.height == 0 || frame.stride < row_bytes || frame.bytes.len() < length
    {
        return Err(Blocked::InvalidLayout);
    }

    let number = number.to_string();
    let digits = number.as_bytes();
    let tile_width = (1 + 4 * digits.len()) * SCALE;
    if frame.width < tile_width || frame.height < TILE_HEIGHT {
        return Err(Blocked::InsufficientSpace);
    }
    let (width, height) = (frame.width, frame.height);
    let positions = || {
        (0..=height - TILE_HEIGHT)
            .step_by(TILE_HEIGHT + GAP)
            .flat_map(move |y| {
                (0..=width - tile_width)
                    .step_by(tile_width + GAP)
                    .map(move |x| (x, y))
            })
    };
    if positions().nth(1).is_none() {
        return Err(Blocked::InsufficientSpace);
    }
    for (x, y) in positions() {
        for row in y..y + TILE_HEIGHT {
            let start = row * frame.stride + x * 4;
            if frame.bytes[start..start + tile_width * 4]
                .chunks_exact(4)
                .any(|pixel| pixel[3] != 255)
            {
                return Err(Blocked::NonOpaqueTile);
            }
        }
    }
    for (x, y) in positions() {
        for dy in 0..TILE_HEIGHT {
            for dx in 0..tile_width {
                let (column, row) = (dx / SCALE, dy / SCALE);
                let ink = row > 0 && row < 6 && column > 0 && {
                    let offset = column - 1;
                    let glyph_column = offset % 4;
                    glyph_column < 3
                        && DIGITS[(digits[offset / 4] - b'0') as usize][row - 1]
                            & (4 >> glyph_column)
                            != 0
                };
                let pixel = (y + dy) * frame.stride + (x + dx) * 4;
                frame.bytes[pixel..pixel + 3].fill(if ink { 255 } else { 0 });
            }
        }
    }
    Ok(Composition::Applied)
}
