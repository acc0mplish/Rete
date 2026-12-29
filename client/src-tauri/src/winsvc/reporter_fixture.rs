use super::{Reporter, Scope};

pub(super) fn observations() -> String {
    use std::fmt::Write;
    let mut rows = String::new();
    let mut service = Reporter::default();
    service.start(Scope::System, 1);
    service.console(10);
    append(&mut rows, Scope::System, &service);
    service.login_changed(10, false);
    service.login_changed(10, true);
    service.console(11);
    append(&mut rows, Scope::System, &service);
    service.stop();
    append(&mut rows, Scope::System, &service);

    let mut tray = Reporter::default();
    tray.start(Scope::User, 2);
    append(&mut rows, Scope::User, &tray);
    tray.stop();
    append(&mut rows, Scope::User, &tray);
    let mut relaunch = Reporter::default();
    relaunch.start(Scope::User, 3);
    append(&mut rows, Scope::User, &relaunch);
    assert!(rows.len() <= 256);

    fn append(rows: &mut String, scope: Scope, state: &Reporter) {
        let scope = match scope {
            Scope::System => "system",
            Scope::User => "user",
        };
        let instance = state.owner.map(|(_, instance)| instance).unwrap_or(0);
        writeln!(rows, "{scope},NATIVE,{instance},{}", state.generation).unwrap();
    }
    rows
}
