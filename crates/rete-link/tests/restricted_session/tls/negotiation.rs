use std::io::{self, Read, Write};

use super::admission::{self, SIZE};

pub(super) fn offer(stream: &mut impl Write, generation: u8, role: u8) -> io::Result<()> {
    stream.write_all(&admission::offer(generation, role)?)?;
    stream.flush()
}

pub(super) fn admit(
    host: &mut (impl Read + Write),
    controller: &mut (impl Read + Write),
    generation: u8,
) -> io::Result<()> {
    let mut host_offer = [0; SIZE];
    let mut controller_offer = [0; SIZE];
    host.read_exact(&mut host_offer)?;
    controller.read_exact(&mut controller_offer)?;
    let [host_ack, controller_ack] = admission::accept_pair(generation, host_offer, controller_offer)?;

    host.write_all(&host_ack)?;
    host.flush()?;
    controller.write_all(&controller_ack)?;
    controller.flush()
}

pub(super) fn confirm(stream: &mut impl Read, generation: u8, role: u8) -> io::Result<()> {
    let mut ack = [0; SIZE];
    stream.read_exact(&mut ack)?;
    admission::validate_ack(generation, role, ack)
}
