const MAX_DIMENSION = 8192;
const MAX_PIXELS = 4194304;

function isSharedBuffer(buffer) {
  if (typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer) {
    return true;
  }
  const tag = Object.prototype.toString.call(buffer);
  return tag === '[object SharedArrayBuffer]' ||
    (buffer && buffer.constructor && buffer.constructor.name === 'SharedArrayBuffer');
}

/**
 * Encode RGBA pixels as a binary P6 PPM with alpha composited over white.
 *
 * @param {{ width: number, height: number, data: Uint8ClampedArray }} image
 * @returns {Buffer} P6 header followed by RGB bytes
 */
export function encodePpm(image) {
  if (image === null || typeof image !== 'object') {
    throw new TypeError('image must be an object');
  }

  const { width, height, data } = image;

  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) {
    throw new TypeError('width and height must be safe integers');
  }
  if (width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new RangeError(`width and height must be between 1 and ${MAX_DIMENSION}`);
  }
  if (width * height > MAX_PIXELS) {
    throw new RangeError(`width * height must not exceed ${MAX_PIXELS}`);
  }

  if (!(data instanceof Uint8ClampedArray)) {
    throw new TypeError('image.data must be a Uint8ClampedArray');
  }
  if (isSharedBuffer(data.buffer)) {
    throw new TypeError('image.data must not use a SharedArrayBuffer');
  }
  if (data.length !== width * height * 4) {
    throw new RangeError('image.data length must equal width * height * 4');
  }

  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, 'ascii');
  const output = Buffer.allocUnsafe(header.length + width * height * 3);
  header.copy(output, 0);

  let out = header.length;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 255) {
      output[out++] = data[i];
      output[out++] = data[i + 1];
      output[out++] = data[i + 2];
    } else if (alpha === 0) {
      output[out++] = 255;
      output[out++] = 255;
      output[out++] = 255;
    } else {
      const inverse = 255 - alpha;
      output[out++] = (data[i] * alpha + 255 * inverse + 127) / 255 | 0;
      output[out++] = (data[i + 1] * alpha + 255 * inverse + 127) / 255 | 0;
      output[out++] = (data[i + 2] * alpha + 255 * inverse + 127) / 255 | 0;
    }
  }

  return output;
}
