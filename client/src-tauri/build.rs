#[path = "src/config/env_compat.rs"]
mod env_compat;
mod otp_policy;

fn main() {
    let controller = std::env::var_os("CARGO_FEATURE_PROFILE_CONTROLLER").is_some();
    let agent = std::env::var_os("CARGO_FEATURE_PROFILE_AGENT").is_some();
    // Match client/src-tauri/src/lib.rs: profile-agent wins when both
    // profile features are enabled, so BASE_PROFILE and the stubs agree.
    let profile = rete_entitlement::resolve_base_profile_from_features(controller, agent);
    let app_lock_ms = managed_app_lock_build(agent);
    let otp_policy = managed_otp_policy_build(app_lock_ms.is_some());
    let base_tauri_config = base_identity_build(profile);
    white_label_build(base_tauri_config);
    // Media Foundation 延迟加载：Windows N/KN 版（未装媒体功能包）没有 mfplat.dll，
    // 延迟加载后程序仍能启动，并自动回退到软件编码。
    let target = std::env::var("TARGET").unwrap_or_default();
    if target.contains("windows-msvc") {
        println!("cargo:rustc-link-arg=/DELAYLOAD:mfplat.dll");
        // 链接参数对这个包的所有目标生效：没有用到 Media Foundation 的（rete.exe 的单元测试程序）链接器会报
        // LNK4199（没有来自 mfplat.dll 的导入，忽略 /DELAYLOAD）。本来就是无事可做，不算问题
        println!("cargo:rustc-link-arg=/IGNORE:4199");
        println!("cargo:rustc-link-lib=delayimp");
        // WebView2 全屏测试也要链接 tauri-build 生成的 resource.lib（Common Controls v6）。
        println!(
            "cargo:rustc-link-search=native={}",
            std::env::var("OUT_DIR").unwrap()
        );
    }
    let mic = "src/host/mic";
    // Profile builds exclude the host-side modules outside the profile seed;
    // do not compile or declare their C sources so they do not enter dep-info.
    let no_host_c = controller || agent;
    let no_mic = std::env::var_os("CARGO_FEATURE_TEST_NO_MIC").is_some() || no_host_c;
    let keep_metal = !agent;
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("macos") => {
            if !no_host_c {
                let output = "src/host/audio/output.c";
                println!("cargo:rerun-if-changed={output}");
                cc::Build::new().file(output).compile("rete_output");
            }
            if !no_mic {
                println!("cargo:rerun-if-changed={mic}/pcm.h");
                println!("cargo:rerun-if-changed={mic}/tap.m");
                cc::Build::new()
                    .std("gnu11")
                    .flag("-fobjc-arc")
                    .flag("-fblocks")
                    .file(format!("{mic}/tap.m"))
                    .compile("rete_mic");
            }
            if !no_host_c {
                // Fallback virtual display helper (see src/host/virtual_display/mac.rs).
                let vd = "src/host/virtual_display/mac.m";
                println!("cargo:rerun-if-changed={vd}");
                cc::Build::new()
                    .std("gnu11")
                    .flag("-fobjc-arc")
                    .flag("-fblocks")
                    .file(vd)
                    .compile("rete_vd");
                // Privacy curtain window over local displays (see src/host/virtual_display/curtain.rs).
                let curtain = "src/host/virtual_display/curtain.m";
                let annotation = "src/host/annotation/macos.m";
                println!("cargo:rerun-if-changed={curtain}");
                println!("cargo:rerun-if-changed={annotation}");
                cc::Build::new()
                    .std("gnu11")
                    .flag("-fobjc-arc")
                    .flag("-fblocks")
                    .file(curtain)
                    .file(annotation)
                    .compile("rete_curtain");
            }
            if keep_metal {
                let video = "src/metal/player.m";
                println!("cargo:rerun-if-changed={video}");
                cc::Build::new()
                    .std("gnu11")
                    .flag("-fobjc-arc")
                    .flag("-fblocks")
                    .file(video)
                    .compile("rete_metal");
            }
            if !no_host_c {
                awdl_helper();
            }
            for framework in [
                "AppKit",
                "AVFAudio",
                "CoreAudio",
                "CoreGraphics",
                "CoreMedia",
                "CoreVideo",
                "Foundation",
                "Metal",
                "MetalPerformanceShaders",
                "QuartzCore",
                "VideoToolbox",
            ] {
                println!("cargo:rustc-link-lib=framework={framework}");
            }
        }
        Ok("linux") => {
            if !no_mic {
                println!("cargo:rerun-if-changed={mic}/pcm.h");
                println!("cargo:rerun-if-changed={mic}/pipewire.c");
                let pw = pkg_config::Config::new()
                    .cargo_metadata(false)
                    .atleast_version("0.3.49")
                    .probe("libpipewire-0.3")
                    .expect("install libpipewire-0.3-dev to build the virtual microphone");
                cc::Build::new()
                    .std("gnu11")
                    .includes(pw.include_paths)
                    .file(format!("{mic}/pipewire.c"))
                    .compile("rete_mic");
                // The archive that references PipeWire must precede it in the ELF linker's input.
                for path in pw.link_paths {
                    println!("cargo:rustc-link-search=native={}", path.display());
                }
                for lib in pw.libs {
                    println!("cargo:rustc-link-lib={lib}");
                }
            }
        }
        _ => {}
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        profile_info_plist_build(profile);
    }
    if let Some(ms) = app_lock_ms {
        if std::env::var("PROFILE").as_deref() == Ok("release") || !tauri_build::is_dev() {
            verify_app_lock_dist(ms, otp_policy);
        }
    }
    tauri_build::build()
}

