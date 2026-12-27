//! White-label build settings schema, validation, app-info data and P8 surface.
//!
//! PRD-rest appendix F defines the white-label build as a per-customer
//! installer on top of an existing profile, with branding settings read from
//! one build-setting source. All values in [`WhiteLabelConfig`] come from that
//! single source; the adapter loader parses one JSON document and rejects
//! unknown fields, so brand configuration cannot add hidden fields.
//!
//! PRD-1 section 3 P8: branding only changes logo, product display name,
//! colors and theme bundle. Manufacturer attribution, the MIT copyright and
//! permission notice, and actual app identifiers always remain in
//! [`AppInfo`]. [`BrandTheme`] is the narrow display-only surface and carries
//! no attribution, license or identifier fields. The white-label build has no
//! runtime token check and uses its brand settings as defaults (appendix F).

use std::fmt;
use std::net::Ipv6Addr;

use crate::identity::KeyId;
use crate::profile::Profile;

/// Schema version for the single white-label build setting document.
pub const WHITE_LABEL_SCHEMA_VERSION: u32 = 1;

/// Base product display name.
pub const BASE_DISPLAY_NAME: &str = "Rete";

/// Base desktop bundle ID.
pub const BASE_BUNDLE_ID: &str = "app.rete.client";

/// Base Android application ID.
pub const BASE_APPLICATION_ID: &str = "app.rete.android";

/// Base config/data directory name.
pub const BASE_DATA_PATH: &str = "rete";

/// Base Windows service identifier.
pub const BASE_SERVICE_IDENTIFIER: &str = "Rete";

/// Base virtual display device identifier.
pub const BASE_VIRTUAL_DEVICE_IDENTIFIER: &str = "rete-virtual-display";

/// Brand IDs reserved for the base product or the rebranding gate.
pub const RESERVED_BRAND_IDS: &[&str] = &["rete", "base", "default"];

/// Manufacturer attribution always shown on the app-info screen (P8).
pub const MANUFACTURER: &str = "sqlpxc";

/// MIT copyright line always shown on the app-info screen (P8).
pub const MIT_COPYRIGHT: &str = "Copyright (c) 2026 sqlpxc";

/// MIT license permission notice always shown on the app-info screen (P8).
pub const MIT_LICENSE_NOTICE: &str = "MIT License\n\nCopyright (c) 2026 sqlpxc\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.";

/// Placeholder for the brand ID in the update asset template.
pub const PLACEHOLDER_BRAND: &str = "{brand}";

/// Placeholder for the profile ID in the update asset template.
pub const PLACEHOLDER_PROFILE: &str = "{profile}";

/// Placeholder for the version in the update asset template.
pub const PLACEHOLDER_VERSION: &str = "{version}";

/// Placeholder for the platform target suffix in the update asset template.
pub const PLACEHOLDER_TARGET: &str = "{target}";

const REQUIRED_ASSET_PLACEHOLDERS: [&str; 4] = [
    PLACEHOLDER_BRAND,
    PLACEHOLDER_PROFILE,
    PLACEHOLDER_VERSION,
    PLACEHOLDER_TARGET,
];

const ALLOWED_ASSET_EXTENSIONS: [&str; 6] = ["png", "ico", "icns", "webp", "jpg", "jpeg"];

const UPDATE_CHANNEL_BASES: [&str; 2] = ["stable", "prerelease"];

/// Validation rule violated by one white-label build setting field.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WhiteLabelRule {
    /// Field is empty or whitespace only.
    Empty,
    /// Field exceeds its length limit.
    TooLong,
    /// Field has characters or structure outside its schema.
    InvalidFormat,
    /// Brand ID collides with the reserved base product IDs.
    Reserved,
    /// Identifier equals the base product identifier.
    MatchesBase,
    /// Identifier does not bind the configured brand ID.
    MissingBrand,
    /// Identifier uses a platform-reserved device name.
    ReservedName,
    /// Update channel or asset template does not bind the profile ID.
    MissingProfile,
    /// Update asset template does not include `{version}`.
    MissingVersion,
    /// Update asset template does not include `{target}`.
    MissingTarget,
    /// Update asset template repeats a placeholder.
    DuplicatePlaceholder,
    /// Update asset template uses an unknown placeholder.
    UnknownPlaceholder,
    /// Update asset template has adjacent or ambiguously bounded placeholders.
    PlaceholderBoundary,
    /// Asset path looks like an external URL instead of a local asset.
    ExternalUrl,
    /// Asset path is absolute or contains parent traversal.
    UnsafePath,
    /// Asset path extension is not a supported local image type.
    UnsupportedExtension,
    /// Palette color is not `#RRGGBB`.
    InvalidColor,
    /// Update signing key ID is all zero.
    ZeroKey,
    /// Default server has an empty host.
    MissingHost,
    /// Default server port is outside `1..=65535` or malformed.
    InvalidPort,
    /// Schema version is not [`WHITE_LABEL_SCHEMA_VERSION`].
    UnsupportedVersion,
}

