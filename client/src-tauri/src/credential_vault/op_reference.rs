//! Strict parsing and URI construction for canonical 1Password references.
//!
//! Only opaque 26-character lowercase base32 identifiers (`a-z`, `2-7`) are
//! accepted. Raw credentials never pass through this module, no URL input is
//! parsed, and generated URIs carry no query string.

use super::provider::ProviderFailure;
use super::reference::{IdentifierError, Provider, VaultReference};

/// Canonical 1Password object identifier length.
const ID_LEN: usize = 26;

fn validate_id(id: &str) -> Result<(), IdentifierError> {
    let bytes = id.as_bytes();
    if bytes.is_empty() {
        return Err(IdentifierError::Empty);
    }
    if bytes.len() > ID_LEN {
        return Err(IdentifierError::TooLong);
    }
    if bytes.len() != ID_LEN {
        return Err(IdentifierError::InvalidCharacter);
    }
    if !bytes
        .iter()
        .all(|byte| matches!(byte, b'a'..=b'z' | b'2'..=b'7'))
    {
        return Err(IdentifierError::InvalidCharacter);
    }
    Ok(())
}

/// Validates a canonical vault identifier and item identifier and packs them
/// as `vault.item` into a typed 1Password reference.
pub(super) fn parse(vault_id: &str, item_id: &str) -> Result<VaultReference, IdentifierError> {
    validate_id(vault_id)?;
    validate_id(item_id)?;
    let mut packed = String::with_capacity(ID_LEN * 2 + 1);
    packed.push_str(vault_id);
    packed.push('.');
    packed.push_str(item_id);
    VaultReference::new(Provider::OnePassword, packed)
}

