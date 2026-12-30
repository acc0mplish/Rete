use std::io::{self, Read, Write};

use super::admission::{self, SIZE};
use super::negotiation;
use super::{CONTROLLER, HOST};

#[derive(Default)]
struct Wire {
    input: Vec<u8>,
    offset: usize,
    output: Vec<u8>,
    chunk: usize,
    read_error: Option<io::ErrorKind>,
    write_error: Option<io::ErrorKind>,
    flush_error: Option<io::ErrorKind>,
    flushes: usize,
}

impl Wire {
    fn input(input: &[u8]) -> Self {
        Self { input: input.to_vec(), ..Self::default() }
    }
}

impl Read for Wire {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(kind) = self.read_error {
            return Err(kind.into());
        }
        let limit = if self.chunk == 0 { buf.len() } else { self.chunk };
        let n = (self.input.len() - self.offset).min(buf.len()).min(limit);
        buf[..n].copy_from_slice(&self.input[self.offset..self.offset + n]);
        self.offset += n;
        Ok(n)
    }
}

impl Write for Wire {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if let Some(kind) = self.write_error {
            return Err(kind.into());
        }
        let n = if self.chunk == 0 { buf.len() } else { buf.len().min(self.chunk) };
        self.output.extend_from_slice(&buf[..n]);
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.flushes += 1;
        if let Some(kind) = self.flush_error {
            return Err(kind.into());
        }
        Ok(())
    }
}

fn kind<T: std::fmt::Debug>(result: io::Result<T>) -> io::ErrorKind {
    result.unwrap_err().kind()
}

fn offers(generation: u8) -> [Vec<u8>; 2] {
    let mut host = Wire::default();
    let mut controller = Wire::default();
    negotiation::offer(&mut host, generation, HOST).unwrap();
    negotiation::offer(&mut controller, generation, CONTROLLER).unwrap();
    assert_eq!(host.output, admission::offer(generation, HOST).unwrap());
    assert_eq!(controller.output, admission::offer(generation, CONTROLLER).unwrap());
    assert_eq!((host.flushes, controller.flushes), (1, 1));
    [host.output, controller.output]
}

fn pair(generation: u8) -> [Vec<u8>; 2] {
    let [host_offer, controller_offer] = offers(generation);
    let mut host = Wire::input(&host_offer);
    let mut controller = Wire::input(&controller_offer);
    negotiation::admit(&mut host, &mut controller, generation).unwrap();
    assert_eq!((host.output.len(), controller.output.len()), (SIZE, SIZE));
    assert_eq!((host.flushes, controller.flushes), (1, 1));
    [host.output, controller.output]
}

#[test]
fn two_party_acceptance_confirms_both_roles() {
    for generation in 1..=4 {
        let [host_ack, controller_ack] = pair(generation);
        let mut host = Wire::input(&host_ack);
        let mut controller = Wire::input(&controller_ack);
        negotiation::confirm(&mut host, generation, HOST).unwrap();
        negotiation::confirm(&mut controller, generation, CONTROLLER).unwrap();
        assert_eq!((host.offset, controller.offset), (SIZE, SIZE));
    }
}

#[test]
fn partial_writes_and_short_reads_complete_negotiation() {
    let generation = 2;
    let mut host_offer = Wire { chunk: 1, ..Wire::default() };
    let mut controller_offer = Wire { chunk: 3, ..Wire::default() };
    negotiation::offer(&mut host_offer, generation, HOST).unwrap();
    negotiation::offer(&mut controller_offer, generation, CONTROLLER).unwrap();
    assert_eq!(host_offer.output, admission::offer(generation, HOST).unwrap());
    assert_eq!(controller_offer.output, admission::offer(generation, CONTROLLER).unwrap());
    assert_eq!((host_offer.flushes, controller_offer.flushes), (1, 1));

    let mut host = Wire { input: host_offer.output, chunk: 1, ..Wire::default() };
    let mut controller = Wire { input: controller_offer.output, chunk: 3, ..Wire::default() };
    negotiation::admit(&mut host, &mut controller, generation).unwrap();
    assert_eq!((host.flushes, controller.flushes), (1, 1));

    let mut host_ack = Wire { input: host.output, chunk: 1, ..Wire::default() };
    let mut controller_ack = Wire { input: controller.output, chunk: 1, ..Wire::default() };
    negotiation::confirm(&mut host_ack, generation, HOST).unwrap();
    negotiation::confirm(&mut controller_ack, generation, CONTROLLER).unwrap();
    assert_eq!((host_ack.offset, controller_ack.offset), (SIZE, SIZE));
}