/// One invalid white-label build setting field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WhiteLabelError {
    /// Dotted field path (`display_name`, `theme.light.accent`, ...).
    pub field: String,
    /// Violated rule.
    pub rule: WhiteLabelRule,
}

impl WhiteLabelError {
    fn new(field: &str, rule: WhiteLabelRule) -> Self {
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
    pub const fn rule(&self) -> WhiteLabelRule {
        self.rule
    }
}

impl fmt::Display for WhiteLabelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "white-label field {} is invalid: {:?}",
            self.field, self.rule
        )
    }
}

impl std::error::Error for WhiteLabelError {}

/// Light and dark theme color values for a branding theme bundle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThemeBundle {
    /// Light theme palette.
    pub light: ThemePalette,
    /// Dark theme palette.
    pub dark: ThemePalette,
}

/// Color tokens of one theme palette. Every value is `#RRGGBB`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThemePalette {
    /// Primary accent color.
    pub accent: String,
    /// App background color.
    pub background: String,
    /// Primary foreground text color.
    pub foreground: String,
    /// Surface/panel color.
    pub surface: String,
    /// Foreground color on accent surfaces.
    pub on_accent: String,
    /// Danger/error accent color.
    pub danger: String,
}

impl ThemeBundle {
    /// Validates both light and dark palettes under `prefix` (for example
    /// `theme` or `brand_theme`), returning the dotted field path on failure.
    pub fn validate_with_prefix(&self, prefix: &str) -> Result<(), WhiteLabelError> {
        validate_palette(&format!("{prefix}.light"), &self.light)?;
        validate_palette(&format!("{prefix}.dark"), &self.dark)
    }
}

impl ThemePalette {
    fn entries(&self) -> [(&'static str, &str); 6] {
        [
            ("accent", &self.accent),
            ("background", &self.background),
            ("foreground", &self.foreground),
            ("surface", &self.surface),
            ("on_accent", &self.on_accent),
            ("danger", &self.danger),
        ]
    }
}

/// Display-only branding surface applied by `ui.branding` (P8).
///
/// This type intentionally carries only logo, product display name and theme
/// colors. Manufacturer attribution, the MIT notice, real app identifiers,
/// approval screens, session indicators, emergency stop and warning text are
/// not part of it and remain controlled by [`AppInfo`] and the core UI.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrandTheme {
    /// Product display name shown in the app title.
    pub display_name: String,
    /// Local icon asset path (no external image load).
    pub icon_asset: String,
    /// Optional local logo asset path (no external image load).
    pub logo_asset: Option<String>,
    /// Color values for the theme bundle.
    pub theme: ThemeBundle,
}

/// White-label build setting loaded from one build-configuration source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WhiteLabelConfig {
    /// Schema version; must be [`WHITE_LABEL_SCHEMA_VERSION`].
    pub schema_version: u32,
    /// Lowercase brand identifier unique per white-label build.
    pub brand_id: String,
    /// Existing build profile the brand settings are layered on.
    pub profile: Profile,
    /// Product display name for the app title and installer.
    pub display_name: String,
    /// Local icon asset path, relative to the build setting root.
    pub icon_asset: String,
    /// Optional local logo asset path, relative to the build setting root.
    pub logo_asset: Option<String>,
    /// Light and dark theme palettes.
    pub theme: ThemeBundle,
    /// Desktop bundle ID; differs from the base product and binds `brand_id`.
    pub bundle_id: String,
    /// Android application ID; differs from the base product and binds
    /// `brand_id`.
    pub application_id: String,
    /// Config/data directory name; differs from the base product and binds
    /// `brand_id`.
    pub data_path: String,
    /// Service identifier; differs from the base product and binds `brand_id`.
    pub service_identifier: String,
    /// Virtual display device identifier; differs from the base product and
    /// binds `brand_id`.
    pub virtual_device_identifier: String,
    /// Update channel in `{stable|prerelease}-{brand_id}-{profile}` form.
    pub update_channel: String,
    /// Update asset name template containing `{brand}`, `{profile}`,
    /// `{version}` and `{target}` exactly once each.
    pub update_asset_name: String,
    /// Brand-specific update signing key ID; must not be all zero.
    pub update_signing_key_id: KeyId,
    /// Default relay server endpoint in `host[:port]` form.
    pub default_server: String,
}

