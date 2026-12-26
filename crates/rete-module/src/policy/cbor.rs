//! Minimal canonical CBOR codec for policy bundles and fixture corpora.
//!
//! Canonical form follows PRD-2 appendix G and PRD-3 형식 동결표:
//!
//! * definite-length arrays, maps and byte/text strings only;
//! * shortest integer and length encodings;
//! * map keys ordered by encoded byte length, then bytewise lexicographic
//!   order, with duplicate keys rejected;
//! * no trailing bytes;
//! * null, negative integers, tags, simple values (other than booleans) and
//!   floats are rejected.
//!
//! The pure core owns the canonical byte rules; cryptography stays behind
//! [`crate::identity::IdentityCrypto`].

/// Canonical CBOR decode failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CborError {
    Truncated,
    TrailingBytes,
    NonCanonical,
    WrongType,
    InvalidUtf8,
    InvalidLength,
    DuplicateKey,
    KeyOrder,
}

pub(crate) type CborResult<T> = Result<T, CborError>;

/// Minimal CBOR encoder with canonical integer and length headers.
pub(crate) struct Encoder {
    buf: Vec<u8>,
}

impl Encoder {
    pub(crate) fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn header(&mut self, major: u8, value: u64) {
        let prefix = major << 5;
        if value < 24 {
            self.buf.push(prefix | value as u8);
        } else if value <= u64::from(u8::MAX) {
            self.buf.push(prefix | 24);
            self.buf.push(value as u8);
        } else if value <= u64::from(u16::MAX) {
            self.buf.push(prefix | 25);
            self.buf.extend_from_slice(&(value as u16).to_be_bytes());
        } else if value <= u64::from(u32::MAX) {
            self.buf.push(prefix | 26);
            self.buf.extend_from_slice(&(value as u32).to_be_bytes());
        } else {
            self.buf.push(prefix | 27);
            self.buf.extend_from_slice(&value.to_be_bytes());
        }
    }

    pub(crate) fn array(&mut self, len: usize) {
        self.header(4, len as u64);
    }

    pub(crate) fn map(&mut self, len: usize) {
        self.header(5, len as u64);
    }

    pub(crate) fn bytes(&mut self, bytes: &[u8]) {
        self.header(2, bytes.len() as u64);
        self.buf.extend_from_slice(bytes);
    }

    pub(crate) fn text(&mut self, text: &str) {
        self.header(3, text.len() as u64);
        self.buf.extend_from_slice(text.as_bytes());
    }

    pub(crate) fn uint(&mut self, value: u64) {
        self.header(0, value);
    }

    pub(crate) fn raw(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub(crate) fn into_bytes(self) -> Vec<u8> {
        self.buf
    }
}

/// Encodes a canonical CBOR map from raw key/value encodings.
///
/// Keys are sorted by encoded length, then bytewise lexicographically.
/// Duplicate keys are a programming error for internal builders.
pub(crate) fn encode_map(entries: Vec<(Vec<u8>, Vec<u8>)>) -> Vec<u8> {
    let mut entries = entries;
    entries.sort_by(|(left, _), (right, _)| {
        left.len()
            .cmp(&right.len())
            .then_with(|| left.as_slice().cmp(right.as_slice()))
    });
    let mut encoder = Encoder::new();
    encoder.map(entries.len());
    for (key, value) in entries {
        encoder.raw(&key);
        encoder.raw(&value);
    }
    encoder.into_bytes()
}

pub(crate) fn encode_uint(value: u64) -> Vec<u8> {
    let mut encoder = Encoder::new();
    encoder.uint(value);
    encoder.into_bytes()
}

pub(crate) fn encode_text(value: &str) -> Vec<u8> {
    let mut encoder = Encoder::new();
    encoder.text(value);
    encoder.into_bytes()
}

/// Strict canonical CBOR decoder.
pub(crate) struct Decoder<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Decoder<'a> {
    pub(crate) fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    pub(crate) fn position(&self) -> usize {
        self.pos
    }

