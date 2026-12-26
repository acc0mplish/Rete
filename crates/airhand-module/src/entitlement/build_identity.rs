//! Base desktop build identity schema and validation.
//!
//! The base desktop product identity (product name, bundle/application IDs,
//! data/service/virtual-display identifiers, default relay server and update
//! channel/asset naming) comes from one checked-in build setting document
//! (`client/build-identity.json`). White-label build settings overlay that
//! base identity; they never replace the base document as the source for base
//! builds.
//!
//! Schema and validation stay pure so both the client build script and the
//! Node build-step validators consume the same rules without network access.

use std::fmt;
use std::net::Ipv6Addr;

use super::white_label::{PLACEHOLDER_PROFILE, PLACEHOLDER_TARGET, PLACEHOLDER_VERSION};

/// Schema version for the base desktop build identity document.
pub const BUILD_IDENTITY_SCHEMA_VERSION: u32 = 1;

const UPDATE_CHANNEL_PREFIXES: [&str; 2] = ["stable", "prerelease"];

const REQUIRED_ASSET_PLACEHOLDERS: [&str; 2] = [PLACEHOLDER_VERSION, PLACEHOLDER_TARGET];

/// Validation rule violated by one base build identity field.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BuildIdentityRule {
    /// Field is empty or whitespace only.
    Empty,
    /// Field exceeds its length limit.
    TooLong,
    /// Field has characters or structure outside its schema.
    InvalidFormat,
    /// Identifier uses a platform-reserved device name.
    ReservedName,
    /// Update asset template does not include `{version}`.
    MissingVersion,
    /// Update asset template does not include `{target}`.
    MissingTarget,
    /// Update asset template repeats a placeholder.
    DuplicatePlaceholder,
    /// Update asset template uses an unknown placeholder.
    UnknownPlaceholder,
    /// Update asset template has adjacent placeholders.
    PlaceholderBoundary,
    /// Update channel prefix is not `stable` or `prerelease`.
    InvalidChannelPrefix,
    /// Schema version is not [`BUILD_IDENTITY_SCHEMA_VERSION`].
    UnsupportedVersion,
    /// Default server has an empty host.
    MissingHost,
    /// Default server port is outside `1..=65535` or malformed.
    InvalidPort,
}

/// One invalid base build identity field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuildIdentityError {
    /// Dotted field path (`bundle_id`, `update_asset_name`, ...).
    pub field: String,
    /// Violated rule.
    pub rule: BuildIdentityRule,
}

impl BuildIdentityError {
    fn new(field: &str, rule: BuildIdentityRule) -> Self {
        Self {
            field: field.to_owned(),
            rule,
        }
    }

    /// Returns the dotted field path.
    pub fn field(&self) -> &str {
        &self.field
    }

    /// Returns the violated rule.
    pub const fn rule(&self) -> BuildIdentityRule {
        self.rule
    }
}

impl fmt::Display for BuildIdentityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "build identity field {} is invalid: {:?}",
            self.field, self.rule
        )
    }
}

impl std::error::Error for BuildIdentityError {}

/// Base desktop build identity loaded from one build-setting source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuildIdentityConfig {
    /// Schema version; must be [`BUILD_IDENTITY_SCHEMA_VERSION`].
    pub schema_version: u32,
    /// Product display name used for app titles and installer names.
    pub product_name: String,
    /// Desktop bundle identifier.
    pub bundle_id: String,
    /// Application identifier reported in app-info.
    pub application_id: String,
    /// Config/data directory name used by the base build.
    pub data_path: String,
    /// Service identifier used by the base build.
    pub service_identifier: String,
    /// Virtual display device identifier reported in app-info.
    pub virtual_device_identifier: String,
    /// Default relay server endpoint in `host[:port]` form.
    pub default_server: String,
    /// Default update channel prefix (`stable` or `prerelease`).
    pub update_channel_prefix: String,
    /// Update asset name template containing `{version}` and `{target}` and
    /// optionally `{profile}` (base builds use `{profile}` for the compiled
    /// profile; templates without it remain valid for compatibility).
    pub update_asset_name: String,
}

impl BuildIdentityConfig {
    /// Validates every base build identity field.
    pub fn validate(&self) -> Result<(), BuildIdentityError> {
        if self.schema_version != BUILD_IDENTITY_SCHEMA_VERSION {
            return Err(BuildIdentityError::new(
                "schema_version",
                BuildIdentityRule::UnsupportedVersion,
            ));
        }
        validate_product_name("product_name", &self.product_name)?;
        validate_reverse_dns_identifier("bundle_id", &self.bundle_id)?;
        validate_reverse_dns_identifier("application_id", &self.application_id)?;
        validate_single_name("data_path", &self.data_path, 64)?;
        validate_single_name("service_identifier", &self.service_identifier, 128)?;
        validate_single_name(
            "virtual_device_identifier",
            &self.virtual_device_identifier,
            128,
        )?;
        validate_default_server(&self.default_server)?;
        validate_update_channel_prefix(&self.update_channel_prefix)?;
        validate_update_asset_name(&self.update_asset_name)?;
        Ok(())
    }

