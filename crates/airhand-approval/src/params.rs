//! Canonical approval parameter map validation and hashing (PRD-1 section 6,
//! PRD-2 appendix G).
//!
//! The raw parameter value is a CBOR map with text keys:
//!
//! * definite-length encoding, shortest integer and length encodings;
//! * map keys ordered by encoded byte length and then bytewise lexicographic
//!   order, with duplicates rejected, recursively for nested maps;
//! * values limited to integers, text, bool, null, arrays and maps; byte
//!   strings, tags, floats and indefinite lengths are rejected;
//! * nesting depth at most four and total size at most 16 KiB, otherwise the
//!   caller maps the error to `temporarily_unavailable`.
//!
//! `params_hash` is SHA-256 of the raw canonical map bytes.

use airhand_module::identity::IdentityCrypto;

use crate::error::ParamsError;

/// Maximum nested container depth (top-level map is depth 1).
pub const MAX_PARAMS_DEPTH: usize = 4;

/// Maximum raw parameter map size in bytes (16 KiB).
pub const MAX_PARAMS_BYTES: usize = 16 * 1024;

#[derive(Debug)]
enum ParsedParams {
    UInt(u64),
    Other,
    Map(Vec<(String, ParsedParams)>),
}

struct ParamsDecoder<'a> {
    input: &'a [u8],
    pos: usize,
}

