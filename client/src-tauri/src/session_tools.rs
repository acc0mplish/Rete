//! Local host bridge for session OCR and print tools (#171).
//!
//! OCR executes an explicitly configured local Tesseract binary on the
//! controller machine; no network access or model download is performed.
//! Print hands an approved local PDF to the operating system print spooler.
//! Errors are generic and never echo document or image bytes.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const MAX_EXECUTABLE_BYTES: usize = 4096;
const MAX_ARG_BYTES: usize = 4096;
const MAX_OCR_INPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_OCR_OUTPUT_BYTES: usize = 64 * 1024;
const MAX_PRINT_PDF_BYTES: usize = 8 * 1024 * 1024;
const OCR_TIMEOUT: Duration = Duration::from_secs(10);
const PRINT_TIMEOUT: Duration = Duration::from_secs(30);
static NEXT_PRINT_FILE: AtomicU64 = AtomicU64::new(1);

/// Discovered local Tesseract configuration returned to the webview.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOcrConfig {
    pub executable: String,
    pub language: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_path: Option<String>,
}

fn valid_absolute_path(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_EXECUTABLE_BYTES
        || value.contains('\0')
        || value.contains('\n')
        || value.contains('\r')
    {
        return false;
    }
    let bytes = value.as_bytes();
    let windows_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    if cfg!(windows) {
        windows_drive || value.starts_with("\\\\") || Path::new(value).is_absolute()
    } else {
        value.starts_with('/')
    }
}

fn valid_language(value: &str) -> bool {
    matches!(value, "eng" | "kor" | "kor+eng")
}

fn valid_model_path(value: &str) -> bool {
    valid_absolute_path(value) && Path::new(value).is_dir()
}

/// Validate the exact argument shape produced by the product Tesseract
/// detector: stdin/stdout, optional absolute tessdata dir, language, psm 6.
fn validate_ocr_args(args: &[String]) -> Result<(), String> {
    if args.len() > 16 || args.iter().any(|arg| {
        arg.len() > MAX_ARG_BYTES || arg.contains('\0') || arg.contains('\n') || arg.contains('\r')
    }) {
        return Err("invalid-args".to_owned());
    }
    let mut index = 0;
    if args.get(index).map(String::as_str) != Some("stdin")
        || args.get(index + 1).map(String::as_str) != Some("stdout")
    {
        return Err("invalid-args".to_owned());
    }
    index += 2;
    if args.get(index).map(String::as_str) == Some("--tessdata-dir") {
        let path = args.get(index + 1).ok_or_else(|| "invalid-args".to_owned())?;
        if !valid_model_path(path) {
            return Err("invalid-args".to_owned());
        }
        index += 2;
    }
    if args.get(index).map(String::as_str) != Some("-l") {
        return Err("invalid-args".to_owned());
    }
    let language = args.get(index + 1).ok_or_else(|| "invalid-args".to_owned())?;
    if !valid_language(language) {
        return Err("invalid-args".to_owned());
    }
    index += 2;
    if args.get(index).map(String::as_str) != Some("--psm")
        || args.get(index + 1).map(String::as_str) != Some("6")
        || args.len() != index + 2
    {
        return Err("invalid-args".to_owned());
    }
    Ok(())
}

fn validate_pdf(pdf: &[u8]) -> Result<(), String> {
    if pdf.is_empty() || pdf.len() > MAX_PRINT_PDF_BYTES || !pdf.starts_with(b"%PDF-") {
        return Err("invalid-pdf".to_owned());
    }
    Ok(())
}

fn wait_with_timeout(
    child: &mut std::process::Child,
    timeout: Duration,
) -> Result<std::process::ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("timeout".to_owned());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return Err("failed".to_owned()),
        }
    }
}

