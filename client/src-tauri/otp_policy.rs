const MARKER_NAME: &str = "rete-otp-policy";

pub fn policy(
    mode: Option<&str>,
    registration: Option<&str>,
    locked: bool,
) -> Result<Option<&'static str>, &'static str> {
    match mode {
        None | Some("0") if registration.is_none() => return Ok(None),
        None | Some("0") => return Err("RETE_OTP_REGISTRATION requires RETE_OTP_MODULE=1"),
        Some("1") => {}
        _ => return Err("RETE_OTP_MODULE must be 0 or 1 when set"),
    }

    let value = match registration {
        None | Some("deny") => "deny",
        Some("allow") => "allow",
        _ => return Err("RETE_OTP_REGISTRATION must be deny or allow when set"),
    };

    if !locked {
        return Err("RETE_OTP_MODULE requires a managed app lock");
    }
    Ok(Some(value))
}

pub fn matches_dist(html: &str, policy: Option<&str>) -> bool {
    let names = marker_count(html);
    let expected = match policy {
        None => return names == 0,
        Some("deny") => r#"<meta name="rete-otp-policy" content="deny">"#,
        Some("allow") => r#"<meta name="rete-otp-policy" content="allow">"#,
        _ => return false,
    };
    names == 1 && marker_in_head(html, expected) == Some(true)
}

// Count across the whole document, including the body. Only numeric HTML
// references can encode the ASCII letters and hyphens in the marker name.
fn marker_count(mut html: &str) -> usize {
    let mut decoded = String::with_capacity(html.len());
    while let Some((prefix, reference)) = html.split_once("&#") {
        decoded.push_str(prefix);
        let (digits, radix) = match reference.strip_prefix(['x', 'X']) {
            Some(hex) => (hex, 16),
            None => (reference, 10),
        };
        let end = digits
            .find(|c: char| !c.is_digit(radix))
            .unwrap_or(digits.len());
        let value = u32::from_str_radix(&digits[..end], radix)
            .ok()
            .and_then(char::from_u32);
        decoded.push(value.unwrap_or('\u{fffd}'));
        html = digits[end..].strip_prefix(';').unwrap_or(&digits[end..]);
    }
    decoded.push_str(html);
    decoded.make_ascii_lowercase();
    decoded.matches(MARKER_NAME).count()
}

// Recognize the generated index's prologue and head. Unexpected markup fails
// closed instead of relying on the browser's HTML error recovery.
fn marker_in_head(mut html: &str, expected: &str) -> Option<bool> {
    let mut in_head = false;
    let mut found = false;
    loop {
        html = html.trim_start_matches(html_space);
        if let Some(comment) = html.strip_prefix("<!--") {
            let (comment, rest) = comment.split_once("-->")?;
            if comment.starts_with(['>', '-']) || comment.contains("--") {
                return None;
            }
            html = rest;
            continue;
        }

        let (tag, rest) = split_tag(html)?;
        html = rest;
        let name = tag[1..tag.len() - 1]
            .split(|c| html_space(c) || c == '/')
            .next()?
            .to_ascii_lowercase();

        if !in_head {
            match name.as_str() {
                "!doctype" | "html" => {}
                "head" => in_head = true,
                _ => return None,
            }
            continue;
        }

        if tag.eq_ignore_ascii_case("</head>") {
            return Some(found);
        }
        match name.as_str() {
            "meta" => found |= tag == expected,
            "base" | "link" => {}
            "script" | "style" | "title" => {
                // The generated index has plain title text and external scripts.
                // Reject nested markup and ambiguous raw-text end tags.
                let close = format!("</{name}>");
                let end = html.find('<')?;
                let closing_tag = html.get(end..end + close.len())?;
                if !closing_tag.eq_ignore_ascii_case(&close) {
                    return None;
                }
                html = &html[end + close.len()..];
            }
            _ => return None,
        }
    }
}

fn html_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c')
}