/// Revalidates a typed reference as canonical 1Password vault and item IDs and
/// returns its password URI `op://vault/item/password`.
///
/// Any reference whose provider is not 1Password, whose packed identifier is
/// not exactly `vault.item`, or whose segments are not canonical IDs is
/// rejected with `ProviderFailure::WrongProvider`.
pub(super) fn uri(reference: &VaultReference) -> Result<String, ProviderFailure> {
    if reference.provider() != Provider::OnePassword {
        return Err(ProviderFailure::WrongProvider);
    }
    let (vault_id, item_id) = reference
        .id()
        .split_once('.')
        .ok_or(ProviderFailure::WrongProvider)?;
    let reparsed = parse(vault_id, item_id).map_err(|_| ProviderFailure::WrongProvider)?;
    if &reparsed != reference {
        return Err(ProviderFailure::WrongProvider);
    }
    let mut uri = String::with_capacity(5 + ID_LEN + 1 + ID_LEN + 9);
    uri.push_str("op://");
    uri.push_str(vault_id);
    uri.push('/');
    uri.push_str(item_id);
    uri.push_str("/password");
    Ok(uri)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(byte: u8) -> String {
        char::from(byte).to_string().repeat(ID_LEN)
    }

    fn vault() -> String {
        id(b'a')
    }

    fn item() -> String {
        id(b'z')
    }

    fn with_last(base: &str, last: &str) -> String {
        format!("{}{last}", &base[..ID_LEN - 1])
    }

    #[test]
    fn parses_canonical_ids_into_packed_one_password_reference() {
        let vault = vault();
        let item = item();
        let reference = parse(&vault, &item).unwrap();
        assert_eq!(reference.provider(), Provider::OnePassword);
        assert_eq!(reference.id(), format!("{vault}.{item}"));
        assert_eq!(reference.id().len(), ID_LEN * 2 + 1);
    }

    #[test]
    fn accepts_full_base32_alphabet() {
        let vault = "abcdefghijklmnopqrstuvwxyz";
        let item = "234567234567234567234567ab";
        assert_eq!(vault.len(), ID_LEN);
        assert_eq!(item.len(), ID_LEN);
        let reference = parse(vault, item).unwrap();
        assert_eq!(reference.id(), format!("{vault}.{item}"));
        assert_eq!(
            uri(&reference).unwrap(),
            format!("op://{vault}/{item}/password")
        );
    }

    #[test]
    fn rejects_empty_and_wrong_length_ids() {
        let vault = vault();
        let item = item();
        assert_eq!(parse("", &item).unwrap_err(), IdentifierError::Empty);
        assert_eq!(parse(&vault, "").unwrap_err(), IdentifierError::Empty);
        let short = &vault[..ID_LEN - 1];
        let long = format!("{vault}a");
        assert!(parse(short, &item).is_err());
        assert!(parse(&vault, short).is_err());
        assert_eq!(parse(&long, &item).unwrap_err(), IdentifierError::TooLong);
        assert_eq!(parse(&vault, &long).unwrap_err(), IdentifierError::TooLong);
    }

    #[test]
    fn rejects_non_canonical_characters_and_url_input() {
        let vault = vault();
        let item = item();
        let bad_ids = vec![
            id(b'A'),
            id(b'Z'),
            id(b'a').to_ascii_uppercase(),
            with_last(&vault, "0"),
            with_last(&vault, "1"),
            with_last(&vault, "8"),
            with_last(&vault, "9"),
            with_last(&vault, "-"),
            with_last(&vault, "_"),
            with_last(&vault, "."),
            with_last(&vault, "/"),
            with_last(&vault, "?"),
            with_last(&vault, "#"),
            with_last(&vault, " "),
            format!("{}é", "a".repeat(ID_LEN - 2)),
            format!("{}é", "a".repeat(ID_LEN - 1)),
            "op://aaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            "https://vault.example/item".to_owned(),
            "op:".to_owned(),
        ];
        for bad in bad_ids {
            assert!(parse(&bad, &item).is_err(), "vault id accepted: {bad:?}");
            assert!(parse(&vault, &bad).is_err(), "item id accepted: {bad:?}");
        }
    }

    #[test]
    fn builds_exact_password_uri_without_query() {
        let vault = vault();
        let item = item();
        let reference = parse(&vault, &item).unwrap();
        let built = uri(&reference).unwrap();
        assert_eq!(built, format!("op://{vault}/{item}/password"));
        assert!(!built.contains('?'));
        assert!(!built.contains('#'));
        assert!(built.starts_with("op://"));
        assert!(built.ends_with("/password"));
    }

    #[test]
    fn uri_rejects_wrong_provider() {
        let reference =
            VaultReference::new(Provider::Bitwarden, format!("{}.{}", vault(), item())).unwrap();
        assert_eq!(uri(&reference).unwrap_err(), ProviderFailure::WrongProvider);
    }

    #[test]
    fn uri_rejects_non_canonical_or_unpacked_reference_ids() {
        let vault = vault();
        let item = item();
        let malformed = [
            vault.clone(),
            format!("{vault}.{item}.extra"),
            format!("{vault}.{}", &item[..ID_LEN - 1]),
            format!("{vault}.{}", item.to_ascii_uppercase()),
            format!("{vault}-{item}"),
            format!("{vault}_{item}"),
            format!("{vault}..{item}"),
            format!("a.{item}"),
            format!("vault.{item}"),
        ];
        for id in malformed {
            let reference = VaultReference::new(Provider::OnePassword, id).unwrap();
            assert_eq!(
                uri(&reference).unwrap_err(),
                ProviderFailure::WrongProvider,
                "reference id unexpectedly accepted"
            );
        }
        assert!(VaultReference::new(Provider::OnePassword, "vault/item").is_err());
        assert!(VaultReference::new(Provider::OnePassword, "op://vault/item/password").is_err());
    }

    #[test]
    fn uri_round_trips_every_parsed_reference() {
        let ids = [
            "abcdefghijklmnopqrstuvwxyz",
            "234567234567234567234567ab",
            "a2b3c4d5e6f7g2h3i4j5k6l7m2",
        ];
        for vault_id in ids {
            assert_eq!(vault_id.len(), ID_LEN);
            for item_id in ids {
                assert_eq!(item_id.len(), ID_LEN);
                let reference = parse(vault_id, item_id).unwrap();
                assert_eq!(
                    uri(&reference).unwrap(),
                    format!("op://{vault_id}/{item_id}/password")
                );
            }
        }
    }
}