impl WhiteLabelConfig {
    /// Validates every white-label build setting field.
    pub fn validate(&self) -> Result<(), WhiteLabelError> {
        if self.schema_version != WHITE_LABEL_SCHEMA_VERSION {
            return Err(WhiteLabelError::new(
                "schema_version",
                WhiteLabelRule::UnsupportedVersion,
            ));
        }
        validate_brand_id("brand_id", &self.brand_id)?;
        validate_display_name(&self.display_name)?;
        validate_asset_path("icon_asset", &self.icon_asset)?;
        if let Some(logo) = &self.logo_asset {
            validate_asset_path("logo_asset", logo)?;
        }
        validate_theme(&self.theme)?;
        validate_app_identifier("bundle_id", &self.bundle_id, BASE_BUNDLE_ID, &self.brand_id)?;
        validate_app_identifier(
            "application_id",
            &self.application_id,
            BASE_APPLICATION_ID,
            &self.brand_id,
        )?;
        validate_single_name(
            "data_path",
            &self.data_path,
            BASE_DATA_PATH,
            &self.brand_id,
            64,
        )?;
        validate_single_name(
            "service_identifier",
            &self.service_identifier,
            BASE_SERVICE_IDENTIFIER,
            &self.brand_id,
            128,
        )?;
        validate_single_name(
            "virtual_device_identifier",
            &self.virtual_device_identifier,
            BASE_VIRTUAL_DEVICE_IDENTIFIER,
            &self.brand_id,
            128,
        )?;
        validate_update_channel(&self.update_channel, &self.brand_id, self.profile)?;
        validate_asset_template(&self.update_asset_name)?;
        if self
            .update_signing_key_id
            .as_bytes()
            .iter()
            .all(|byte| *byte == 0)
        {
            return Err(WhiteLabelError::new(
                "update_signing_key_id",
                WhiteLabelRule::ZeroKey,
            ));
        }
        validate_default_server(&self.default_server)?;
        Ok(())
    }

    /// Validates the config and returns the display-only `ui.branding` surface.
    pub fn brand_theme(&self) -> Result<BrandTheme, WhiteLabelError> {
        self.validate()?;
        Ok(BrandTheme {
            display_name: self.display_name.clone(),
            icon_asset: self.icon_asset.clone(),
            logo_asset: self.logo_asset.clone(),
            theme: self.theme.clone(),
        })
    }

    /// Builds the app-info display data for this white-label build.
    pub fn app_info(&self, version: &str) -> Result<AppInfo, WhiteLabelError> {
        self.validate()?;
        Ok(AppInfo {
            product_name: self.display_name.clone(),
            version: version.to_owned(),
            manufacturer: MANUFACTURER,
            mit_copyright: MIT_COPYRIGHT,
            mit_license_notice: MIT_LICENSE_NOTICE,
            bundle_id: self.bundle_id.clone(),
            application_id: self.application_id.clone(),
            data_path: self.data_path.clone(),
            service_identifier: self.service_identifier.clone(),
            virtual_device_identifier: self.virtual_device_identifier.clone(),
            brand_id: Some(self.brand_id.clone()),
            default_server: Some(self.default_server.clone()),
        })
    }