impl<'a> ParamsDecoder<'a> {
    fn new(input: &'a [u8]) -> Self {
        Self { input, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.input.len() - self.pos
    }

    fn peek_byte(&self) -> Result<u8, ParamsError> {
        self.input
            .get(self.pos)
            .copied()
            .ok_or(ParamsError::Truncated)
    }

    fn peek_major(&self) -> Result<u8, ParamsError> {
        Ok(self.peek_byte()? >> 5)
    }

    fn read_uint(&mut self, len: usize) -> Result<u64, ParamsError> {
        let end = self.pos.checked_add(len).ok_or(ParamsError::Truncated)?;
        let slice = self
            .input
            .get(self.pos..end)
            .ok_or(ParamsError::Truncated)?;
        self.pos = end;
        let mut value = 0u64;
        for byte in slice {
            value = (value << 8) | u64::from(*byte);
        }
        Ok(value)
    }

    fn read_header(&mut self, expected_major: u8) -> Result<u64, ParamsError> {
        let initial = self.peek_byte()?;
        let major = initial >> 5;
        if major != expected_major {
            return Err(match major {
                2 => ParamsError::UnsupportedValue("byte string"),
                3 => ParamsError::KeyNotText,
                6 => ParamsError::UnsupportedValue("tag"),
                _ => ParamsError::NonCanonical("unexpected major type"),
            });
        }
        self.pos += 1;
        let additional = initial & 0x1f;
        let value = match additional {
            0..=23 => u64::from(additional),
            24 => {
                let value = self.read_uint(1)?;
                if value < 24 {
                    return Err(ParamsError::NonCanonical("integer below 24"));
                }
                value
            }
            25 => {
                let value = self.read_uint(2)?;
                if value < 0x100 {
                    return Err(ParamsError::NonCanonical("integer below 256"));
                }
                value
            }
            26 => {
                let value = self.read_uint(4)?;
                if value < 0x1_0000 {
                    return Err(ParamsError::NonCanonical("integer below 65536"));
                }
                value
            }
            27 => {
                let value = self.read_uint(8)?;
                if value < 0x1_0000_0000 {
                    return Err(ParamsError::NonCanonical(
                        "integer below 2^32 encoded with 8 bytes",
                    ));
                }
                value
            }
            28..=30 => return Err(ParamsError::NonCanonical("reserved additional value")),
            31 => return Err(ParamsError::NonCanonical("indefinite length")),
            _ => unreachable!(),
        };
        Ok(value)
    }

    fn read_text(&mut self) -> Result<String, ParamsError> {
        let len = self.read_header(3)?;
        let len = usize::try_from(len).map_err(|_| ParamsError::Truncated)?;
        let end = self.pos.checked_add(len).ok_or(ParamsError::Truncated)?;
        let slice = self
            .input
            .get(self.pos..end)
            .ok_or(ParamsError::Truncated)?;
        self.pos = end;
        let text = std::str::from_utf8(slice).map_err(|_| ParamsError::InvalidUtf8)?;
        Ok(text.to_owned())
    }

    fn read_map(&mut self, depth: usize) -> Result<Vec<(String, ParsedParams)>, ParamsError> {
        if depth > MAX_PARAMS_DEPTH {
            return Err(ParamsError::DepthExceeded {
                depth,
                max: MAX_PARAMS_DEPTH,
            });
        }
        let len = self.read_header(5)?;
        let count = usize::try_from(len).map_err(|_| ParamsError::Truncated)?;
        if count > self.remaining() {
            return Err(ParamsError::Truncated);
        }
        let mut entries = Vec::with_capacity(count);
        let mut previous_key: Option<Vec<u8>> = None;
        for _ in 0..count {
            let key_start = self.pos;
            if self.peek_major()? != 3 {
                return Err(ParamsError::KeyNotText);
            }
            let key = self.read_text()?;
            let key_end = self.pos;
            let raw_key = &self.input[key_start..key_end];
            if let Some(previous) = &previous_key {
                let order = previous
                    .len()
                    .cmp(&raw_key.len())
                    .then_with(|| previous.as_slice().cmp(raw_key));
                match order {
                    std::cmp::Ordering::Equal => return Err(ParamsError::DuplicateKey),
                    std::cmp::Ordering::Greater => return Err(ParamsError::KeyOrder),
                    std::cmp::Ordering::Less => {}
                }
            }
            previous_key = Some(raw_key.to_vec());
            let value = self.read_value(depth)?;
            entries.push((key, value));
        }
        Ok(entries)
    }

    fn read_array(&mut self, depth: usize) -> Result<(), ParamsError> {
        if depth > MAX_PARAMS_DEPTH {
            return Err(ParamsError::DepthExceeded {
                depth,
                max: MAX_PARAMS_DEPTH,
            });
        }
        let len = self.read_header(4)?;
        let count = usize::try_from(len).map_err(|_| ParamsError::Truncated)?;
        if count > self.remaining() {
            return Err(ParamsError::Truncated);
        }
        for _ in 0..count {
            self.read_value(depth)?;
        }
        Ok(())
    }

    fn read_value(&mut self, depth: usize) -> Result<ParsedParams, ParamsError> {
        let initial = self.peek_byte()?;
        let major = initial >> 5;
        match major {
            0 => {
                let value = self.read_header(0)?;
                Ok(ParsedParams::UInt(value))
            }
            1 => {
                self.read_header(1)?;
                Ok(ParsedParams::Other)
            }
            2 => Err(ParamsError::UnsupportedValue("byte string")),
            3 => {
                self.read_text()?;
                Ok(ParsedParams::Other)
            }
            4 => {
                let next = depth.checked_add(1).ok_or(ParamsError::DepthExceeded {
                    depth: usize::MAX,
                    max: MAX_PARAMS_DEPTH,
                })?;
                self.read_array(next)?;
                Ok(ParsedParams::Other)
            }
            5 => {
                let next = depth.checked_add(1).ok_or(ParamsError::DepthExceeded {
                    depth: usize::MAX,
                    max: MAX_PARAMS_DEPTH,
                })?;
                let entries = self.read_map(next)?;
                Ok(ParsedParams::Map(entries))
            }
            6 => Err(ParamsError::UnsupportedValue("tag")),
            7 => {
                self.pos += 1;
                match initial & 0x1f {
                    20..=22 => Ok(ParsedParams::Other),
                    23 => Err(ParamsError::UnsupportedValue("undefined")),
                    24 => Err(ParamsError::UnsupportedValue("simple value")),
                    25..=27 => Err(ParamsError::UnsupportedValue("floating point")),
                    28..=30 => Err(ParamsError::NonCanonical("reserved simple value")),
                    31 => Err(ParamsError::NonCanonical("indefinite length")),
                    _ => Err(ParamsError::UnsupportedValue("simple value")),
                }
            }
            _ => Err(ParamsError::NonCanonical("unexpected major type")),
        }
    }
}

fn parse_params(raw: &[u8]) -> Result<ParsedParams, ParamsError> {
    if raw.len() > MAX_PARAMS_BYTES {
        return Err(ParamsError::TooLarge {
            size: raw.len(),
            max: MAX_PARAMS_BYTES,
        });
    }
    let mut decoder = ParamsDecoder::new(raw);
    if decoder.peek_major()? != 5 {
        return Err(ParamsError::NotAMap);
    }
    let entries = decoder.read_map(1)?;
    if decoder.pos != raw.len() {
        return Err(ParamsError::TrailingBytes);
    }
    Ok(ParsedParams::Map(entries))
}

/// Validates that `raw` is a canonical CBOR parameter map within the frozen
/// depth and size limits.
pub fn validate_params(raw: &[u8]) -> Result<(), ParamsError> {
    parse_params(raw).map(|_| ())
}

/// Validates `raw` and returns SHA-256 of the exact raw map bytes.
pub fn compute_params_hash(
    crypto: &impl IdentityCrypto,
    raw: &[u8],
) -> Result<[u8; 32], ParamsError> {
    validate_params(raw)?;
    Ok(crypto.sha256(raw))
}

/// Validates `raw` and compares SHA-256 of the bytes with `expected`.
pub fn validate_params_hash(
    crypto: &impl IdentityCrypto,
    raw: &[u8],
    expected: &[u8; 32],
) -> Result<(), ParamsError> {
    let computed = compute_params_hash(crypto, raw)?;
    if computed != *expected {
        return Err(ParamsError::HashMismatch);
    }
    Ok(())
}

/// Returns whether `extension_id` is the frozen `terminal` module ID.
pub(crate) fn is_terminal_extension_id(extension_id: u16) -> bool {
    airhand_module::manifest::catalog::extension_id("terminal") == Some(extension_id)
}

/// Applies the terminal parameter schema when the module name or extension ID
/// identifies the `terminal` module; other modules keep the generic map check.
pub(crate) fn validate_terminal_schema_if_needed(
    module: &str,
    extension_id: u16,
    raw: &[u8],
) -> Result<(), ParamsError> {
    if module == "terminal" || is_terminal_extension_id(extension_id) {
        validate_terminal_params(raw)?;
    }
    Ok(())
}

/// Validates the frozen terminal parameter map:
/// `{"terminal_id": u32, "cols": u16, "rows": u16}` with
/// `terminal_id >= 1`, `cols` in `1..=1000` and `rows` in `1..=500`.
///
/// Missing keys, extra keys, wrong types and out-of-range values are rejected.
pub fn validate_terminal_params(raw: &[u8]) -> Result<(), ParamsError> {
    let value = parse_params(raw)?;
    let ParsedParams::Map(entries) = value else {
        return Err(ParamsError::NotAMap);
    };
    if entries.len() != 3 {
        return Err(ParamsError::Terminal("expected exactly three keys"));
    }
    let mut terminal_id = None;
    let mut cols = None;
    let mut rows = None;
    for (key, value) in entries {
        let ParsedParams::UInt(number) = value else {
            return Err(ParamsError::Terminal("values must be unsigned integers"));
        };
        match key.as_str() {
            "terminal_id" => {
                if number == 0 || number > u64::from(u32::MAX) {
                    return Err(ParamsError::Terminal("terminal_id out of range"));
                }
                terminal_id = Some(number);
            }
            "cols" => {
                if !(1..=1000).contains(&number) || number > u64::from(u16::MAX) {
                    return Err(ParamsError::Terminal("cols out of range"));
                }
                cols = Some(number);
            }
            "rows" => {
                if !(1..=500).contains(&number) || number > u64::from(u16::MAX) {
                    return Err(ParamsError::Terminal("rows out of range"));
                }
                rows = Some(number);
            }
            _ => return Err(ParamsError::Terminal("unexpected key")),
        }
    }
    if terminal_id.is_none() {
        return Err(ParamsError::Terminal("missing terminal_id"));
    }
    if cols.is_none() {
        return Err(ParamsError::Terminal("missing cols"));
    }
    if rows.is_none() {
        return Err(ParamsError::Terminal("missing rows"));
    }
    Ok(())
}
