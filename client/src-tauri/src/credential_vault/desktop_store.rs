//! Desktop vault settings store: selected provider and per-device bindings.
//!
//! A binding associates one exact saved device (`server` plus six-digit
//! `code`, requiring both host key and resume token to be absent) with one validated provider
//! reference. Only non-secret references and the selected provider are kept
//! in a sibling owner-only JSON file written atomically under a lock; reads
//! validate every record and fail closed. Requests are strict JSON objects
//! and replies are snapshots without references or identifiers. The `test`
//! action needs a Tauri app handle and is dispatched through `desktop_use`.

use std::sync::Mutex;

use serde_json::{Map, Value, json};

#[cfg(test)]
#[path = "snapshot_tests.rs"]
mod snapshot_tests;
#[path = "desktop_store_file.rs"]
mod store_file;
#[cfg(test)]
#[path = "desktop_store_tests.rs"]
mod tests;

use store_file::{
    Entry, MAX_BINDINGS, OFF, State, compiled, compiled_providers, load_state, reference_valid,
    saved_device, valid_provider, valid_target, write_state,
};

const ERR_INVALID: &str = "invalid";
const ERR_UNAVAILABLE: &str = "unavailable";
const ERR_BLOCKED: &str = "blocked";
const ERR_MISSING: &str = "missing";
const ERR_FAILED: &str = "failed";

static LOCK: Mutex<()> = Mutex::new(());

/// Reference-only binding returned to native pairing code.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Binding {
    pub provider: String,
    pub vault_id: Option<String>,
    pub item_id: String,
}

impl std::fmt::Debug for Binding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Binding")
            .field("provider", &self.provider)
            .field("vault_id", &"[redacted]")
            .field("item_id", &"[redacted]")
            .finish()
    }
}

fn audit(provider: &str, action: &str, outcome: &str) {
    if valid_provider(provider) {
        super::desktop_policy::audit(provider, action, outcome);
    }
}

fn snapshot(state: &State) -> Value {
    let providers = compiled_providers();
    let blocked: Vec<&str> = providers
        .iter()
        .copied()
        .filter(|provider| !super::desktop_policy::allowed(provider))
        .collect();
    let selected = if state.selected == OFF || !providers.contains(&state.selected.as_str()) {
        OFF
    } else {
        state.selected.as_str()
    };
    let mut entries: Vec<&Entry> = state
        .entries
        .iter()
        .filter(|entry| compiled(&entry.binding.provider))
        .collect();
    entries.sort_by(|a, b| {
        (a.server.as_str(), a.code.as_str()).cmp(&(b.server.as_str(), b.code.as_str()))
    });
    let bindings: Vec<Value> = entries
        .iter()
        .map(|entry| {
            json!({
                "server": entry.server.as_str(),
                "code": entry.code.as_str(),
                "provider": entry.binding.provider.as_str(),
            })
        })
        .collect();
    json!({
        "selected": selected,
        "providers": providers,
        "blocked": blocked,
        "bindings": bindings,
    })
}

/// Returns the validated binding for an exact saved device when its provider
/// is compiled, selected and allowed by current policy.
pub(crate) fn lookup(server: &str, code: &str) -> Result<Binding, &'static str> {
    if !valid_target(server, code) {
        return Err(ERR_INVALID);
    }
    let _guard = LOCK.lock().map_err(|_| ERR_FAILED)?;
    let state = load_state()?;
    let Some(entry) = state
        .entries
        .iter()
        .find(|entry| entry.server == server && entry.code == code)
    else {
        return Err(ERR_MISSING);
    };
    let provider = entry.binding.provider.as_str();
    if !saved_device(server, code) {
        audit(provider, "lookup", ERR_MISSING);
        return Err(ERR_MISSING);
    }
    if !compiled(provider) || state.selected.as_str() != provider {
        audit(provider, "lookup", ERR_UNAVAILABLE);
        return Err(ERR_UNAVAILABLE);
    }
    if !super::desktop_policy::allowed(provider) {
        audit(provider, "lookup", ERR_BLOCKED);
        return Err(ERR_BLOCKED);
    }
    audit(provider, "lookup", "ok");
    Ok(entry.binding.clone())
}

fn string_field<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, &'static str> {
    object.get(key).and_then(Value::as_str).ok_or(ERR_INVALID)
}

fn strict_keys(object: &Map<String, Value>, allowed: &[&str]) -> Result<(), &'static str> {
    if object.keys().all(|key| allowed.contains(&key.as_str())) {
        Ok(())
    } else {
        Err(ERR_INVALID)
    }
}