#[test]
fn read_failure_and_invalid_offers_produce_no_premature_ack() {
    let generation = 1;
    let [host_offer, controller_offer] = offers(generation);
    let mut invalid = controller_offer.clone();
    invalid[7] = 0;
    let fails = [
        (Wire::input(&controller_offer[..SIZE - 1]), io::ErrorKind::UnexpectedEof),
        (
            Wire { input: controller_offer, read_error: Some(io::ErrorKind::ConnectionReset), ..Wire::default() },
            io::ErrorKind::ConnectionReset,
        ),
        (Wire::input(&invalid), io::ErrorKind::InvalidData),
    ];
    for (mut controller, expected) in fails {
        let mut host = Wire::input(&host_offer);
        assert_eq!(kind(negotiation::admit(&mut host, &mut controller, generation)), expected);
        assert!(host.output.is_empty() && controller.output.is_empty());
        assert_eq!((host.flushes, controller.flushes), (0, 0));
    }
}

#[test]
fn confirmation_rejects_read_failure_late_generation_role_swap_and_missing_ack() {
    let [host_ack, controller_ack] = pair(2);
    let mut truncated = Wire::input(&host_ack[..SIZE - 1]);
    assert_eq!(kind(negotiation::confirm(&mut truncated, 2, HOST)), io::ErrorKind::UnexpectedEof);

    let mut failed = Wire { input: host_ack.clone(), read_error: Some(io::ErrorKind::TimedOut), ..Wire::default() };
    assert_eq!(kind(negotiation::confirm(&mut failed, 2, HOST)), io::ErrorKind::TimedOut);

    let [old_ack, _] = pair(1);
    let mut late = Wire::input(&old_ack);
    assert_eq!(kind(negotiation::confirm(&mut late, 2, HOST)), io::ErrorKind::InvalidData);

    let mut swapped = Wire::input(&controller_ack);
    assert_eq!(kind(negotiation::confirm(&mut swapped, 2, HOST)), io::ErrorKind::InvalidData);

    let mut host = Wire::input(&host_ack);
    let mut missing_controller = Wire::default();
    negotiation::confirm(&mut host, 2, HOST).unwrap();
    assert_eq!(kind(negotiation::confirm(&mut missing_controller, 2, CONTROLLER)), io::ErrorKind::UnexpectedEof);
}

#[test]
fn transport_write_and_flush_failures_are_errors() {
    let generation = 3;
    let [host_offer, controller_offer] = offers(generation);
    let mut writer = Wire { write_error: Some(io::ErrorKind::BrokenPipe), ..Wire::default() };
    assert_eq!(kind(negotiation::offer(&mut writer, generation, HOST)), io::ErrorKind::BrokenPipe);
    assert_eq!(writer.flushes, 0);

    let mut flusher = Wire { flush_error: Some(io::ErrorKind::TimedOut), ..Wire::default() };
    assert_eq!(kind(negotiation::offer(&mut flusher, generation, HOST)), io::ErrorKind::TimedOut);
    assert_eq!((flusher.output.len(), flusher.flushes), (SIZE, 1));

    for host_fails in [true, false] {
        let mut host = Wire { input: host_offer.clone(), ..Wire::default() };
        let mut controller = Wire { input: controller_offer.clone(), ..Wire::default() };
        if host_fails {
            host.write_error = Some(io::ErrorKind::BrokenPipe);
        } else {
            controller.write_error = Some(io::ErrorKind::BrokenPipe);
        }
        assert_eq!(kind(negotiation::admit(&mut host, &mut controller, generation)), io::ErrorKind::BrokenPipe);

        let mut host = Wire { input: host_offer.clone(), ..Wire::default() };
        let mut controller = Wire { input: controller_offer.clone(), ..Wire::default() };
        if host_fails {
            host.flush_error = Some(io::ErrorKind::TimedOut);
        } else {
            controller.flush_error = Some(io::ErrorKind::TimedOut);
        }
        assert_eq!(kind(negotiation::admit(&mut host, &mut controller, generation)), io::ErrorKind::TimedOut);
    }
}