    pub(crate) fn slice(&self, start: usize, end: usize) -> CborResult<&'a [u8]> {
        self.bytes.get(start..end).ok_or(CborError::Truncated)
    }

    fn read_byte(&mut self) -> CborResult<u8> {
        let byte = *self.bytes.get(self.pos).ok_or(CborError::Truncated)?;
        self.pos += 1;
        Ok(byte)
    }

    fn read_be(&mut self, len: usize) -> CborResult<u64> {
        let end = self.pos.checked_add(len).ok_or(CborError::Truncated)?;
        let slice = self.bytes.get(self.pos..end).ok_or(CborError::Truncated)?;
        self.pos = end;
        let mut value = 0u64;
        for byte in slice {
            value = (value << 8) | u64::from(*byte);
        }
        Ok(value)
    }

    fn read_header(&mut self, expected_major: u8) -> CborResult<u64> {
        let initial = self.read_byte()?;
        if initial >> 5 != expected_major {
            return Err(CborError::WrongType);
        }
        let additional = initial & 0x1f;
        let value = match additional {
            0..=23 => u64::from(additional),
            24 => {
                let value = self.read_be(1)?;
                if value < 24 {
                    return Err(CborError::NonCanonical);
                }
                value
            }
            25 => {
                let value = self.read_be(2)?;
                if value < 0x100 {
                    return Err(CborError::NonCanonical);
                }
                value
            }
            26 => {
                let value = self.read_be(4)?;
                if value < 0x1_0000 {
                    return Err(CborError::NonCanonical);
                }
                value
            }
            27 => {
                let value = self.read_be(8)?;
                if value < 0x1_0000_0000 {
                    return Err(CborError::NonCanonical);
                }
                value
            }
            28..=30 => return Err(CborError::NonCanonical),
            // Indefinite length (31).
            _ => return Err(CborError::NonCanonical),
        };
        Ok(value)
    }

    pub(crate) fn expect_array_len(&mut self, expected: usize) -> CborResult<()> {
        let len = self.read_header(4)?;
        if len != expected as u64 {
            return Err(CborError::InvalidLength);
        }
        Ok(())
    }

    pub(crate) fn array_len(&mut self) -> CborResult<usize> {
        let len = self.read_header(4)?;
        let len = usize::try_from(len).map_err(|_| CborError::InvalidLength)?;
        let remaining = self.bytes.len() - self.pos;
        if len > remaining {
            return Err(CborError::InvalidLength);
        }
        Ok(len)
    }

    pub(crate) fn map_len(&mut self) -> CborResult<usize> {
        let len = self.read_header(5)?;
        let len = usize::try_from(len).map_err(|_| CborError::InvalidLength)?;
        let remaining = self.bytes.len() - self.pos;
        // Every map entry needs at least a one-byte key and one-byte value.
        if len > remaining / 2 {
            return Err(CborError::InvalidLength);
        }
        Ok(len)
    }

    pub(crate) fn uint(&mut self) -> CborResult<u64> {
        self.read_header(0)
    }

    pub(crate) fn u8(&mut self) -> CborResult<u8> {
        let value = self.uint()?;
        u8::try_from(value).map_err(|_| CborError::InvalidLength)
    }

    pub(crate) fn bool(&mut self) -> CborResult<bool> {
        let initial = self.read_byte()?;
        match initial {
            0xf4 => Ok(false),
            0xf5 => Ok(true),
            _ => Err(CborError::WrongType),
        }
    }

    pub(crate) fn bytes(&mut self) -> CborResult<&'a [u8]> {
        let len = self.read_header(2)?;
        let len = usize::try_from(len).map_err(|_| CborError::InvalidLength)?;
        let end = self.pos.checked_add(len).ok_or(CborError::Truncated)?;
        let slice = self.bytes.get(self.pos..end).ok_or(CborError::Truncated)?;
        self.pos = end;
        Ok(slice)
    }

    pub(crate) fn bytes_exact<const N: usize>(&mut self) -> CborResult<[u8; N]> {
        let slice = self.bytes()?;
        if slice.len() != N {
            return Err(CborError::InvalidLength);
        }
        let mut out = [0u8; N];
        out.copy_from_slice(slice);
        Ok(out)
    }

    pub(crate) fn text(&mut self) -> CborResult<&'a str> {
        let len = self.read_header(3)?;
        let len = usize::try_from(len).map_err(|_| CborError::InvalidLength)?;
        let end = self.pos.checked_add(len).ok_or(CborError::Truncated)?;
        let slice = self.bytes.get(self.pos..end).ok_or(CborError::Truncated)?;
        self.pos = end;
        core::str::from_utf8(slice).map_err(|_| CborError::InvalidUtf8)
    }

    pub(crate) fn finish(self) -> CborResult<()> {
        if self.pos == self.bytes.len() {
            Ok(())
        } else {
            Err(CborError::TrailingBytes)
        }
    }
}

/// Decodes a canonical map with text keys, calling `parse_value` for each.
///
/// The parser must consume exactly one value after each key.
pub(crate) fn decode_text_map<F, T>(
    decoder: &mut Decoder<'_>,
    mut parse_value: F,
) -> CborResult<Vec<(String, T)>>
where
    F: FnMut(&mut Decoder<'_>, &str) -> CborResult<T>,
{
    let len = decoder.map_len()?;
    let mut out = Vec::with_capacity(len);
    let mut prev: Option<Vec<u8>> = None;
    for _ in 0..len {
        let start = decoder.position();
        let key = decoder.text()?;
        let end = decoder.position();
        let raw = decoder.slice(start, end)?.to_vec();
        check_raw_key_order(prev.as_deref(), &raw)?;
        prev = Some(raw);
        let value = parse_value(decoder, key)?;
        out.push((key.to_owned(), value));
    }
    Ok(out)
}

/// Decodes a canonical map with byte-string keys, calling `parse_value` for
/// each 16-byte key.
pub(crate) fn decode_bytes16_map<F, T>(
    decoder: &mut Decoder<'_>,
    mut parse_value: F,
) -> CborResult<Vec<([u8; 16], T)>>
where
    F: FnMut(&mut Decoder<'_>, &[u8; 16]) -> CborResult<T>,
{
    let len = decoder.map_len()?;
    let mut out = Vec::with_capacity(len);
    let mut prev: Option<Vec<u8>> = None;
    for _ in 0..len {
        let start = decoder.position();
        let key = decoder.bytes_exact::<16>()?;
        let end = decoder.position();
        let raw = decoder.slice(start, end)?.to_vec();
        check_raw_key_order(prev.as_deref(), &raw)?;
        prev = Some(raw);
        let value = parse_value(decoder, &key)?;
        out.push((key, value));
    }
    Ok(out)
}

pub(crate) fn check_raw_key_order(prev: Option<&[u8]>, raw: &[u8]) -> CborResult<()> {
    if let Some(previous) = prev {
        if previous == raw {
            return Err(CborError::DuplicateKey);
        }
        let previous_less =
            previous.len() < raw.len() || (previous.len() == raw.len() && previous < raw);
        if !previous_less {
            return Err(CborError::KeyOrder);
        }
    }
    Ok(())
}
