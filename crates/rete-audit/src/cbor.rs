//! Minimal canonical CBOR codec for the frozen audit and corpus formats.
//!
//! Canonical form follows PRD-2 appendix G and PRD-3 E-06:
//!
//! * definite-length arrays, maps, byte strings and text strings only;
//! * shortest integer encoding;
//! * map keys ordered by encoded byte length and then bytewise lexicographic
//!   order, with duplicate keys rejected;
//! * no trailing bytes.
//!
//! Only the major types used by the frozen audit record, corpus input map and
//! grant ledger are represented: unsigned integers, byte strings, UTF-8 text
//! strings, arrays, maps and the simple values `false`, `true` and `null`.

use crate::error::CborError;

/// Maximum nested container depth accepted by the decoder.
pub const MAX_DEPTH: usize = 64;

/// Decoded CBOR value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Value {
    /// Major type 0: unsigned integer.
    Unsigned(u64),
    /// Major type 2: byte string.
    Bytes(Vec<u8>),
    /// Major type 3: UTF-8 text string.
    Text(String),
    /// Major type 4: definite-length array.
    Array(Vec<Value>),
    /// Major type 5: definite-length map in canonical key order.
    Map(Vec<(Value, Value)>),
    /// Major type 7 simple value `false` or `true`.
    Bool(bool),
    /// Major type 7 simple value `null`.
    Null,
}

impl Value {
    /// Returns the unsigned integer value.
    pub fn as_u64(&self) -> Option<u64> {
        match self {
            Value::Unsigned(value) => Some(*value),
            _ => None,
        }
    }

    /// Returns the byte string payload.
    pub fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            Value::Bytes(bytes) => Some(bytes),
            _ => None,
        }
    }

    /// Returns the text string payload.
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Value::Text(text) => Some(text),
            _ => None,
        }
    }

    /// Returns the array elements.
    pub fn as_array(&self) -> Option<&[Value]> {
        match self {
            Value::Array(items) => Some(items),
            _ => None,
        }
    }

    /// Returns the map entries.
    pub fn as_map(&self) -> Option<&[(Value, Value)]> {
        match self {
            Value::Map(entries) => Some(entries),
            _ => None,
        }
    }

    /// Returns the boolean value.
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(value) => Some(*value),
            _ => None,
        }
    }
}

/// Canonical CBOR encoder.
#[derive(Default)]
pub struct Encoder {
    buf: Vec<u8>,
}

impl Encoder {
    /// Creates an empty encoder.
    pub fn new() -> Self {
        Self::default()
    }

    /// Appends a definite-length array header.
    pub fn array(&mut self, len: usize) {
        self.head(4, len as u64);
    }

    /// Appends a definite-length map header.
    pub fn map(&mut self, len: usize) {
        self.head(5, len as u64);
    }

    /// Appends an unsigned integer.
    pub fn uint(&mut self, value: u64) {
        self.head(0, value);
    }

    /// Appends a byte string.
    pub fn bytes(&mut self, bytes: &[u8]) {
        self.head(2, bytes.len() as u64);
        self.buf.extend_from_slice(bytes);
    }

    /// Appends a UTF-8 text string.
    pub fn text(&mut self, text: &str) {
        self.head(3, text.len() as u64);
        self.buf.extend_from_slice(text.as_bytes());
    }

    /// Appends the simple boolean value.
    pub fn bool(&mut self, value: bool) {
        self.buf.push(if value { 0xf5 } else { 0xf4 });
    }

    /// Appends `null`.
    pub fn null(&mut self) {
        self.buf.push(0xf6);
    }