    /// Returns whether the base build defaults to the prerelease channel.
    pub fn default_update_prerelease(&self) -> bool {
        self.update_channel_prefix == "prerelease"
    }

    /// Renders the update asset name for a version, platform target and build
    /// profile.
    ///
    /// `profile` is substituted for `{profile}` when the template declares it
    /// and is ignored by legacy templates without `{profile}`. Returns `None`
    /// when the template is invalid or a substituted component contains
    /// characters outside `[A-Za-z0-9._-]`.
    pub fn render_update_asset_name(
        &self,
        version: &str,
        target: &str,
        profile: &str,
    ) -> Option<String> {
        let uses_profile = self.update_asset_name.contains(PLACEHOLDER_PROFILE);
        if validate_update_asset_name(&self.update_asset_name).is_err()
            || !valid_asset_component(version)
            || !valid_asset_component(target)
            || (uses_profile && !valid_asset_component(profile))
        {
            return None;
        }
        let mut name = self
            .update_asset_name
            .replace(PLACEHOLDER_VERSION, version)
            .replace(PLACEHOLDER_TARGET, target);
        if uses_profile {
            name = name.replace(PLACEHOLDER_PROFILE, profile);
        }
        Some(name)
    }
}

fn validate_product_name(field: &str, value: &str) -> Result<(), BuildIdentityError> {
    if value.trim().is_empty() {
        return Err(BuildIdentityError::new(field, BuildIdentityRule::Empty));
    }
    if value.chars().count() > 64 {
        return Err(BuildIdentityError::new(field, BuildIdentityRule::TooLong));
    }
    if value.trim() != value || value.chars().any(char::is_control) {
        return Err(BuildIdentityError::new(
            field,
            BuildIdentityRule::InvalidFormat,
        ));
    }
    Ok(())
}

fn validate_reverse_dns_identifier(field: &str, value: &str) -> Result<(), BuildIdentityError> {
    if value.is_empty() {
        return Err(BuildIdentityError::new(field, BuildIdentityRule::Empty));
    }
    if value.len() > 155 {
        return Err(BuildIdentityError::new(field, BuildIdentityRule::TooLong));
    }
    let segments: Vec<&str> = value.split('.').collect();
    if segments.len() < 2
        || !segments.iter().all(|segment| {
            !segment.is_empty()
                && segment.as_bytes()[0].is_ascii_alphanumeric()
                && segment.as_bytes()[segment.len() - 1].is_ascii_alphanumeric()
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return Err(BuildIdentityError::new(
            field,
            BuildIdentityRule::InvalidFormat,
        ));
    }
    Ok(())
}

fn validate_single_name(
    field: &str,
    value: &str,
    max_len: usize,
) -> Result<(), BuildIdentityError> {
    if value.is_empty() {
        return Err(BuildIdentityError::new(field, BuildIdentityRule::Empty));
    }
    if value.len() > max_len {
        return Err(BuildIdentityError::new(field, BuildIdentityRule::TooLong));
    }
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        || !value.as_bytes()[0].is_ascii_alphanumeric()
        || value.ends_with('.')
    {
        return Err(BuildIdentityError::new(
            field,
            BuildIdentityRule::InvalidFormat,
        ));
    }
    if is_windows_reserved_name(value) {
        return Err(BuildIdentityError::new(
            field,
            BuildIdentityRule::ReservedName,
        ));
    }
    Ok(())
}

fn is_windows_reserved_name(value: &str) -> bool {
    let base = value
        .split('.')
        .next()
        .unwrap_or(value)
        .to_ascii_uppercase();
    matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && matches!(base.as_bytes()[3], b'1'..=b'9'))
}

fn validate_update_channel_prefix(value: &str) -> Result<(), BuildIdentityError> {
    if value.is_empty() {
        return Err(BuildIdentityError::new(
            "update_channel_prefix",
            BuildIdentityRule::Empty,
        ));
    }
    if value.len() > 32 {
        return Err(BuildIdentityError::new(
            "update_channel_prefix",
            BuildIdentityRule::TooLong,
        ));
    }
    if !UPDATE_CHANNEL_PREFIXES.contains(&value) {
        return Err(BuildIdentityError::new(
            "update_channel_prefix",
            BuildIdentityRule::InvalidChannelPrefix,
        ));
    }
    Ok(())
}