fn managed_app_lock_build(agent: bool) -> Option<u32> {
    const SETTING: &str = "RETE_APP_LOCK_IDLE_SECONDS";
    const MODE: &str = "RETE_APP_LOCK_MODULE";
    println!("cargo:rustc-check-cfg=cfg(rete_managed_app_lock)");
    println!("cargo:rerun-if-env-changed={SETTING}");
    println!("cargo:rerun-if-env-changed={MODE}");
    let raw = std::env::var_os(SETTING);
    match std::env::var(MODE) {
        Err(std::env::VarError::NotPresent) => {}
        Ok(mode) if mode == "0" => {
            assert!(raw.is_none(), "{MODE}=0 conflicts with {SETTING}");
        }
        Ok(mode) if mode == "1" => {
            assert!(raw.is_some(), "{MODE}=1 requires {SETTING}");
        }
        _ => panic!("{MODE} must be unset, 0, or 1"),
    }
    let raw = raw?;
    let seconds = raw
        .to_str()
        .filter(|value| {
            !value.starts_with('0') && value.bytes().all(|byte| byte.is_ascii_digit())
        })
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|seconds| (1..=86400).contains(seconds));
    let Some(seconds) = seconds else {
        panic!("{SETTING} must be a canonical decimal integer from 1 to 86400");
    };
    assert!(
        !agent && std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos"),
        "{SETTING} requires a macOS full or controller build"
    );

    let source = "src/app_lock.m";
    println!("cargo:rerun-if-changed={source}");
    cc::Build::new()
        .std("gnu11")
        .flag("-fobjc-arc")
        .flag("-fblocks")
        .file(source)
        .compile("rete_app_lock");
    println!("cargo:rustc-link-lib=framework=LocalAuthentication");
    println!("cargo:rustc-cfg=rete_managed_app_lock");
    let ms = seconds * 1_000;
    println!("cargo:rustc-env=RETE_NATIVE_LOCK_MS={ms}");
    Some(ms)
}