fn run_invocation(
    executable: &str,
    args: &[String],
    input: &[u8],
    timeout: Duration,
    output_limit: Option<usize>,
) -> Result<Vec<u8>, String> {
    let mut child = Command::new(executable)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "failed".to_owned())?;
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("failed".to_owned());
    };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("failed".to_owned());
    };
    let input = input.to_vec();
    // Feed stdin and drain stdout concurrently so a child that writes before
    // consuming all input cannot block on a full pipe.
    let writer = std::thread::spawn(move || -> Result<(), String> {
        stdin
            .write_all(&input)
            .and_then(|_| stdin.flush())
            .map_err(|_| "failed".to_owned())
    });
    let reader = std::thread::spawn(move || -> Result<Vec<u8>, String> {
        let mut output = Vec::new();
        let mut buffer = [0u8; 8192];
        loop {
            let read =
                std::io::Read::read(&mut stdout, &mut buffer).map_err(|_| "failed".to_owned())?;
            if read == 0 {
                break;
            }
            if output_limit.is_some_and(|limit| output.len().saturating_add(read) > limit) {
                return Err("failed".to_owned());
            }
            output.extend_from_slice(&buffer[..read]);
        }
        Ok(output)
    });
    let status = wait_with_timeout(&mut child, timeout);
    let write_result = writer.join().unwrap_or_else(|_| Err("failed".to_owned()));
    let read_result = reader.join().unwrap_or_else(|_| Err("failed".to_owned()));
    match status {
        Ok(status) if status.success() => {}
        Ok(_) => return Err("failed".to_owned()),
        Err(error) => return Err(error),
    }
    write_result?;
    read_result
}

fn probe_language(executable: &Path, model_path: Option<&str>) -> Option<String> {
    let mut args = Vec::new();
    if let Some(model_path) = model_path {
        args.push("--tessdata-dir".to_owned());
        args.push(model_path.to_owned());
    }
    args.push("--list-langs".to_owned());
    let output = run_invocation(
        &executable.to_string_lossy(),
        &args,
        &[],
        Duration::from_secs(3),
        Some(MAX_OCR_OUTPUT_BYTES),
    )
    .ok()?;
    let text = String::from_utf8(output).ok()?;
    let mut has_eng = false;
    let mut has_kor = false;
    for line in text.lines().skip(1) {
        match line.trim() {
            "eng" => has_eng = true,
            "kor" => has_kor = true,
            _ => {}
        }
    }
    match (has_eng, has_kor) {
        (true, true) => Some("kor+eng".to_owned()),
        (true, false) => Some("eng".to_owned()),
        (false, true) => Some("kor".to_owned()),
        (false, false) => None,
    }
}

fn tesseract_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path) {
            if directory.as_os_str().is_empty() {
                continue;
            }
            candidates.push(directory.join("tesseract"));
            if cfg!(windows) {
                candidates.push(directory.join("tesseract.exe"));
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/tesseract"));
        candidates.push(PathBuf::from("/usr/local/bin/tesseract"));
    }
    #[cfg(target_os = "linux")]
    {
        candidates.push(PathBuf::from("/usr/bin/tesseract"));
        candidates.push(PathBuf::from("/usr/local/bin/tesseract"));
    }
    candidates
}

fn discover_ocr_config() -> Result<Option<SessionOcrConfig>, String> {
    let model_path = match std::env::var("RETE_TESSERACT_MODEL_DIR") {
        Ok(value) if valid_model_path(&value) => Some(value),
        Ok(_) => return Err("invalid-model-dir".to_owned()),
        Err(_) => None,
    };
    for candidate in tesseract_candidates() {
        let Ok(metadata) = fs::metadata(&candidate) else { continue };
        if !metadata.is_file() {
            continue;
        }
        let Some(executable) = candidate.to_str() else { continue };
        if !valid_absolute_path(executable) {
            continue;
        }
        let Some(language) = probe_language(&candidate, model_path.as_deref()) else { continue };
        return Ok(Some(SessionOcrConfig {
            executable: executable.to_owned(),
            language,
            model_path: model_path.clone(),
        }));
    }
    Ok(None)
}