    /// Renders the update asset name for a version and platform target.
    ///
    /// Returns `None` when the template is invalid or the version/target
    /// contains characters outside `[A-Za-z0-9._-]`.
    pub fn render_update_asset_name(&self, version: &str, target: &str) -> Option<String> {
        if validate_asset_template(&self.update_asset_name).is_err()
            || !valid_asset_component(version)
            || !valid_asset_component(target)
        {
            return None;
        }
        Some(
            self.update_asset_name
                .replace(PLACEHOLDER_BRAND, &self.brand_id)
                .replace(PLACEHOLDER_PROFILE, self.profile.as_str())
                .replace(PLACEHOLDER_VERSION, version)
                .replace(PLACEHOLDER_TARGET, target),
        )
    }
}

/// App-info display data that is always available regardless of branding.
///
/// P8 requires manufacturer attribution, the MIT copyright and permission
/// notice, and actual app identifiers to stay visible on the app-info screen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppInfo {
    /// Product display name (base product name or white-label display name).
    pub product_name: String,
    /// App version shown in the about screen.
    pub version: String,
    /// Manufacturer attribution (fixed, never brand-configurable).
    pub manufacturer: &'static str,
    /// MIT copyright line (fixed, never brand-configurable).
    pub mit_copyright: &'static str,
    /// MIT permission notice (fixed, never brand-configurable).
    pub mit_license_notice: &'static str,
    /// Actual desktop bundle ID.
    pub bundle_id: String,
    /// Actual Android application ID.
    pub application_id: String,
    /// Actual config/data directory name.
    pub data_path: String,
    /// Actual service identifier.
    pub service_identifier: String,
    /// Actual virtual display device identifier.
    pub virtual_device_identifier: String,
    /// Brand ID for white-label builds; `None` for the base product.
    pub brand_id: Option<String>,
    /// Brand default server for white-label builds; `None` for the base
    /// product (its default comes from the base build setting).
    pub default_server: Option<String>,
}

impl AppInfo {
    /// Builds app-info data for the base product.
    pub fn base(version: &str) -> Self {
        Self {
            product_name: BASE_DISPLAY_NAME.to_owned(),
            version: version.to_owned(),
            manufacturer: MANUFACTURER,
            mit_copyright: MIT_COPYRIGHT,
            mit_license_notice: MIT_LICENSE_NOTICE,
            bundle_id: BASE_BUNDLE_ID.to_owned(),
            application_id: BASE_APPLICATION_ID.to_owned(),
            data_path: BASE_DATA_PATH.to_owned(),
            service_identifier: BASE_SERVICE_IDENTIFIER.to_owned(),
            virtual_device_identifier: BASE_VIRTUAL_DEVICE_IDENTIFIER.to_owned(),
            brand_id: None,
            default_server: None,
        }
    }
}

/// Returns whether `value` has the brand-ID format (format only; reserved IDs
/// are checked by [`WhiteLabelConfig::validate`]).
pub fn brand_id_is_valid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    if bytes[bytes.len() - 1] == b'-' {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn validate_brand_id(field: &str, value: &str) -> Result<(), WhiteLabelError> {
    if value.is_empty() {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::Empty));
    }
    if value.len() > 32 {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::TooLong));
    }
    if !brand_id_is_valid(value) {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::InvalidFormat));
    }
    if RESERVED_BRAND_IDS.contains(&value) {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::Reserved));
    }
    Ok(())
}

fn validate_display_name(value: &str) -> Result<(), WhiteLabelError> {
    if value.trim().is_empty() {
        return Err(WhiteLabelError::new("display_name", WhiteLabelRule::Empty));
    }
    if value.chars().count() > 64 {
        return Err(WhiteLabelError::new(
            "display_name",
            WhiteLabelRule::TooLong,
        ));
    }
    if value.trim() != value || value.chars().any(char::is_control) {
        return Err(WhiteLabelError::new(
            "display_name",
            WhiteLabelRule::InvalidFormat,
        ));
    }
    Ok(())
}

fn validate_asset_path(field: &str, value: &str) -> Result<(), WhiteLabelError> {
    if value.is_empty() {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::Empty));
    }
    if value.len() > 256 {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::TooLong));
    }
    if value.contains("://") || value.starts_with("data:") || value.contains(':') {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::ExternalUrl));
    }
    if value.starts_with('/')
        || value.starts_with('\\')
        || value.contains('\\')
        || value
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::UnsafePath));
    }
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'))
    {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::InvalidFormat));
    }
    let extension = value
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_ASSET_EXTENSIONS.contains(&extension.as_str()) {
        return Err(WhiteLabelError::new(
            field,
            WhiteLabelRule::UnsupportedExtension,
        ));
    }
    Ok(())
}