    /// Appends raw already-encoded CBOR bytes.
    pub fn raw(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// Appends an already-encoded canonical item.
    pub fn value(&mut self, value: &Value) -> Result<(), CborError> {
        self.buf.extend_from_slice(&encode_canonical(value)?);
        Ok(())
    }

    /// Consumes the encoder and returns the encoded bytes.
    pub fn into_bytes(self) -> Vec<u8> {
        self.buf
    }

    fn head(&mut self, major: u8, value: u64) {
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
}

impl From<Encoder> for Vec<u8> {
    fn from(encoder: Encoder) -> Self {
        encoder.into_bytes()
    }
}

/// Encodes a [`Value`] in canonical CBOR form.
pub fn encode_canonical(value: &Value) -> Result<Vec<u8>, CborError> {
    let mut encoder = Encoder::new();
    encode_value(&mut encoder, value)?;
    Ok(encoder.into_bytes())
}

fn encode_value(encoder: &mut Encoder, value: &Value) -> Result<(), CborError> {
    match value {
        Value::Unsigned(number) => encoder.uint(*number),
        Value::Bytes(bytes) => encoder.bytes(bytes),
        Value::Text(text) => encoder.text(text),
        Value::Bool(flag) => encoder.bool(*flag),
        Value::Null => encoder.null(),
        Value::Array(items) => {
            encoder.array(items.len());
            for item in items {
                encode_value(encoder, item)?;
            }
        }
        Value::Map(entries) => {
            let mut encoded_keys: Vec<(Vec<u8>, &Value)> = Vec::with_capacity(entries.len());
            for (key, value) in entries {
                let key_bytes = encode_canonical(key)?;
                if encoded_keys
                    .iter()
                    .any(|(existing, _)| *existing == key_bytes)
                {
                    return Err(CborError::DuplicateMapKey);
                }
                encoded_keys.push((key_bytes, value));
            }
            encoded_keys.sort_by(|(left, _), (right, _)| {
                left.len().cmp(&right.len()).then_with(|| left.cmp(right))
            });
            encoder.map(encoded_keys.len());
            for (key_bytes, value) in encoded_keys {
                encoder.raw(&key_bytes);
                encode_value(encoder, value)?;
            }
        }
    }
    Ok(())
}

/// Strict canonical CBOR decoder.
pub struct Decoder<'a> {
    input: &'a [u8],
    pos: usize,
    depth: usize,
}

impl<'a> Decoder<'a> {
    /// Creates a decoder positioned at the start of `input`.
    pub fn new(input: &'a [u8]) -> Self {
        Self {
            input,
            pos: 0,
            depth: 0,
        }
    }

    /// Decodes one complete top-level item and rejects trailing bytes.
    pub fn decode_all(mut self) -> Result<Value, CborError> {
        let value = self.decode_value()?;
        if self.pos != self.input.len() {
            return Err(CborError::TrailingBytes);
        }
        Ok(value)
    }

    /// Decodes one item, allowing trailing bytes for the caller to inspect.
    pub fn decode_value(&mut self) -> Result<Value, CborError> {
        if self.depth >= MAX_DEPTH {
            return Err(CborError::DepthLimit);
        }
        self.depth += 1;
        let result = self.decode_item();
        self.depth -= 1;
        result
    }

    /// Returns the current byte position.
    pub fn position(&self) -> usize {
        self.pos
    }

    fn remaining(&self) -> usize {
        self.input.len() - self.pos
    }