fn managed_otp_policy_build(locked: bool) -> Option<&'static str> {
    const MODE: &str = "RETE_OTP_MODULE";
    const REGISTRATION: &str = "RETE_OTP_REGISTRATION";

    println!("cargo:rustc-check-cfg=cfg(rete_managed_otp_policy)");
    for name in [MODE, REGISTRATION] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    let read_setting = |name| match std::env::var(name) {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => panic!("{name} must be valid UTF-8"),
    };
    let mode = read_setting(MODE);
    let registration = read_setting(REGISTRATION);
    let policy = otp_policy::policy(mode.as_deref(), registration.as_deref(), locked)
        .unwrap_or_else(|error| panic!("{error}"));

    if let Some(policy) = policy {
        let full = std::env::var_os("CARGO_FEATURE_PROFILE_FULL").is_some();
        let controller = std::env::var_os("CARGO_FEATURE_PROFILE_CONTROLLER").is_some();
        let agent = std::env::var_os("CARGO_FEATURE_PROFILE_AGENT").is_some();
        assert!(
            (full || controller) && !agent,
            "{MODE} requires profile-full or profile-controller without profile-agent"
        );

        let source = "src/totp_store.m";
        println!("cargo:rerun-if-changed={source}");
        cc::Build::new()
            .std("gnu11")
            .flag("-fobjc-arc")
            .flag("-fobjc-arc-exceptions")
            .file(source)
            .compile("rete_otp_store");
        compile_otp_panel();
        println!("cargo:rustc-link-lib=framework=Security");
        println!("cargo:rustc-cfg=rete_managed_otp_policy");
        println!("cargo:rustc-env=RETE_NATIVE_OTP_POLICY={policy}");
    }
    policy
}

fn compile_otp_panel() {
    for path in ["src/otp_panel.h", "src/otp_panel_form.h"] {
        println!("cargo:rerun-if-changed={path}");
    }
    let mut build = cc::Build::new();
    build.std("gnu11").flag("-fblocks").flag("-fobjc-arc");
    for source in [
        "src/otp_panel.m",
        "src/otp_panel_form.m",
        "src/otp_panel_timeout.m",
    ] {
        println!("cargo:rerun-if-changed={source}");
        build.file(source);
    }
    let work = "src/otp_panel_work.m";
    if std::path::Path::new(work).exists() {
        println!("cargo:rerun-if-changed={work}");
        build.file(work);
    } else {
        println!("cargo:rerun-if-changed=src");
    }
    build.compile("rete_otp_panel");
}

fn verify_app_lock_dist(ms: u32, policy: Option<&str>) {
    const BASE_CONFIG: &str = "tauri.conf.json";
    const MAC_CONFIG: &str = "tauri.macos.conf.json";
    const INDEX: &str = "../dist/index.html";
    const MARKER_NAME: &str = "rete-app-lock-ms";
    for path in [BASE_CONFIG, MAC_CONFIG, INDEX] {
        println!("cargo:rerun-if-changed={path}");
    }

    let base = std::fs::read_to_string(BASE_CONFIG).expect("read base Tauri config for app lock");
    let mac = match std::fs::read_to_string(MAC_CONFIG) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => "{}".into(),
        Err(_) => panic!("read macOS Tauri config for app lock"),
    };
    let overrides = std::env::var("TAURI_CONFIG")
        .unwrap_or_else(|_| panic!("read merged Tauri config for app lock"));
    for (text, required) in [(&base, true), (&mac, false), (&overrides, false)] {
        let config: serde_json::Value =
            serde_json::from_str(text).unwrap_or_else(|_| panic!("invalid Tauri config for app lock"));
        let dist = config.pointer("/build/frontendDist");
        let alias = config.pointer("/build/frontend-dist");
        assert!(
            config.is_object()
                && config.get("build").is_none_or(serde_json::Value::is_object)
                && !(dist.is_some() && alias.is_some())
                && dist.or(alias).map_or(!required, |value| value.as_str() == Some("../dist")),
            "managed app lock packages require Tauri frontendDist ../dist"
        );
    }

    let html = std::fs::read_to_string(INDEX).expect("read ../dist/index.html for app lock");
    let marker = format!(r#"<meta name="{MARKER_NAME}" content="{ms}">"#);
    let matches_head = html
        .split_once("<head>")
        .and_then(|(_, rest)| rest.split_once("</head>"))
        .and_then(|(head, _)| head.split_once(marker.as_str()))
        .is_some_and(|(before, _)| before.rfind("<!--") <= before.rfind("-->"));
    // Count marker names too, so a second differently formatted marker is ambiguous.
    assert!(
        matches_head && html.to_ascii_lowercase().matches(MARKER_NAME).count() == 1,
        "managed app lock requires a matching frontend build marker in ../dist/index.html"
    );
    assert!(
        otp_policy::matches_dist(&html, policy),
        "managed app lock requires matching OTP policy metadata in ../dist/index.html"
    );
}

