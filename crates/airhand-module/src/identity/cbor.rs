//! Minimal canonical CBOR encoder/decoder for the identity wire types.
//!
//! Only what the registration proof and revocation list need: definite-length
//! arrays, byte strings and unsigned integers. Canonical form means shortest
//! length encoding, no indefinite lengths, and no trailing bytes.

use super::IdentityError;

pub(crate) struct Encoder {
    buf: Vec<u8>,
}

impl Encoder {
    pub(crate) fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub(crate) fn array(&mut self, len: usize) {
        self.header(4, len as u64);
    }

    pub(crate) fn bytes(&mut self, bytes: &[u8]) {
        self.header(2, bytes.len() as u64);
        self.buf.extend_from_slice(bytes);
    }

    pub(crate) fn uint(&mut self, value: u64) {
        self.header(0, value);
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

    pub(crate) fn into_bytes(self) -> Vec<u8> {
        self.buf
    }
}

pub(crate) struct Decoder<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Decoder<'a> {
    pub(crate) fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn read_uint(&mut self, len: usize) -> Result<u64, IdentityError> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or(IdentityError::InvalidEncoding)?;
        let slice = self
            .bytes
            .get(self.pos..end)
            .ok_or(IdentityError::InvalidEncoding)?;
        self.pos = end;
        let mut value = 0u64;
        for byte in slice {
            value = (value << 8) | u64::from(*byte);
        }
        Ok(value)
    }

    fn read_header(&mut self, expected_major: u8) -> Result<u64, IdentityError> {
        let initial = *self
            .bytes
            .get(self.pos)
            .ok_or(IdentityError::InvalidEncoding)?;
        self.pos += 1;
        if initial >> 5 != expected_major {
            return Err(IdentityError::InvalidEncoding);
        }
        let additional = initial & 0x1f;
        let value = match additional {
            0..=23 => u64::from(additional),
            24 => {
                let value = self.read_uint(1)?;
                if value < 24 {
                    return Err(IdentityError::InvalidEncoding);
                }
                value
            }
            25 => {
                let value = self.read_uint(2)?;
                if value < 0x100 {
                    return Err(IdentityError::InvalidEncoding);
                }
                value
            }
            26 => {
                let value = self.read_uint(4)?;
                if value < 0x1_0000 {
                    return Err(IdentityError::InvalidEncoding);
                }
                value
            }
            27 => {
                let value = self.read_uint(8)?;
                if value < 0x1_0000_0000 {
                    return Err(IdentityError::InvalidEncoding);
                }
                value
            }
            // Indefinite lengths (31) and reserved additional values (28..=30).
            _ => return Err(IdentityError::InvalidEncoding),
        };
        Ok(value)
    }

    pub(crate) fn array(&mut self, expected_len: usize) -> Result<(), IdentityError> {
        let len = self.read_header(4)?;
        if len != expected_len as u64 {
            return Err(IdentityError::InvalidEncoding);
        }
        Ok(())
    }

    pub(crate) fn array_len(&mut self) -> Result<usize, IdentityError> {
        let len = self.read_header(4)?;
        let len = usize::try_from(len).map_err(|_| IdentityError::InvalidEncoding)?;
        // Every item takes at least one byte; reject impossible lengths before
        // looping on untrusted input.
        if len > self.bytes.len() - self.pos {
            return Err(IdentityError::InvalidEncoding);
        }
        Ok(len)
    }

    pub(crate) fn bytes_exact<const N: usize>(&mut self) -> Result<[u8; N], IdentityError> {
        let len = self.read_header(2)?;
        if len != N as u64 {
            return Err(IdentityError::InvalidEncoding);
        }
        let end = self
            .pos
            .checked_add(N)
            .ok_or(IdentityError::InvalidEncoding)?;
        let slice = self
            .bytes
            .get(self.pos..end)
            .ok_or(IdentityError::InvalidEncoding)?;
        let mut out = [0u8; N];
        out.copy_from_slice(slice);
        self.pos = end;
        Ok(out)
    }

    pub(crate) fn uint(&mut self) -> Result<u64, IdentityError> {
        self.read_header(0)
    }

    pub(crate) fn u8(&mut self) -> Result<u8, IdentityError> {
        let value = self.uint()?;
        u8::try_from(value).map_err(|_| IdentityError::InvalidEncoding)
    }

    pub(crate) fn finish(self) -> Result<(), IdentityError> {
        if self.pos == self.bytes.len() {
            Ok(())
        } else {
            Err(IdentityError::InvalidEncoding)
        }
    }
}