/// Returns the local Tesseract configuration, or `None` when no usable local
/// engine is installed. Never downloads or probes the network.
#[tauri::command]
pub async fn session_ocr_config() -> Result<Option<SessionOcrConfig>, String> {
    tokio::task::spawn_blocking(discover_ocr_config)
        .await
        .map_err(|_| "ocr-config-failed".to_owned())?
}

fn run_ocr(executable: String, args: Vec<String>, input: Vec<u8>) -> Result<String, String> {
    if !valid_absolute_path(&executable) || !Path::new(&executable).is_file() {
        return Err("invalid-executable".to_owned());
    }
    let name = Path::new(&executable)
        .file_name()
        .and_then(|name| name.to_str());
    if !matches!(name, Some("tesseract") | Some("tesseract.exe")) {
        return Err("invalid-executable".to_owned());
    }
    validate_ocr_args(&args)?;
    if input.is_empty() || input.len() > MAX_OCR_INPUT_BYTES {
        return Err("invalid-input".to_owned());
    }
    let output = run_invocation(
        &executable,
        &args,
        &input,
        OCR_TIMEOUT,
        Some(MAX_OCR_OUTPUT_BYTES),
    )?;
    String::from_utf8(output).map_err(|_| "failed".to_owned())
}

/// Runs one bounded local Tesseract OCR invocation on image bytes from the
/// webview. The executable path and argument shape are validated before spawn.
#[tauri::command]
pub async fn session_ocr_run(
    executable: String,
    args: Vec<String>,
    input: Vec<u8>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || run_ocr(executable, args, input))
        .await
        .map_err(|_| "ocr-failed".to_owned())?
}

fn print_command(path: &Path) -> Command {
    #[cfg(windows)]
    {
        let mut command = Command::new("powershell.exe");
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Process -FilePath $env:RETE_PRINT_FILE -Verb Print",
            ])
            .env("RETE_PRINT_FILE", path);
        command
    }
    #[cfg(not(windows))]
    {
        let mut command = Command::new("lp");
        command.arg(path);
        command
    }
}

fn run_print_pdf(pdf: Vec<u8>) -> Result<(), String> {
    validate_pdf(&pdf)?;
    let sequence = NEXT_PRINT_FILE.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "rete-print-{}-{sequence}.pdf",
        std::process::id()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path).map_err(|_| "print-failed".to_owned())?;
    if file.write_all(&pdf).and_then(|_| file.flush()).is_err() {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err("print-failed".to_owned());
    }
    drop(file);
    let result = (|| {
        let mut child = print_command(&path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "print-unavailable".to_owned())?;
        match wait_with_timeout(&mut child, PRINT_TIMEOUT) {
            Ok(status) if status.success() => Ok(()),
            Ok(_) => Err("print-failed".to_owned()),
            Err(error) if error == "timeout" => Err("print-timeout".to_owned()),
            Err(_) => Err("print-failed".to_owned()),
        }
    })();
    let _ = fs::remove_file(&path);
    result
}

