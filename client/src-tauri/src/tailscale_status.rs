use super::{Peer, TailscaleResult};
use serde_json::Value;
use std::{collections::HashSet, net::IpAddr};

const MAX_PEERS: usize = 100;

pub(super) fn parse(bytes: &[u8]) -> TailscaleResult {
    let Ok(status) = serde_json::from_slice::<Value>(bytes) else {
        return TailscaleResult::Invalid;
    };
    match string(&status, "BackendState") {
        Some("Running") => {}
        Some("NeedsLogin") => return TailscaleResult::SignedOut,
        Some("NoState" | "InUseOtherUser" | "NeedsMachineAuth" | "Stopped" | "Starting") => {
            return TailscaleResult::Unavailable;
        }
        _ => return TailscaleResult::Invalid,
    }

    let own = &status["Self"];
    let own_ips: HashSet<_> = addresses(own).chain(addresses(&status)).collect();
    let own_dns = string(own, "DNSName").and_then(dns_name);
    let own_key = string(own, "PublicKey");
    let own_id = string(own, "ID");
    if !own.is_object()
        || (own_ips.is_empty() && own_dns.is_none() && own_key.is_none() && own_id.is_none())
    {
        return TailscaleResult::Invalid;
    }

    let tailnet = &status["CurrentTailnet"];
    let suffix = (tailnet["MagicDNSEnabled"].as_bool() != Some(false))
        .then(|| string(tailnet, "MagicDNSSuffix").and_then(dns_name))
        .flatten()
        .filter(|name| name.ends_with(".ts.net"))
        .map(|name| format!(".{name}"));

    let mut peers = Vec::new();
    let mut seen = HashSet::new();
    match &status["Peer"] {
        Value::Null => {}
        Value::Object(entries) => {
            for (key, entry) in entries {
                let dns = string(entry, "DNSName").and_then(dns_name);
                if own_key == Some(key.as_str())
                    || own_key.is_some_and(|own| string(entry, "PublicKey") == Some(own))
                    || own_id.is_some_and(|own| string(entry, "ID") == Some(own))
                    || (own_dns.is_some() && dns == own_dns)
                    || addresses(entry).any(|ip| own_ips.contains(&ip))
                {
                    continue;
                }
                let dns_name = dns.filter(|name| {
                    suffix
                        .as_ref()
                        .is_some_and(|suffix| name.ends_with(suffix.as_str()))
                });
                let ipv4 = addresses(entry).filter(IpAddr::is_ipv4).min();
                let ipv6 = addresses(entry).filter(IpAddr::is_ipv6).min();
                if dns_name.is_none() && ipv4.is_none() && ipv6.is_none() {
                    continue;
                }
                if !seen.insert((dns_name.clone(), ipv4, ipv6)) {
                    continue;
                }
                if peers.len() == MAX_PEERS {
                    return TailscaleResult::Ok {
                        peers,
                        truncated: true,
                    };
                }
                peers.push(Peer {
                    dns_name,
                    ipv4: ipv4.map(|ip| ip.to_string()),
                    ipv6: ipv6.map(|ip| ip.to_string()),
                });
            }
        }
        _ => return TailscaleResult::Invalid,
    }
    TailscaleResult::Ok {
        peers,
        truncated: false,
    }
}

fn string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str().filter(|text| !text.is_empty())
}

fn addresses(entry: &Value) -> impl Iterator<Item = IpAddr> + '_ {
    entry["TailscaleIPs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| value.as_str()?.parse::<IpAddr>().ok())
        .filter(|ip| match ip {
            IpAddr::V4(ip) => {
                let [first, second, ..] = ip.octets();
                first == 100 && (64..=127).contains(&second)
            }
            IpAddr::V6(ip) => ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
        })
}

fn dns_name(value: &str) -> Option<String> {
    let name = value.strip_suffix('.').unwrap_or(value);
    if name.len() > 253 || !name.split('.').all(valid_label) {
        return None;
    }
    Some(name.to_ascii_lowercase())
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}