    fn decode_item(&mut self) -> Result<Value, CborError> {
        let initial = *self.input.get(self.pos).ok_or(CborError::UnexpectedEnd)?;
        let major = initial >> 5;
        let additional = initial & 0x1f;
        match major {
            0 => {
                self.pos += 1;
                let value = self.read_argument(additional)?;
                Ok(Value::Unsigned(value))
            }
            2 => {
                self.pos += 1;
                let len = self.read_length_argument(additional)?;
                let end = self.pos.checked_add(len).ok_or(CborError::LengthOverflow)?;
                let slice = self
                    .input
                    .get(self.pos..end)
                    .ok_or(CborError::UnexpectedEnd)?;
                self.pos = end;
                Ok(Value::Bytes(slice.to_vec()))
            }
            3 => {
                self.pos += 1;
                let len = self.read_length_argument(additional)?;
                let end = self.pos.checked_add(len).ok_or(CborError::LengthOverflow)?;
                let slice = self
                    .input
                    .get(self.pos..end)
                    .ok_or(CborError::UnexpectedEnd)?;
                self.pos = end;
                let text = std::str::from_utf8(slice)
                    .map_err(|_| CborError::InvalidUtf8)?
                    .to_owned();
                Ok(Value::Text(text))
            }
            4 => {
                self.pos += 1;
                let len = self.read_length_argument(additional)?;
                if len > self.remaining() {
                    return Err(CborError::LengthOverflow);
                }
                let mut items = Vec::with_capacity(len);
                for _ in 0..len {
                    items.push(self.decode_value()?);
                }
                Ok(Value::Array(items))
            }
            5 => {
                self.pos += 1;
                let len = self.read_length_argument(additional)?;
                if len > self.remaining() / 2 {
                    return Err(CborError::LengthOverflow);
                }
                let mut entries: Vec<(Value, Value)> = Vec::with_capacity(len);
                let mut previous_key: Option<&'a [u8]> = None;
                for _ in 0..len {
                    let key_start = self.pos;
                    let key = self.decode_value()?;
                    let key_end = self.pos;
                    let key_bytes = &self.input[key_start..key_end];
                    if let Some(previous) = previous_key {
                        let order = previous
                            .len()
                            .cmp(&key_bytes.len())
                            .then_with(|| previous.cmp(key_bytes));
                        if order == std::cmp::Ordering::Equal {
                            return Err(CborError::DuplicateMapKey);
                        }
                        if order == std::cmp::Ordering::Greater {
                            return Err(CborError::MapKeyOrder);
                        }
                    }
                    previous_key = Some(key_bytes);
                    let value = self.decode_value()?;
                    entries.push((key, value));
                }
                Ok(Value::Map(entries))
            }
            7 => {
                self.pos += 1;
                match additional {
                    20 => Ok(Value::Bool(false)),
                    21 => Ok(Value::Bool(true)),
                    22 => Ok(Value::Null),
                    23 => Err(CborError::Unsupported("undefined".to_owned())),
                    24..=27 => Err(CborError::Unsupported("floating point".to_owned())),
                    31 => Err(CborError::IndefiniteLength),
                    _ => Err(CborError::Unsupported(format!("simple value {additional}"))),
                }
            }
            1 => Err(CborError::Unsupported("negative integer".to_owned())),
            6 => Err(CborError::Unsupported("tag".to_owned())),
            _ => Err(CborError::Unsupported(format!("major type {major}"))),
        }
    }

    fn read_argument(&mut self, additional: u8) -> Result<u64, CborError> {
        match additional {
            0..=23 => Ok(u64::from(additional)),
            24 => {
                let value = self.read_uint(1)?;
                if value < 24 {
                    return Err(CborError::NonCanonical(
                        "integer below 24 encoded with 1 byte".to_owned(),
                    ));
                }
                Ok(value)
            }
            25 => {
                let value = self.read_uint(2)?;
                if value < 0x100 {
                    return Err(CborError::NonCanonical(
                        "integer below 256 encoded with 2 bytes".to_owned(),
                    ));
                }
                Ok(value)
            }
            26 => {
                let value = self.read_uint(4)?;
                if value < 0x1_0000 {
                    return Err(CborError::NonCanonical(
                        "integer below 65536 encoded with 4 bytes".to_owned(),
                    ));
                }
                Ok(value)
            }
            27 => {
                let value = self.read_uint(8)?;
                if value < 0x1_0000_0000 {
                    return Err(CborError::NonCanonical(
                        "integer below 2^32 encoded with 8 bytes".to_owned(),
                    ));
                }
                Ok(value)
            }
            28..=30 => Err(CborError::Unsupported(format!(
                "reserved additional value {additional}"
            ))),
            31 => Err(CborError::IndefiniteLength),
            _ => unreachable!(),
        }
    }