/// Applies one explicit IPC request and returns the new snapshot.
pub(crate) fn apply(request: Value) -> Result<Value, &'static str> {
    let object = request.as_object().ok_or(ERR_INVALID)?;
    let action = string_field(object, "action")?;
    match action {
        "status" => {
            strict_keys(object, &["action"])?;
            status_locked()
        }
        "select" => {
            strict_keys(object, &["action", "provider"])?;
            select_locked(string_field(object, "provider")?)
        }
        "bind" => {
            strict_keys(
                object,
                &["action", "server", "code", "provider", "vaultId", "itemId"],
            )?;
            let vault_id = match object.get("vaultId") {
                None | Some(Value::Null) => None,
                Some(Value::String(value)) => Some(value.as_str()),
                Some(_) => return Err(ERR_INVALID),
            };
            bind_locked(
                string_field(object, "server")?,
                string_field(object, "code")?,
                string_field(object, "provider")?,
                vault_id,
                string_field(object, "itemId")?,
            )
        }
        "remove" => {
            strict_keys(object, &["action", "server", "code"])?;
            remove_locked(
                string_field(object, "server")?,
                string_field(object, "code")?,
            )
        }
        "cancel" => {
            strict_keys(object, &["action"])?;
            super::desktop_use::cancel();
            status_locked()
        }
        _ => Err(ERR_INVALID),
    }
}

fn status_locked() -> Result<Value, &'static str> {
    let _guard = LOCK.lock().map_err(|_| ERR_FAILED)?;
    Ok(snapshot(&load_state()?))
}

fn select_locked(provider: &str) -> Result<Value, &'static str> {
    let _guard = LOCK.lock().map_err(|_| ERR_FAILED)?;
    let mut state = load_state()?;
    if provider == OFF {
        state.selected = OFF.to_owned();
    } else {
        if !valid_provider(provider) {
            return Err(ERR_INVALID);
        }
        if !compiled(provider) {
            audit(provider, "select", ERR_UNAVAILABLE);
            return Err(ERR_UNAVAILABLE);
        }
        if !super::desktop_policy::allowed(provider) {
            audit(provider, "select", ERR_BLOCKED);
            return Err(ERR_BLOCKED);
        }
        state.selected = provider.to_owned();
    }
    if let Err(error) = write_state(&state) {
        audit(provider, "select", error);
        return Err(error);
    }
    audit(provider, "select", "ok");
    Ok(snapshot(&state))
}

fn bind_locked(
    server: &str,
    code: &str,
    provider: &str,
    vault_id: Option<&str>,
    item_id: &str,
) -> Result<Value, &'static str> {
    let _guard = LOCK.lock().map_err(|_| ERR_FAILED)?;
    if !valid_provider(provider) {
        return Err(ERR_INVALID);
    }
    if !valid_target(server, code) || !reference_valid(provider, vault_id, item_id) {
        audit(provider, "bind", ERR_INVALID);
        return Err(ERR_INVALID);
    }
    if !compiled(provider) {
        audit(provider, "bind", ERR_UNAVAILABLE);
        return Err(ERR_UNAVAILABLE);
    }
    if !saved_device(server, code) {
        audit(provider, "bind", ERR_MISSING);
        return Err(ERR_MISSING);
    }
    if !super::desktop_policy::allowed(provider) {
        audit(provider, "bind", ERR_BLOCKED);
        return Err(ERR_BLOCKED);
    }
    let mut state = load_state()?;
    let binding = Binding {
        provider: provider.to_owned(),
        vault_id: vault_id.map(str::to_owned),
        item_id: item_id.to_owned(),
    };
    if let Some(entry) = state
        .entries
        .iter_mut()
        .find(|entry| entry.server == server && entry.code == code)
    {
        entry.binding = binding;
    } else {
        if state.entries.len() >= MAX_BINDINGS {
            audit(provider, "bind", ERR_INVALID);
            return Err(ERR_INVALID);
        }
        state.entries.push(Entry {
            server: server.to_owned(),
            code: code.to_owned(),
            binding,
        });
    }
    if let Err(error) = write_state(&state) {
        audit(provider, "bind", error);
        return Err(error);
    }
    audit(provider, "bind", "ok");
    Ok(snapshot(&state))
}

fn remove_locked(server: &str, code: &str) -> Result<Value, &'static str> {
    let _guard = LOCK.lock().map_err(|_| ERR_FAILED)?;
    if !valid_target(server, code) {
        return Err(ERR_INVALID);
    }
    let mut state = load_state()?;
    let Some(index) = state
        .entries
        .iter()
        .position(|entry| entry.server == server && entry.code == code)
    else {
        return Err(ERR_MISSING);
    };
    let removed = state.entries.remove(index);
    if let Err(error) = write_state(&state) {
        audit(&removed.binding.provider, "remove", error);
        return Err(error);
    }
    audit(&removed.binding.provider, "remove", "ok");
    Ok(snapshot(&state))
}
