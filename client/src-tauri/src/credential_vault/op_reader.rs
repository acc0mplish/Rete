use std::io::Read;

use zeroize::Zeroizing;

use super::ProviderFailure;

/// Largest accepted field, in bytes. The buffer holds one extra byte so an
/// oversized field is detected without growing (and therefore reallocating)
/// plaintext storage.
const MAX_FIELD_BYTES: usize = 4096;

/// Reads one bounded field directly into zeroizing storage.
///
/// Accepts between 1 and 4096 bytes, rejects empty input, NUL bytes, oversized
/// input and reader errors. Bytes are preserved exactly: no trimming, no
/// decoding and no temporary plaintext buffer or reallocation.
pub(super) fn read_field(reader: &mut impl Read) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
    let mut buf = Zeroizing::new(vec![0u8; MAX_FIELD_BYTES + 1]);
    let mut filled = 0usize;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => {
                if buf[filled..filled + n].contains(&0) {
                    return Err(ProviderFailure::EmptyCredential);
                }
                filled += n;
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(ProviderFailure::Unavailable),
        }
    }
    if filled == 0 || filled > MAX_FIELD_BYTES {
        return Err(ProviderFailure::EmptyCredential);
    }
    buf.truncate(filled);
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use std::io::{self, Cursor, Read};

    use super::*;

    struct Trickle<'a> {
        data: &'a [u8],
        pos: usize,
        step: usize,
    }

    impl Read for Trickle<'_> {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let n = self.step.min(out.len()).min(self.data.len() - self.pos);
            out[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    struct Failing {
        prefix: &'static [u8],
        done: bool,
    }

    impl Read for Failing {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            if !self.done && !self.prefix.is_empty() {
                self.done = true;
                out[..self.prefix.len()].copy_from_slice(self.prefix);
                return Ok(self.prefix.len());
            }
            Err(io::Error::other("synthetic failure"))
        }
    }

    struct Interrupting {
        step: u8,
    }

    impl Read for Interrupting {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            match self.step {
                0 => {
                    self.step = 1;
                    Err(io::Error::new(io::ErrorKind::Interrupted, "interrupted"))
                }
                1 => {
                    self.step = 2;
                    out[0] = b'x';
                    Ok(1)
                }
                _ => Ok(0),
            }
        }
    }

    fn read_all(data: &[u8]) -> Result<Vec<u8>, ProviderFailure> {
        read_field(&mut Cursor::new(data)).map(|v| v.to_vec())
    }

    #[test]
    fn accepts_single_byte_and_preserves_exact_bytes() {
        assert_eq!(read_all(b"a"), Ok(b"a".to_vec()));
        let raw = b"  line\t\n\xff\xfe  ";
        assert_eq!(read_all(raw), Ok(raw.to_vec()));
    }

    #[test]
    fn accepts_exactly_max_bytes() {
        let data = vec![b'z'; MAX_FIELD_BYTES];
        assert_eq!(read_all(&data), Ok(data));
    }

    #[test]
    fn rejects_empty_input() {
        assert_eq!(read_all(b""), Err(ProviderFailure::EmptyCredential));
    }

    #[test]
    fn rejects_nul_anywhere() {
        assert_eq!(read_all(b"\0"), Err(ProviderFailure::EmptyCredential));
        assert_eq!(read_all(b"ab\0cd"), Err(ProviderFailure::EmptyCredential));
        let mut data = vec![b'q'; MAX_FIELD_BYTES];
        data[MAX_FIELD_BYTES - 1] = 0;
        assert_eq!(read_all(&data), Err(ProviderFailure::EmptyCredential));
    }

    #[test]
    fn rejects_overflow() {
        let data = vec![b'z'; MAX_FIELD_BYTES + 1];
        assert_eq!(read_all(&data), Err(ProviderFailure::EmptyCredential));
        let data = vec![b'z'; MAX_FIELD_BYTES * 2];
        assert_eq!(read_all(&data), Err(ProviderFailure::EmptyCredential));
    }

    #[test]
    fn handles_trickled_reads_and_detects_nul_across_chunks() {
        let data = vec![b'z'; MAX_FIELD_BYTES];
        let mut reader = Trickle {
            data: &data,
            pos: 0,
            step: 7,
        };
        assert_eq!(read_field(&mut reader).map(|v| v.to_vec()), Ok(data));

        let data = b"abc\0def";
        let mut reader = Trickle {
            data,
            pos: 0,
            step: 2,
        };
        assert_eq!(
            read_field(&mut reader),
            Err(ProviderFailure::EmptyCredential)
        );
    }

    #[test]
    fn maps_reader_errors_and_retries_interruption() {
        assert_eq!(
            read_field(&mut Failing {
                prefix: b"",
                done: false,
            }),
            Err(ProviderFailure::Unavailable)
        );
        assert_eq!(
            read_field(&mut Failing {
                prefix: b"partial",
                done: false,
            }),
            Err(ProviderFailure::Unavailable)
        );
        let mut reader = Interrupting { step: 0 };
        assert_eq!(
            read_field(&mut reader).map(|v| v.to_vec()),
            Ok(b"x".to_vec())
        );
    }
}