/// Points the effective Tauri configuration at the profile's macOS Info.plist
/// extension and generates the merged `src-tauri/Info.plist` that
/// tauri-codegen embeds in development builds. Tauri always merges
/// `Info.plist`; that generated file combines the checked-in common keys in
/// `Info.base.plist` with the usage descriptions from `Info.<profile>.plist`
/// so `tauri dev` and `cargo run` keep the profile's permissions too. Release
/// bundles still merge the checked-in base and profile extensions. The Tauri
/// CLI wrapper passes the same `bundle.macOS.infoPlist` value for profile
/// bundle builds and the generated file is gitignored.
fn profile_info_plist_build(profile: &str) {
    use std::path::PathBuf;

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let base = manifest_dir.join("Info.base.plist");
    let generated = manifest_dir.join("Info.plist");
    let profile_name = format!("Info.{profile}.plist");
    let profile_plist = manifest_dir.join(&profile_name);
    println!("cargo:rerun-if-changed={}", base.display());
    println!("cargo:rerun-if-changed={}", profile_plist.display());
    assert!(
        base.is_file(),
        "missing base Info.plist: {}",
        base.display()
    );
    assert!(
        profile_plist.is_file(),
        "missing profile Info.plist: {}",
        profile_plist.display()
    );
    write_merged_dev_info_plist(&base, &profile_plist, &generated, profile);

    let existing = std::env::var("TAURI_CONFIG").ok();
    let mut value: serde_json::Value = match existing
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        Some(text) => serde_json::from_str(text).unwrap_or_else(|error| {
            panic!("invalid TAURI_CONFIG before profile Info.plist merge: {error}")
        }),
        None => serde_json::Value::Object(serde_json::Map::new()),
    };
    let root = value
        .as_object_mut()
        .unwrap_or_else(|| panic!("TAURI_CONFIG must be a JSON object"));
    let bundle = root
        .entry("bundle")
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    let bundle = bundle
        .as_object_mut()
        .unwrap_or_else(|| panic!("TAURI_CONFIG bundle must be a JSON object"));
    let macos = bundle
        .entry("macOS")
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    let macos = macos
        .as_object_mut()
        .unwrap_or_else(|| panic!("TAURI_CONFIG bundle.macOS must be a JSON object"));
    macos.insert(
        "infoPlist".into(),
        serde_json::Value::String(profile_name.clone()),
    );

    let merged = serde_json::to_string(&value).expect("serialize merged Tauri config");
    std::fs::write(out_dir.join("build_identity_tauri.conf.json"), &merged)
        .expect("write effective Tauri identity override");
    std::fs::write(out_dir.join("white_label_tauri.conf.json"), &merged)
        .expect("write effective Tauri configuration override");
    // SAFETY: the build script is single-threaded at this point.
    unsafe {
        std::env::set_var("TAURI_CONFIG", &merged);
    }
    println!("cargo:rustc-env=TAURI_CONFIG={merged}");
}

