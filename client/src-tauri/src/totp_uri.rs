pub(super) fn secret(uri: &[u8]) -> Option<&[u8]> {
    if uri
        .iter()
        .any(|&byte| !byte.is_ascii_graphic() || matches!(byte, b'#' | b'\\'))
    {
        return None;
    }

    let separator = uri.iter().position(|&byte| byte == b'?')?;
    let (label, query) = uri.split_at(separator);
    if label.contains(&b'/') {
        return None;
    }
    let label = decode_metadata(label)?;
    let label_issuer = match label.split_once(':') {
        Some((issuer, account)) if issuer.is_empty() || account.is_empty() => return None,
        Some((issuer, _)) => Some(issuer),
        None => None,
    };

    let mut seen = 0;
    let mut secret = None;
    for field in query[1..].split(|&byte| byte == b'&') {
        let separator = field.iter().position(|&byte| byte == b'=')?;
        let (name, value) = field.split_at(separator);
        let value = &value[1..];
        let flag = match name {
            b"secret"
                if !value.is_empty()
                    && value
                        .iter()
                        .all(|byte| byte.is_ascii_alphabetic() || matches!(byte, b'2'..=b'7')) =>
            {
                secret = Some(value);
                1
            }
            b"issuer" => {
                let issuer = decode_metadata(value)?;
                if label_issuer.is_some_and(|expected| expected != issuer) {
                    return None;
                }
                2
            }
            b"algorithm" if value == b"SHA1" => 4,
            b"digits" if value == b"6" => 8,
            b"period" if value == b"30" => 16,
            _ => return None,
        };
        if seen & flag != 0 {
            return None;
        }
        seen |= flag;
    }
    secret
}

fn decode_metadata(mut input: &[u8]) -> Option<String> {
    if input.is_empty() {
        return None;
    }
    let mut decoded = Vec::with_capacity(input.len());
    while let Some((&byte, rest)) = input.split_first() {
        if byte == b'%' {
            let [high, low, tail @ ..] = rest else {
                return None;
            };
            decoded.push(hex(*high)? * 16 + hex(*low)?);
            input = tail;
        } else {
            decoded.push(byte);
            input = rest;
        }
    }
    let decoded = String::from_utf8(decoded).ok()?;
    if decoded.chars().any(|ch| ch.is_control() || ch == '\\') {
        return None;
    }
    Some(decoded)
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}
