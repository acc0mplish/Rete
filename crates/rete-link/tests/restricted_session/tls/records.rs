use std::io::{self, Read, Write};

use super::{CONTROLLER, HOST, MAX_PACKET};

const VERSION: u8 = 2;
const HEADER_SIZE: usize = 8;

pub(super) fn write_packet(
    stream: &mut impl Write,
    generation: u8,
    step: u8,
    packet: &[u8],
) -> io::Result<()> {
    let prefix = expected_prefix(generation, step)?;
    if !(1..=MAX_PACKET).contains(&packet.len()) {
        return Err(invalid_record());
    }

    let mut header = [0; HEADER_SIZE];
    header[..6].copy_from_slice(&prefix);
    header[6..].copy_from_slice(&(packet.len() as u16).to_be_bytes());
    stream.write_all(&header).map_err(generic_io_error)?;
    stream.write_all(packet).map_err(generic_io_error)?;
    stream.flush().map_err(generic_io_error)
}

pub(super) fn read_packet(
    stream: &mut impl Read,
    generation: u8,
    step: u8,
) -> io::Result<Vec<u8>> {
    let prefix = expected_prefix(generation, step)?;
    let mut header = [0; HEADER_SIZE];
    stream.read_exact(&mut header).map_err(generic_io_error)?;
    let size = usize::from(u16::from_be_bytes([header[6], header[7]]));
    if header[..6] != prefix || !(1..=MAX_PACKET).contains(&size) {
        return Err(invalid_record());
    }

    let mut packet = vec![0; size];
    stream.read_exact(&mut packet).map_err(generic_io_error)?;
    Ok(packet)
}

pub(super) struct PartialRecord {
    pub(super) declared: usize,
    pub(super) bytes: Vec<u8>,
}

pub(super) fn write_partial(
    stream: &mut impl Write,
    generation: u8,
    step: u8,
    packet: &[u8],
    keep: usize,
) -> io::Result<()> {
    if !(1..=MAX_PACKET).contains(&packet.len())
        || packet.len() < 2
        || keep != crate::partial_prefix(packet.len())
    {
        return Err(invalid_record());
    }
    write_partial_raw(stream, generation, step, packet.len(), &packet[..keep])
}

pub(super) fn write_partial_raw(
    stream: &mut impl Write,
    generation: u8,
    step: u8,
    declared: usize,
    prefix_bytes: &[u8],
) -> io::Result<()> {
    if !(1..=MAX_PACKET).contains(&declared)
        || declared < 2
        || prefix_bytes.len() != crate::partial_prefix(declared)
    {
        return Err(invalid_record());
    }
    let prefix = expected_prefix(generation, step)?;
    let mut header = [0; HEADER_SIZE];
    header[..6].copy_from_slice(&prefix);
    header[6..].copy_from_slice(&(declared as u16).to_be_bytes());
    stream.write_all(&header).map_err(generic_io_error)?;
    stream.write_all(prefix_bytes).map_err(generic_io_error)?;
    stream.flush().map_err(generic_io_error)
}

pub(super) fn read_partial(
    stream: &mut impl Read,
    generation: u8,
    step: u8,
) -> io::Result<PartialRecord> {
    let prefix = expected_prefix(generation, step)?;
    let mut header = [0; HEADER_SIZE];
    stream.read_exact(&mut header).map_err(generic_io_error)?;
    let size = usize::from(u16::from_be_bytes([header[6], header[7]]));
    if header[..6] != prefix || !(1..=MAX_PACKET).contains(&size) || size < 2 {
        return Err(invalid_record());
    }
    let mut bytes = vec![0; crate::partial_prefix(size)];
    stream.read_exact(&mut bytes).map_err(generic_io_error)?;
    Ok(PartialRecord { declared: size, bytes })
}

fn expected_prefix(generation: u8, step: u8) -> io::Result<[u8; 6]> {
    if !(1..=4).contains(&generation) {
        return Err(invalid_record());
    }

    let (role, kind) = match step {
        0 | 2 => (CONTROLLER, 1),
        1 => (HOST, 1),
        3 | 5 => (HOST, 2),
        4 | 6 => (CONTROLLER, 3),
        _ => return Err(invalid_record()),
    };
    Ok([VERSION, generation, role, kind, step, 0])
}

fn invalid_record() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

fn generic_io_error(error: io::Error) -> io::Error {
    error.kind().into()
}