    fn read_length_argument(&mut self, additional: u8) -> Result<usize, CborError> {
        let value = self.read_argument(additional)?;
        usize::try_from(value).map_err(|_| CborError::LengthOverflow)
    }

    fn read_uint(&mut self, len: usize) -> Result<u64, CborError> {
        let end = self.pos.checked_add(len).ok_or(CborError::LengthOverflow)?;
        let slice = self
            .input
            .get(self.pos..end)
            .ok_or(CborError::UnexpectedEnd)?;
        self.pos = end;
        let mut value = 0u64;
        for byte in slice {
            value = (value << 8) | u64::from(*byte);
        }
        Ok(value)
    }
}

/// Decodes one top-level canonical CBOR item, rejecting trailing bytes.
pub fn decode_canonical(input: &[u8]) -> Result<Value, CborError> {
    Decoder::new(input).decode_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortest_integer_and_definite_lengths() {
        assert_eq!(encode_canonical(&Value::Unsigned(23)).unwrap(), [0x17]);
        assert_eq!(
            encode_canonical(&Value::Unsigned(24)).unwrap(),
            [0x18, 0x18]
        );
        assert_eq!(
            encode_canonical(&Value::Unsigned(256)).unwrap(),
            [0x19, 0x01, 0x00]
        );
        assert_eq!(
            decode_canonical(&[0x18, 0x05]),
            Err(CborError::NonCanonical(
                "integer below 24 encoded with 1 byte".to_owned()
            ))
        );
        assert_eq!(
            decode_canonical(&[0x9f, 0xff]),
            Err(CborError::IndefiniteLength)
        );
        assert_eq!(
            decode_canonical(&[0x01, 0x02]),
            Err(CborError::TrailingBytes)
        );
    }

    #[test]
    fn map_keys_are_sorted_by_encoded_length_then_bytes() {
        let map = Value::Map(vec![
            (Value::Text("bb".to_owned()), Value::Unsigned(1)),
            (Value::Text("a".to_owned()), Value::Unsigned(2)),
            (Value::Text("aa".to_owned()), Value::Unsigned(3)),
        ]);
        let encoded = encode_canonical(&map).unwrap();
        // header a3, key "a" (2 bytes), "bb"/"aa" (3 bytes each), "aa" < "bb".
        assert_eq!(
            encoded,
            [
                0xa3, 0x61, b'a', 0x02, 0x62, b'a', b'a', 0x03, 0x62, b'b', b'b', 0x01
            ]
        );
        let expected_order = Value::Map(vec![
            (Value::Text("a".to_owned()), Value::Unsigned(2)),
            (Value::Text("aa".to_owned()), Value::Unsigned(3)),
            (Value::Text("bb".to_owned()), Value::Unsigned(1)),
        ]);
        assert_eq!(decode_canonical(&encoded).unwrap(), expected_order);
        let duplicate = Value::Map(vec![
            (Value::Text("a".to_owned()), Value::Unsigned(1)),
            (Value::Text("a".to_owned()), Value::Unsigned(2)),
        ]);
        assert_eq!(
            encode_canonical(&duplicate),
            Err(CborError::DuplicateMapKey)
        );
        // Out-of-order keys are rejected on decode.
        let unordered = [0xa2, 0x62, b'b', b'b', 0x01, 0x61, b'a', 0x02];
        assert_eq!(decode_canonical(&unordered), Err(CborError::MapKeyOrder));
        let repeated = [0xa2, 0x61, b'a', 0x01, 0x61, b'a', 0x02];
        assert_eq!(decode_canonical(&repeated), Err(CborError::DuplicateMapKey));
    }

    #[test]
    fn byte_and_text_strings_round_trip() {
        let value = Value::Array(vec![
            Value::Bytes(vec![0, 1, 255]),
            Value::Text("terminal".to_owned()),
            Value::Bool(true),
            Value::Null,
        ]);
        let encoded = encode_canonical(&value).unwrap();
        assert_eq!(decode_canonical(&encoded).unwrap(), value);
    }
}