/// Writes the active profile's merged macOS Info.plist to `src-tauri/Info.plist`.
/// tauri-codegen only reads that fixed path during development embedding and
/// ignores `bundle.macOS.infoPlist`, so the profile extension must be merged
/// here before macro expansion and before the bundler reads the base plist.
fn write_merged_dev_info_plist(
    base_path: &std::path::Path,
    profile_path: &std::path::Path,
    out_path: &std::path::Path,
    profile: &str,
) {
    let base = std::fs::read_to_string(base_path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", base_path.display()));
    let profile_plist = std::fs::read_to_string(profile_path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", profile_path.display()));
    let entries = [plist_dict_inner(&base, base_path), plist_dict_inner(&profile_plist, profile_path)]
        .into_iter()
        .filter(|section| !section.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let merged = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <!-- Generated by build.rs for profile {profile}. Do not edit; change Info.base.plist or Info.{profile}.plist. -->\n\
         <plist version=\"1.0\">\n<dict>\n{entries}\n</dict>\n</plist>\n",
    );
    let temporary = out_path.with_extension(format!("plist.tmp-{}", std::process::id()));
    std::fs::write(&temporary, &merged)
        .unwrap_or_else(|error| panic!("failed to write {}: {error}", temporary.display()));
    if let Err(error) = std::fs::rename(&temporary, out_path) {
        let _ = std::fs::remove_file(&temporary);
        panic!("failed to replace {}: {error}", out_path.display());
    }
}

/// Returns the raw XML inside the top-level `<dict>` element of a plist.
fn plist_dict_inner<'a>(text: &'a str, path: &std::path::Path) -> &'a str {
    let open_start = text
        .find("<dict")
        .unwrap_or_else(|| panic!("{} has no top-level <dict>", path.display()));
    let after_name = open_start + "<dict".len();
    let rest = text[after_name..].trim_start();
    if rest.starts_with("/>") {
        return "";
    }
    let open_end = text[after_name..]
        .find('>')
        .map(|offset| after_name + offset + 1)
        .unwrap_or_else(|| panic!("{} has an unterminated <dict> tag", path.display()));
    let close_start = text[open_end..]
        .rfind("</dict>")
        .map(|offset| open_end + offset)
        .unwrap_or_else(|| panic!("{} has no closing </dict>", path.display()));
    text[open_end..close_start].trim_matches('\n')
}

/// macOS：远程控制时暂停 AWDL 的助手（src/awdl/helper.c）是一个单独的可执行文件，由 launchd 以 root 身份运行。
/// 编译到 OUT_DIR 里，再整个放进 Rete 的可执行文件（`include_bytes!`）：安装时由管理员权限的脚本写到
/// /Library/PrivilegedHelperTools（见 src/awdl/helper.rs），不经过普通用户写得了的临时文件。
/// 编译器和目标架构（交叉编译 Intel 版时是 x86_64）由 cc 按 `--target` 定；连接器给 Apple 芯片的可执行文件自动签上 ad-hoc 签名
fn awdl_helper() {
    let src = "src/awdl/helper.c";
    println!("cargo:rerun-if-changed={src}");
    let out =
        std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR")).join("rete-awdl");
    let compiler = cc::Build::new()
        .std("gnu11")
        .opt_level(2)
        .debug(false)
        .warnings(true)
        .get_compiler();
    let status = compiler
        .to_command()
        .arg(src)
        .arg("-o")
        .arg(&out)
        // 不要调试信息、本地符号：只是一个很小的守护进程
        .args(["-Wl,-dead_strip", "-Wl,-S", "-Wl,-x"])
        .status()
        .expect("run the C compiler for the AWDL helper");
    assert!(status.success(), "compiling {src} failed");
}

/// Loads the checked-in base desktop build identity (`client/build-identity.json`)
/// through the shared strict loader and emits the base Rust constants and Tauri
/// configuration override. Returns the merged `TAURI_CONFIG` value so a
/// white-label setting can be layered on top without losing existing keys.
fn base_identity_build(profile: &str) -> String {
    use rete_entitlement as entitlement;
    use std::path::PathBuf;

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let config_path = manifest_dir
        .parent()
        .expect("client/src-tauri has a client parent")
        .join("build-identity.json");
    println!("cargo:rerun-if-changed={}", config_path.display());

    let config = entitlement::load_build_identity_config(&config_path).unwrap_or_else(|error| {
        panic!(
            "invalid base build identity {}: {error}",
            config_path.display()
        )
    });
    let source = entitlement::render_base_identity_constants(&config, profile)
        .unwrap_or_else(|error| panic!("failed to render base build identity constants: {error}"));
    std::fs::write(out_dir.join("base_identity.rs"), source)
        .expect("write base build identity constants");

    let existing = std::env::var("TAURI_CONFIG").ok();
    let merged = entitlement::merge_base_tauri_config_json(existing.as_deref(), &config)
        .unwrap_or_else(|error| {
            panic!("failed to merge base build identity Tauri config: {error}")
        });
    std::fs::write(out_dir.join("build_identity_tauri.conf.json"), &merged)
        .expect("write effective Tauri identity override");
    // tauri_build::build() below reads TAURI_CONFIG from this process, and
    // rustc-env makes the same merged value visible to generate_context!.
    // SAFETY: the build script is single-threaded at this point.
    unsafe {
        std::env::set_var("TAURI_CONFIG", &merged);
    }
    println!("cargo:rustc-env=TAURI_CONFIG={merged}");
    merged
}