fn validate_update_asset_name(value: &str) -> Result<(), BuildIdentityError> {
    if value.is_empty() {
        return Err(BuildIdentityError::new(
            "update_asset_name",
            BuildIdentityRule::Empty,
        ));
    }
    if value.len() > 128 {
        return Err(BuildIdentityError::new(
            "update_asset_name",
            BuildIdentityRule::TooLong,
        ));
    }
    if value.contains('/') || value.contains('\\') {
        return Err(BuildIdentityError::new(
            "update_asset_name",
            BuildIdentityRule::InvalidFormat,
        ));
    }
    let mut seen: Vec<&str> = Vec::new();
    let bytes = value.as_bytes();
    let mut index = 0;
    let mut previous_end = None;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'{' {
            let Some(end) = value[index..].find('}') else {
                return Err(BuildIdentityError::new(
                    "update_asset_name",
                    BuildIdentityRule::InvalidFormat,
                ));
            };
            let placeholder = &value[index..=index + end];
            if !REQUIRED_ASSET_PLACEHOLDERS.contains(&placeholder)
                && placeholder != PLACEHOLDER_PROFILE
            {
                return Err(BuildIdentityError::new(
                    "update_asset_name",
                    BuildIdentityRule::UnknownPlaceholder,
                ));
            }
            if seen.contains(&placeholder) {
                return Err(BuildIdentityError::new(
                    "update_asset_name",
                    BuildIdentityRule::DuplicatePlaceholder,
                ));
            }
            let placeholder_end = index + end + 1;
            if previous_end == Some(index) {
                return Err(BuildIdentityError::new(
                    "update_asset_name",
                    BuildIdentityRule::PlaceholderBoundary,
                ));
            }
            if placeholder == PLACEHOLDER_PROFILE {
                let before_ok = index == 0 || matches!(bytes[index - 1], b'_' | b'.');
                let after_ok = placeholder_end == bytes.len()
                    || matches!(bytes[placeholder_end], b'_' | b'.');
                if !before_ok || !after_ok {
                    return Err(BuildIdentityError::new(
                        "update_asset_name",
                        BuildIdentityRule::PlaceholderBoundary,
                    ));
                }
            }
            seen.push(placeholder);
            index = placeholder_end;
            previous_end = Some(placeholder_end);
        } else if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-') {
            index += 1;
        } else {
            return Err(BuildIdentityError::new(
                "update_asset_name",
                BuildIdentityRule::InvalidFormat,
            ));
        }
    }
    if !seen.contains(&PLACEHOLDER_VERSION) {
        return Err(BuildIdentityError::new(
            "update_asset_name",
            BuildIdentityRule::MissingVersion,
        ));
    }
    if !seen.contains(&PLACEHOLDER_TARGET) {
        return Err(BuildIdentityError::new(
            "update_asset_name",
            BuildIdentityRule::MissingTarget,
        ));
    }
    Ok(())
}

fn valid_asset_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && value != "."
        && value != ".."
}

fn validate_default_server(value: &str) -> Result<(), BuildIdentityError> {
    if value.is_empty() {
        return Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::Empty,
        ));
    }
    if value.len() > 255 {
        return Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::TooLong,
        ));
    }
    if value
        .bytes()
        .any(|byte| byte <= b' ' || byte == 0x7f || matches!(byte, b'/' | b'?' | b'#' | b'@'))
    {
        return Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::InvalidFormat,
        ));
    }
    if let Some(rest) = value.strip_prefix('[') {
        let Some((host, after)) = rest.split_once(']') else {
            return Err(BuildIdentityError::new(
                "default_server",
                BuildIdentityRule::InvalidFormat,
            ));
        };
        if host.is_empty() {
            return Err(BuildIdentityError::new(
                "default_server",
                BuildIdentityRule::MissingHost,
            ));
        }
        if host.parse::<Ipv6Addr>().is_err() {
            return Err(BuildIdentityError::new(
                "default_server",
                BuildIdentityRule::InvalidFormat,
            ));
        }
        if after.is_empty() {
            return Ok(());
        }
        let Some(port) = after.strip_prefix(':') else {
            return Err(BuildIdentityError::new(
                "default_server",
                BuildIdentityRule::InvalidFormat,
            ));
        };
        validate_port(port)?;
        return Ok(());
    }
    if value.matches(':').count() > 1 {
        return Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::InvalidFormat,
        ));
    }
    let (host, port) = match value.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (value, None),
    };
    if host.is_empty() {
        return Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::MissingHost,
        ));
    }
    if let Some(port) = port {
        validate_port(port)?;
    }
    if host.len() > 253
        || !host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.as_bytes()[0].is_ascii_alphanumeric()
                && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::InvalidFormat,
        ));
    }
    Ok(())
}

fn validate_port(port: &str) -> Result<(), BuildIdentityError> {
    if port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::InvalidPort,
        ));
    }
    match port.parse::<u16>() {
        Ok(0) | Err(_) => Err(BuildIdentityError::new(
            "default_server",
            BuildIdentityRule::InvalidPort,
        )),
        Ok(_) => Ok(()),
    }
}