fn validate_theme(theme: &ThemeBundle) -> Result<(), WhiteLabelError> {
    theme.validate_with_prefix("theme")
}

fn validate_palette(prefix: &str, palette: &ThemePalette) -> Result<(), WhiteLabelError> {
    for (token, value) in palette.entries() {
        let field = format!("{prefix}.{token}");
        if !is_hex_color(value) {
            return Err(WhiteLabelError::new(&field, WhiteLabelRule::InvalidColor));
        }
    }
    Ok(())
}

fn is_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn validate_app_identifier(
    field: &str,
    value: &str,
    base: &str,
    brand_id: &str,
) -> Result<(), WhiteLabelError> {
    if value.is_empty() {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::Empty));
    }
    if value.len() > 155 {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::TooLong));
    }
    if value.eq_ignore_ascii_case(base) {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::MatchesBase));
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
        return Err(WhiteLabelError::new(field, WhiteLabelRule::InvalidFormat));
    }
    if !segments[1].eq_ignore_ascii_case(brand_id) {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::MissingBrand));
    }
    Ok(())
}

fn validate_single_name(
    field: &str,
    value: &str,
    base: &str,
    brand_id: &str,
    max_len: usize,
) -> Result<(), WhiteLabelError> {
    if value.is_empty() {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::Empty));
    }
    if value.len() > max_len {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::TooLong));
    }
    if value.eq_ignore_ascii_case(base) {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::MatchesBase));
    }
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        || !value.as_bytes()[0].is_ascii_alphanumeric()
        || value.ends_with('.')
    {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::InvalidFormat));
    }
    if is_windows_reserved_name(value) {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::ReservedName));
    }
    let lower = value.to_ascii_lowercase();
    let brand = brand_id.to_ascii_lowercase();
    let bound = lower
        .strip_prefix(&brand)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('_') || rest.starts_with('.'));
    if !bound {
        return Err(WhiteLabelError::new(field, WhiteLabelRule::MissingBrand));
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

fn validate_update_channel(
    value: &str,
    brand_id: &str,
    profile: Profile,
) -> Result<(), WhiteLabelError> {
    if value.is_empty() {
        return Err(WhiteLabelError::new(
            "update_channel",
            WhiteLabelRule::Empty,
        ));
    }
    if value.len() > 128 {
        return Err(WhiteLabelError::new(
            "update_channel",
            WhiteLabelRule::TooLong,
        ));
    }
    let Some(rest) = UPDATE_CHANNEL_BASES
        .iter()
        .find_map(|base| value.strip_prefix(&format!("{base}-")))
    else {
        return Err(WhiteLabelError::new(
            "update_channel",
            WhiteLabelRule::InvalidFormat,
        ));
    };
    let suffix = format!("-{}", profile.as_str());
    let Some(channel_brand) = rest.strip_suffix(&suffix) else {
        return Err(WhiteLabelError::new(
            "update_channel",
            if !value.contains(profile.as_str()) {
                WhiteLabelRule::MissingProfile
            } else if !value.contains(brand_id) {
                WhiteLabelRule::MissingBrand
            } else {
                WhiteLabelRule::InvalidFormat
            },
        ));
    };
    if channel_brand != brand_id {
        return Err(WhiteLabelError::new(
            "update_channel",
            if !value.contains(brand_id) {
                WhiteLabelRule::MissingBrand
            } else {
                WhiteLabelRule::InvalidFormat
            },
        ));
    }
    Ok(())
}

fn validate_asset_template(value: &str) -> Result<(), WhiteLabelError> {
    if value.is_empty() {
        return Err(WhiteLabelError::new(
            "update_asset_name",
            WhiteLabelRule::Empty,
        ));
    }
    if value.len() > 128 {
        return Err(WhiteLabelError::new(
            "update_asset_name",
            WhiteLabelRule::TooLong,
        ));
    }
    if value.contains('/') || value.contains('\\') {
        return Err(WhiteLabelError::new(
            "update_asset_name",
            WhiteLabelRule::InvalidFormat,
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
                return Err(WhiteLabelError::new(
                    "update_asset_name",
                    WhiteLabelRule::InvalidFormat,
                ));
            };
            let placeholder = &value[index..=index + end];
            if !REQUIRED_ASSET_PLACEHOLDERS.contains(&placeholder) {
                return Err(WhiteLabelError::new(
                    "update_asset_name",
                    WhiteLabelRule::UnknownPlaceholder,
                ));
            }
            if seen.contains(&placeholder) {
                return Err(WhiteLabelError::new(
                    "update_asset_name",
                    WhiteLabelRule::DuplicatePlaceholder,
                ));
            }
            let placeholder_end = index + end + 1;
            if previous_end == Some(index) {
                return Err(WhiteLabelError::new(
                    "update_asset_name",
                    WhiteLabelRule::PlaceholderBoundary,
                ));
            }
            if matches!(placeholder, PLACEHOLDER_BRAND | PLACEHOLDER_PROFILE) {
                let before_ok = index == 0 || matches!(bytes[index - 1], b'_' | b'.');
                let after_ok =
                    placeholder_end == bytes.len() || matches!(bytes[placeholder_end], b'_' | b'.');
                if !before_ok || !after_ok {
                    return Err(WhiteLabelError::new(
                        "update_asset_name",
                        WhiteLabelRule::PlaceholderBoundary,
                    ));
                }
            }
            seen.push(placeholder);
            index = placeholder_end;
            previous_end = Some(placeholder_end);
        } else if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-') {
            index += 1;
        } else {
            return Err(WhiteLabelError::new(
                "update_asset_name",
                WhiteLabelRule::InvalidFormat,
            ));
        }
    }
    if !seen.contains(&PLACEHOLDER_BRAND) {
        return Err(WhiteLabelError::new(
            "update_asset_name",
            WhiteLabelRule::MissingBrand,
        ));
    }
    if !seen.contains(&PLACEHOLDER_PROFILE) {
        return Err(WhiteLabelError::new(
            "update_asset_name",
            WhiteLabelRule::MissingProfile,
        ));
    }
    if !seen.contains(&PLACEHOLDER_VERSION) {
        return Err(WhiteLabelError::new(
            "update_asset_name",
            WhiteLabelRule::MissingVersion,
        ));
    }
    if !seen.contains(&PLACEHOLDER_TARGET) {
        return Err(WhiteLabelError::new(
            "update_asset_name",
            WhiteLabelRule::MissingTarget,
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

fn validate_default_server(value: &str) -> Result<(), WhiteLabelError> {
    if value.is_empty() {
        return Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::Empty,
        ));
    }
    if value.len() > 255 {
        return Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::TooLong,
        ));
    }
    if value
        .bytes()
        .any(|byte| byte <= b' ' || byte == 0x7f || matches!(byte, b'/' | b'?' | b'#' | b'@'))
    {
        return Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::InvalidFormat,
        ));
    }
    if let Some(rest) = value.strip_prefix('[') {
        let Some((host, after)) = rest.split_once(']') else {
            return Err(WhiteLabelError::new(
                "default_server",
                WhiteLabelRule::InvalidFormat,
            ));
        };
        if host.is_empty() {
            return Err(WhiteLabelError::new(
                "default_server",
                WhiteLabelRule::MissingHost,
            ));
        }
        if host.parse::<Ipv6Addr>().is_err() {
            return Err(WhiteLabelError::new(
                "default_server",
                WhiteLabelRule::InvalidFormat,
            ));
        }
        if after.is_empty() {
            return Ok(());
        }
        let Some(port) = after.strip_prefix(':') else {
            return Err(WhiteLabelError::new(
                "default_server",
                WhiteLabelRule::InvalidFormat,
            ));
        };
        validate_port(port)?;
        return Ok(());
    }
    if value.matches(':').count() > 1 {
        return Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::InvalidFormat,
        ));
    }
    let (host, port) = match value.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (value, None),
    };
    if host.is_empty() {
        return Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::MissingHost,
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
        return Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::InvalidFormat,
        ));
    }
    Ok(())
}

fn validate_port(port: &str) -> Result<(), WhiteLabelError> {
    if port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::InvalidPort,
        ));
    }
    match port.parse::<u16>() {
        Ok(0) | Err(_) => Err(WhiteLabelError::new(
            "default_server",
            WhiteLabelRule::InvalidPort,
        )),
        Ok(_) => Ok(()),
    }
}
