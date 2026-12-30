use std::io::{Error, ErrorKind, Result};

use super::{CONTROLLER, HOST, MAX_PACKET};

pub(super) const SIZE: usize = 12;

const MAGIC: [u8; 2] = *b"RT";
const VERSION: u8 = 2;
const OFFER: u8 = 1;
const ACK: u8 = 2;
const RESERVED: u8 = 0;
const CAPABILITIES: u8 = 7;

fn invalid() -> Error {
    Error::new(ErrorKind::InvalidData, "invalid restricted session admission")
}

fn validate_generation(generation: u8) -> Result<()> {
    if (1..=4).contains(&generation) {
        Ok(())
    } else {
        Err(invalid())
    }
}

fn validate_role(role: u8) -> Result<()> {
    if matches!(role, HOST | CONTROLLER) {
        Ok(())
    } else {
        Err(invalid())
    }
}

fn frame(generation: u8, role: u8, kind: u8) -> Result<[u8; SIZE]> {
    validate_generation(generation)?;
    validate_role(role)?;
    let limit = u32::try_from(MAX_PACKET).map_err(|_| invalid())?;
    if limit == 0 {
        return Err(invalid());
    }
    let [l0, l1, l2, l3] = limit.to_be_bytes();
    Ok([
        MAGIC[0],
        MAGIC[1],
        VERSION,
        kind,
        generation,
        role,
        RESERVED,
        CAPABILITIES,
        l0,
        l1,
        l2,
        l3,
    ])
}

pub(super) fn offer(generation: u8, role: u8) -> Result<[u8; SIZE]> {
    frame(generation, role, OFFER)
}

pub(super) fn accept_pair(
    generation: u8,
    host: [u8; SIZE],
    controller: [u8; SIZE],
) -> Result<[[u8; SIZE]; 2]> {
    // Both offers must be valid before any pair acknowledgement can be produced.
    if host != frame(generation, HOST, OFFER)? {
        return Err(invalid());
    }
    if controller != frame(generation, CONTROLLER, OFFER)? {
        return Err(invalid());
    }
    Ok([
        frame(generation, HOST, ACK)?,
        frame(generation, CONTROLLER, ACK)?,
    ])
}

pub(super) fn validate_ack(generation: u8, role: u8, ack: [u8; SIZE]) -> Result<()> {
    if ack == frame(generation, role, ACK)? {
        Ok(())
    } else {
        Err(invalid())
    }
}
