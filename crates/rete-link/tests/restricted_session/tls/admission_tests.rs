use std::io;

use super::admission::{self, SIZE};
use super::{CONTROLLER, HOST, MAX_PACKET};

const GENERATIONS: [u8; 4] = [1, 2, 3, 4];
const ROLES: [u8; 2] = [HOST, CONTROLLER];
const INVALID_GENERATIONS: [u8; 4] = [0, 5, 6, u8::MAX];
const INVALID_ROLES: [u8; 3] = [0, 3, u8::MAX];

fn expected(kind: u8, generation: u8, role: u8) -> [u8; SIZE] {
    [b'R', b'T', 2, kind, generation, role, 0, 7, 0, 0, 128, 0]
}

fn assert_invalid<T: std::fmt::Debug>(result: io::Result<T>) {
    let error = result.expect_err("malformed admission was accepted");
    assert_eq!(error.kind(), io::ErrorKind::InvalidData, "unexpected admission error kind");
}

#[test]
fn offers_are_exact_for_every_generation_and_role() {
    assert_eq!(MAX_PACKET, 32 * 1024, "unexpected maximum packet length");
    for generation in GENERATIONS {
        for role in ROLES {
            assert_eq!(
                admission::offer(generation, role).unwrap(),
                expected(1, generation, role)
            );
        }
    }
}

#[test]
fn pair_acks_only_after_both_offers_are_valid() {
    for generation in GENERATIONS {
        let host = admission::offer(generation, HOST).unwrap();
        let controller = admission::offer(generation, CONTROLLER).unwrap();
        let acks = admission::accept_pair(generation, host, controller).unwrap();
        assert_eq!(
            acks,
            [
                expected(2, generation, HOST),
                expected(2, generation, CONTROLLER),
            ]
        );
        for (ack, role) in acks.into_iter().zip(ROLES) {
            admission::validate_ack(generation, role, ack).unwrap();
            assert_eq!(ack, expected(2, generation, role));
        }
    }
}

#[test]
fn validate_ack_accepts_exact_pair_acks_for_every_generation_and_role() {
    for generation in GENERATIONS {
        for role in ROLES {
            admission::validate_ack(generation, role, expected(2, generation, role)).unwrap();
        }
    }
}

#[test]
fn rejects_invalid_generation_and_role_for_all_operations() {
    for generation in INVALID_GENERATIONS {
        for role in ROLES {
            assert_invalid(admission::offer(generation, role));
            assert_invalid(admission::validate_ack(
                generation,
                role,
                expected(2, generation, role),
            ));
        }
        let host = expected(1, generation, HOST);
        let controller = expected(1, generation, CONTROLLER);
        assert_invalid(admission::accept_pair(generation, host, controller));
    }
    for generation in GENERATIONS {
        for role in INVALID_ROLES {
            assert_invalid(admission::offer(generation, role));
            assert_invalid(admission::validate_ack(
                generation,
                role,
                expected(2, generation, role),
            ));
        }
    }
}

#[test]
fn accept_pair_rejects_mismatched_and_swapped_offers() {
    for generation in GENERATIONS {
        for other in GENERATIONS {
            if other == generation {
                continue;
            }
            let host = admission::offer(other, HOST).unwrap();
            let controller = admission::offer(generation, CONTROLLER).unwrap();
            assert_invalid(admission::accept_pair(generation, host, controller));

            let host = admission::offer(generation, HOST).unwrap();
            let controller = admission::offer(other, CONTROLLER).unwrap();
            assert_invalid(admission::accept_pair(generation, host, controller));
        }
        let host = admission::offer(generation, HOST).unwrap();
        let controller = admission::offer(generation, CONTROLLER).unwrap();
        assert_invalid(admission::accept_pair(generation, controller, host));
    }
}

#[test]
fn accept_pair_rejects_every_single_byte_offer_mutation() {
    for generation in GENERATIONS {
        let host = admission::offer(generation, HOST).unwrap();
        let controller = admission::offer(generation, CONTROLLER).unwrap();
        for role in ROLES {
            let slot = if role == HOST { 0 } else { 1 };
            let original = if role == HOST { host } else { controller };
            for index in 0..SIZE {
                for value in 0..=u8::MAX {
                    if value == original[index] {
                        continue;
                    }
                    let mut mutated = original;
                    mutated[index] = value;
                    let pair = if slot == 0 {
                        (mutated, controller)
                    } else {
                        (host, mutated)
                    };
                    assert_invalid(admission::accept_pair(generation, pair.0, pair.1));
                }
            }
        }
    }
}

#[test]
fn validate_ack_rejects_every_single_byte_mutation() {
    for generation in GENERATIONS {
        for role in ROLES {
            let ack = expected(2, generation, role);
            for index in 0..SIZE {
                for value in 0..=u8::MAX {
                    if value == ack[index] {
                        continue;
                    }
                    let mut mutated = ack;
                    mutated[index] = value;
                    assert_invalid(admission::validate_ack(generation, role, mutated));
                }
            }
        }
    }
}