/// Loads the optional white-label build setting through the M4 core loader
/// and emits the build constants and Tauri configuration override on top of
/// the base build identity.
fn white_label_build(base_tauri_config: String) {
    use rete_entitlement::white_label_build as emitter;
    use std::path::{Path, PathBuf};

    println!("cargo:rustc-check-cfg=cfg(rete_white_label)");
    println!("cargo:rerun-if-env-changed=RETE_WHITE_LABEL_CONFIG");
    println!("cargo:rerun-if-env-changed=RETE_WHITE_LABEL_ROOT");

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let repo_root = manifest_dir
        .parent()
        .and_then(Path::parent)
        .unwrap_or(manifest_dir.as_path())
        .to_path_buf();

    let raw_config = env_compat::var("WHITE_LABEL_CONFIG")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());

    let Some(raw_config) = raw_config else {
        let source = emitter::render_rust_constants(None)
            .expect("base white-label constants are always valid");
        std::fs::write(out_dir.join("white_label.rs"), source)
            .expect("write base white-label constants");
        std::fs::write(out_dir.join("white_label_tauri.conf.json"), "{}")
            .expect("write empty Tauri override marker");
        return;
    };

    let config_path = emitter::resolve_build_path(&raw_config, &repo_root);
    let build_root = match env_compat::var("WHITE_LABEL_ROOT")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
    {
        Some(root) => emitter::resolve_build_path(&root, &repo_root),
        None => config_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf(),
    };
    let config = rete_entitlement::load_white_label_config(&config_path)
        .unwrap_or_else(|error| panic!("invalid white-label build setting {}: {error}", config_path.display()));
    emitter::validate_build_assets(&config, &build_root)
        .unwrap_or_else(|error| panic!("invalid white-label branding assets under {}: {error}", build_root.display()));
    let source = emitter::render_rust_constants(Some(&config))
        .unwrap_or_else(|error| panic!("failed to render white-label constants: {error}"));
    std::fs::write(out_dir.join("white_label.rs"), source)
        .expect("write white-label constants");
    // The P-256 updater parses the same embedded setting via include_str!.
    let embedded = std::fs::read(&config_path).unwrap_or_else(|error| {
        panic!("failed to read white-label build setting {}: {error}", config_path.display())
    });
    std::fs::write(out_dir.join("white-label.json"), embedded)
        .expect("write embedded white-label config");
    println!("cargo:rustc-cfg=rete_white_label");

    let existing = std::env::var("TAURI_CONFIG").ok();
    let existing = existing.as_deref().unwrap_or(base_tauri_config.as_str());
    let merged = emitter::merge_tauri_config_json(Some(existing), &config)
        .unwrap_or_else(|error| panic!("failed to merge white-label Tauri config: {error}"));
    std::fs::write(out_dir.join("white_label_tauri.conf.json"), &merged)
        .expect("write white-label Tauri override marker");
    std::fs::write(out_dir.join("build_identity_tauri.conf.json"), &merged)
        .expect("write effective Tauri identity override");
    println!("cargo:rerun-if-changed={}", config_path.display());
    println!(
        "cargo:rerun-if-changed={}",
        build_root.join(&config.icon_asset).display()
    );
    if let Some(logo) = &config.logo_asset {
        println!(
            "cargo:rerun-if-changed={}",
            build_root.join(logo).display()
        );
    }
    // tauri_build::build() below reads TAURI_CONFIG from this process, and
    // rustc-env makes the same merged value visible to generate_context!.
    // SAFETY: the build script is single-threaded at this point.
    unsafe {
        std::env::set_var("TAURI_CONFIG", &merged);
    }
    println!("cargo:rustc-env=TAURI_CONFIG={merged}");
}