fn split_tag(html: &str) -> Option<(&str, &str)> {
    let tail = html.strip_prefix('<')?;
    if tail.starts_with('/') {
        let end = "</head>".len();
        return html
            .get(..end)?
            .eq_ignore_ascii_case("</head>")
            .then(|| html.split_at(end));
    }
    let end = tail.find(|c| html_space(c) || matches!(c, '/' | '>'))?;
    let mut rest = &tail[end..];
    if tail[..end].eq_ignore_ascii_case("!doctype") {
        let (kind, after) = rest.split_once('>')?;
        return kind
            .trim_matches(html_space)
            .eq_ignore_ascii_case("html")
            .then(|| html.split_at(html.len() - after.len()));
    }
    loop {
        let attr = rest.trim_start_matches(html_space);
        if let Some(after) = attr.strip_prefix('>').or_else(|| attr.strip_prefix("/>")) {
            return Some(html.split_at(html.len() - after.len()));
        }
        if attr.len() == rest.len() || !attr.as_bytes().first()?.is_ascii_alphabetic() {
            return None;
        }
        rest = attr.trim_start_matches(|c: char| {
            c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')
        });
        let Some(value) = rest.trim_start_matches(html_space).strip_prefix('=') else {
            continue;
        };
        let value = value.trim_start_matches(html_space);
        let quote = value.chars().next()?;
        if !matches!(quote, '\'' | '"') {
            return None;
        }
        let (content, after) = value[1..].split_once(quote)?;
        if content.contains('<') {
            return None;
        }
        rest = after;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DENY: &str = r#"<meta name="rete-otp-policy" content="deny">"#;
    const ALLOW: &str = r#"<meta name="rete-otp-policy" content="allow">"#;

    #[test]
    fn validates_build_policy() {
        for mode in [None, Some("0")] {
            assert_eq!(policy(mode, None, false), Ok(None));
            assert!(policy(mode, Some("deny"), true).is_err());
        }
        assert_eq!(policy(Some("1"), None, true), Ok(Some("deny")));
        assert_eq!(policy(Some("1"), Some("deny"), true), Ok(Some("deny")));
        assert_eq!(policy(Some("1"), Some("allow"), true), Ok(Some("allow")));
        assert!(policy(Some("1"), None, false).is_err());
        assert!(policy(Some("1"), Some("ALLOW"), true).is_err());
        assert!(policy(Some(" 1"), None, true).is_err());
    }

    #[test]
    fn accepts_only_the_expected_policy() {
        let html = format!(
            "<!doctype html><html lang=\"en\"><head><!-- comment --><title>Rete</title>\
             <script type=\"module\" crossorigin src=\"/assets/index.js\"></script>{DENY}</head><body></body></html>"
        );
        assert!(matches_dist(&html, Some("deny")));
        assert!(!matches_dist(&html, Some("allow")));
        assert!(!matches_dist(&html, None));
        assert!(matches_dist(
            &format!("<head>{ALLOW}</head>"),
            Some("allow")
        ));
        assert!(matches_dist("<head></head>", None));
        assert!(!matches_dist("<head></head>", Some("deny")));
        assert!(!matches_dist("<head></head>", Some("unknown")));
        assert!(!matches_dist("<!-- RETE-OTP-POLICY -->", None));
    }

    #[test]
    fn rejects_malformed_attributes() {
        let hidden = format!("<head><meta x=a'><!-- '>{DENY}</head>-->");
        assert!(!matches_dist(&hidden, Some("deny")));
        for tag in [
            "<meta x=a>",
            "<meta 'x'>",
            "<meta =''>",
            "<meta x'y'>",
            "<meta x='a'y='b'>",
            "<meta x='a\">",
            "<meta x='a<b'>",
        ] {
            assert!(
                !matches_dist(&format!("<head>{tag}{DENY}</head>"), Some("deny")),
                "{tag}"
            );
        }
    }

    #[test]
    fn rejects_encoded_markers_anywhere() {
        for name in [
            "rete-otp-polic&#121;",
            "&#x72;ete-otp-policy",
            "RETE&#X2D;OTP-POLIC&#89",
        ] {
            let extra = format!(r#"<meta name="{name}" content="allow">"#);
            assert!(!matches_dist(&format!("<head>{extra}</head>"), None));
            assert!(!matches_dist(
                &format!("<head>{DENY}{extra}</head>"),
                Some("deny")
            ));
            let body = format!("</head><body>{extra}</body>");
            assert!(!matches_dist(&format!("<head>{body}"), None));
            assert!(!matches_dist(&format!("<head>{DENY}{body}"), Some("deny")));
        }
    }

    #[test]
    fn accepts_unrelated_ampersands_and_references() {
        for (marker, policy) in [("", None), (DENY, Some("deny"))] {
            let html = format!(
                "<head><title>R&D &amp; &#x41;</title><meta name='theme&#45;color'>\
                 <link href='/?a=1&b=2'>{marker}</head><body>A & B &#38;</body>"
            );
            assert!(matches_dist(&html, policy));
        }
    }

    #[test]
    fn rejects_duplicate_and_inert_markers() {
        for html in [
            format!("<head>{DENY}{DENY}</head>"),
            format!("<head>{DENY}</head><!-- RETE-OTP-POLICY -->"),
            format!("<head><!-- {DENY} --></head>"),
            format!("<!-- <head>{DENY}</head> -->"),
            format!("<head></head><body>{DENY}</body>"),
            format!("<body><head>{DENY}</head></body>"),
            format!("<head><template>{DENY}</template></head>"),
            format!("<head><script>{DENY}</script></head>"),
            format!("<head><style>{DENY}</style></head>"),
            format!("<head><title>{DENY}</title></head>"),
            format!("<head><noscript>{DENY}</noscript></head>"),
            format!("<head><meta data-marker='{DENY}'></head>"),
            format!("<head><div></div>{DENY}</head>"),
            format!("<head>{DENY}"),
            "<head><meta name=\"rete-otp-policy\" content=\"invalid\"></head>".into(),
        ] {
            assert!(!matches_dist(&html, Some("deny")), "{html}");
        }
    }
}