/// Sends one approved local PDF to the operating system print spooler.
#[tauri::command]
pub async fn session_print_pdf(pdf: Vec<u8>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || run_print_pdf(pdf))
        .await
        .map_err(|_| "print-failed".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn validates_expected_tesseract_argument_shapes() {
        assert!(validate_ocr_args(&args(&["stdin", "stdout", "-l", "eng", "--psm", "6"])).is_ok());
        assert!(validate_ocr_args(&args(&["stdin", "stdout", "-l", "kor+eng", "--psm", "6"])).is_ok());
        let directive = std::env::temp_dir();
        let model = directive.to_str().unwrap();
        assert!(validate_ocr_args(&args(&[
            "stdin", "stdout", "--tessdata-dir", model, "-l", "kor", "--psm", "6"
        ]))
        .is_ok());
        assert!(validate_ocr_args(&args(&["stdin", "stdout", "-l", "fra", "--psm", "6"])).is_err());
        assert!(validate_ocr_args(&args(&["--version"])).is_err());
        assert!(
            validate_ocr_args(&args(&["stdin", "stdout", "-l", "eng", "--psm", "6", "--user-words", "x"]))
                .is_err()
        );
        assert!(
            validate_ocr_args(&args(&[
                "stdin", "stdout", "--tessdata-dir", "relative", "-l", "eng", "--psm", "6"
            ]))
            .is_err()
        );
    }

    #[test]
    fn validates_pdf_envelope_and_size() {
        assert!(validate_pdf(b"%PDF-1.7\n").is_ok());
        assert!(validate_pdf(b"").is_err());
        assert!(validate_pdf(b"not a pdf").is_err());
        assert!(validate_pdf(&vec![b'x'; MAX_PRINT_PDF_BYTES + 1]).is_err());
        assert!(validate_pdf(&[b'%'; MAX_PRINT_PDF_BYTES + 1]).is_err());
    }

    #[test]
    fn absolute_path_validation_rejects_relative_and_control_input() {
        assert!(valid_absolute_path("/usr/bin/tesseract"));
        #[cfg(windows)]
        assert!(valid_absolute_path("C:\\Program Files\\Tesseract\\tesseract.exe"));
        #[cfg(not(windows))]
        assert!(!valid_absolute_path("C:\\Program Files\\Tesseract\\tesseract.exe"));
        assert!(!valid_absolute_path("tesseract"));
        assert!(!valid_absolute_path("/usr/bin/\0tesseract"));
        assert!(!valid_absolute_path("/usr/bin/tess\neract"));
    }

    #[cfg(unix)]
    #[test]
    fn runs_tesseract_shape_against_a_local_script_and_bounds_output() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("rete-ocr-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("tesseract");
        fs::write(
            &script,
            "#!/bin/sh\ncat >/dev/null\nprintf 'recognized text\\n'\n",
        )
        .unwrap();
        let mut permissions = fs::metadata(&script).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&script, permissions).unwrap();
        let executable = script.to_str().unwrap().to_owned();
        let output = run_ocr(
            executable.clone(),
            args(&["stdin", "stdout", "-l", "eng", "--psm", "6"]),
            b"image".to_vec(),
        )
        .unwrap();
        assert_eq!(output.trim(), "recognized text");
        assert!(run_ocr(
            script.to_str().unwrap().to_owned(),
            args(&["stdin", "stdout", "-l", "fra", "--psm", "6"]),
            b"image".to_vec(),
        )
        .is_err());
        assert!(run_ocr(
            "/bin/echo".to_owned(),
            args(&["stdin", "stdout", "-l", "eng", "--psm", "6"]),
            b"image".to_vec(),
        )
        .is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn probe_language_reads_listing_and_selects_korean_english() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("rete-ocr-probe-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("probe-tesseract");
        let write = |body: &str| {
            fs::write(&script, format!("#!/bin/sh\n{body}\n")).unwrap();
            let mut permissions = fs::metadata(&script).unwrap().permissions();
            permissions.set_mode(0o700);
            fs::set_permissions(&script, permissions).unwrap();
        };
        write("printf 'List of available languages in /tmp (2):\\neng\\nkor\\n'");
        assert_eq!(probe_language(&script, None).as_deref(), Some("kor+eng"));
        write("printf 'List of available languages in /tmp (1):\\neng\\n'");
        assert_eq!(probe_language(&script, None).as_deref(), Some("eng"));
        write("printf 'List of available languages in /tmp (1):\\nkor\\n'");
        assert_eq!(probe_language(&script, None).as_deref(), Some("kor"));
        write("printf 'List of available languages in /tmp (1):\\nfra\\n'");
        assert_eq!(probe_language(&script, None), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
