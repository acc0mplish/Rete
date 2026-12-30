use super::{
    ERROR_SERVICE_DOES_NOT_EXIST, HSTRING, OpenServiceW, SC_MANAGER_CONNECT, SERVICE_NAME,
    SERVICE_QUERY_CONFIG, Sc, State, open_scm, service_exe, state, user,
};
use std::path::Path;

type Readiness = (&'static str, &'static str);

enum Installation {
    NoService { user_installed: bool },
    Unverified,
    MatchingService(State),
}

pub(crate) fn read() -> Readiness {
    classify(observe_installation())
}

fn observe_installation() -> Installation {
    let Ok(current_exe) = std::env::current_exe() else {
        return Installation::Unverified;
    };
    let Ok(scm) = open_scm(SC_MANAGER_CONNECT) else {
        return Installation::Unverified;
    };
    // Require definite absence before looking for a per-user installation.
    // The normal app's config probe also treats pending deletion as absence.
    let service =
        match unsafe { OpenServiceW(scm.0, &HSTRING::from(SERVICE_NAME), SERVICE_QUERY_CONFIG) } {
            Ok(handle) => Sc(handle),
            Err(error) if error.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => {
                return Installation::NoService {
                    user_installed: matches!(
                        user::recorded(),
                        Ok(Some(path)) if matches_exe(&path, &current_exe)
                    ),
                };
            }
            Err(_) => return Installation::Unverified,
        };
    let Ok(registered_exe) = service_exe(&service) else {
        return Installation::Unverified;
    };
    if !matches_exe(&registered_exe, &current_exe) {
        return Installation::Unverified;
    }
    // Keep the config handle alive through the status query so SCM cannot
    // delete and recreate the service under the same name between queries.
    Installation::MatchingService(state())
}

// Compare raw spellings. Path equality normalizes some aliases, and even
// probing a drive letter could contact a mapped share.
fn matches_exe(registered: &Path, current: &Path) -> bool {
    let Some(path) = current.to_str() else {
        return false;
    };
    if registered.to_str() != Some(path)
        || !matches!(path.as_bytes(), [drive, b':', b'\\', ..] if drive.is_ascii_alphabetic())
    {
        return false;
    }
    let tail = &path[3..];
    tail.split('\\').all(regular_component)
        && tail.rsplit('\\').next().is_some_and(|name| {
            name.rsplit_once('.')
                .is_some_and(|(stem, ext)| !stem.is_empty() && ext.eq_ignore_ascii_case("exe"))
        })
}

fn regular_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['/', ':', '*', '?', '"', '<', '>', '|', '~', '%', '\u{fffd}'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let stem = name.split_once('.').map_or(name, |(base, _)| base);
    let stem = stem.trim_end().to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) && !["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(*prefix).is_some_and(|suffix| {
            let mut chars = suffix.chars();
            matches!(chars.next(), Some('0'..='9' | '¹' | '²' | '³')) && chars.next().is_none()
        })
    })
}

fn classify(installation: Installation) -> Readiness {
    match installation {
        Installation::MatchingService(state) => (
            "system",
            match state {
                State::Running => "running",
                State::Stopped => "stopped",
                State::Unknown | State::Missing | State::Starting | State::Stopping => "unknown",
            },
        ),
        Installation::NoService {
            user_installed: true,
        } => ("user", "not-applicable"),
        Installation::NoService {
            user_installed: false,
        }
        | Installation::Unverified => ("unknown", "unknown"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_exact_executable_spelling() {
        let current = Path::new(r"C:\Program Files\Rete\rete.exe");
        assert!(matches_exe(current, current));
        for other in [
            r"D:\Program Files\Rete\rete.exe",
            r"C:\Program Files\rete\rete.exe",
            r"C:\Program Files\Rete\other.exe",
            r"C:\PROGRA~1\Rete\rete.exe",
        ] {
            assert!(!matches_exe(Path::new(other), current));
        }
    }

    #[test]
    fn rejects_ambiguous_paths_even_when_identical() {
        for raw in [
            r"\\host\share\rete.exe",
            r"\\?\C:\rete.exe",
            r"\\.\C:\rete.exe",
            r"\??\C:\rete.exe",
            r"rete.exe",
            r"C:rete.exe",
            r"1:\rete.exe",
            r"C:/rete.exe",
            r"C:\.\rete.exe",
            r"C:\dir\..\rete.exe",
            r"C:\\rete.exe",
            r"C:\dir.\rete.exe",
            r"C:\dir \rete.exe",
            r"C:\PROGRA~1\rete.exe",
            r"C:\%TEMP%\rete.exe",
            r"C:\nul .exe",
            r"C:\com¹.txt\rete.exe",
            r"C:\file:rete.exe",
            r"C:\rete.dll",
            r"C:\rete.exe\",
            "C:\\rete\0.exe",
        ] {
            let path = Path::new(raw);
            assert!(!matches_exe(path, path), "{raw:?}");
        }
    }

    #[test]
    fn matching_service_only_reports_stable_state() {
        for (state, expected) in [
            (State::Running, "running"),
            (State::Stopped, "stopped"),
            (State::Starting, "unknown"),
            (State::Stopping, "unknown"),
            (State::Unknown, "unknown"),
            (State::Missing, "unknown"),
        ] {
            assert_eq!(
                classify(Installation::MatchingService(state)),
                ("system", expected)
            );
        }
    }

    #[test]
    fn user_install_requires_confirmed_service_absence_and_record() {
        assert_eq!(
            classify(Installation::NoService {
                user_installed: true,
            }),
            ("user", "not-applicable")
        );
        assert_eq!(
            classify(Installation::NoService {
                user_installed: false,
            }),
            ("unknown", "unknown")
        );
        assert_eq!(classify(Installation::Unverified), ("unknown", "unknown"));
    }
}
