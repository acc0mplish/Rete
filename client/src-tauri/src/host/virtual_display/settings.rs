//! 本机的防窥策略和 Windows 防窥方式。写入配置成功后才更新运行状态。

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::{HUB, publish};
use crate::config::{self, PrivacyPolicy};
use crate::status::{PrivacySettings, StatusHub};

pub(crate) fn current() -> PrivacySettings {
    #[cfg(windows)]
    let image = super::saver::has_image();
    let w = HUB.wants.lock().unwrap();
    PrivacySettings {
        policy: Some(w.policy),
        #[cfg(windows)]
        saver: super::saver::supported().then_some(w.saver),
        #[cfg(windows)]
        saver_usb: super::saver::supported().then_some(w.saver_usb),
        #[cfg(windows)]
        image,
        ..Default::default()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Change {
    Policy(PrivacyPolicy),
    #[cfg(windows)]
    Saver(bool),
    #[cfg(windows)]
    SaverUsb(bool),
    #[cfg(windows)]
    Image(Option<String>),
}

// app_action 会写日志，不能把用户的图片也写进去。
impl std::fmt::Debug for Change {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Policy(policy) => write!(f, "Policy({policy:?})"),
            #[cfg(windows)]
            Self::Saver(on) => write!(f, "Saver({on})"),
            #[cfg(windows)]
            Self::SaverUsb(on) => write!(f, "SaverUsb({on})"),
            #[cfg(windows)]
            Self::Image(data) => write!(f, "Image({})", data.is_some()),
        }
    }
}

pub(crate) fn set(hub: &StatusHub, change: Change) {
    set_with_lifecycle(hub, change, &crate::host::lifecycle::host());
}

/// Applies a privacy settings change with an explicit lifecycle dispatcher.
pub(crate) fn set_with_lifecycle(
    hub: &StatusHub,
    change: Change,
    lifecycle: &crate::host::lifecycle::LifecycleDispatcher,
) {
    // 多个托盘可能同时修改，保存和通知按同一顺序进行。不要拿着管理线程的锁解码或写文件。
    static SAVE: Mutex<()> = Mutex::new(());
    let policy_toggle = {
        let _guard = SAVE.lock().unwrap();
        let Some(mut settings) = hub.borrow().host.privacy_settings else {
            return;
        };
        let previous_policy = settings.policy;
        let result = match change {
            Change::Policy(policy) => config::save_privacy_policy(policy).map(|()| {
                settings.policy = Some(policy);
                let mut w = HUB.wants.lock().unwrap();
                w.set_policy(policy);
                publish(&w);
                w.poke();
            }),
            #[cfg(windows)]
            _ if settings.saver.is_none() || settings.policy == Some(PrivacyPolicy::Disabled) => {
                Err(anyhow::anyhow!("the privacy screen is not available"))
            }
            #[cfg(windows)]
            Change::Saver(on) => config::save_privacy_saver(on).map(|()| {
                settings.saver = Some(on);
                let mut w = HUB.wants.lock().unwrap();
                w.saver = on;
                if !w.privacy(std::time::Instant::now()) {
                    w.failed = None;
                }
                publish(&w);
            }),
            #[cfg(windows)]
            Change::SaverUsb(_) if settings.saver != Some(true) || settings.saver_usb.is_none() => {
                Err(anyhow::anyhow!("select the privacy screen first"))
            }
            #[cfg(windows)]
            Change::SaverUsb(on) => config::save_privacy_saver_usb(on).map(|()| {
                settings.saver_usb = Some(on);
                HUB.wants.lock().unwrap().saver_usb = on;
            }),
            #[cfg(windows)]
            Change::Image(data) => {
                super::saver::set_image(data.as_deref()).map(|()| settings.image = data.is_some())
            }
        };
        let policy_toggle = if result.is_ok() {
            match (previous_policy, settings.policy) {
                (Some(was), Some(now))
                    if (was == PrivacyPolicy::Disabled) != (now == PrivacyPolicy::Disabled) =>
                {
                    Some((
                        now != PrivacyPolicy::Disabled,
                        was != PrivacyPolicy::Disabled,
                    ))
                }
                _ => None,
            }
        } else {
            None
        };
        settings.revision = settings.revision.wrapping_add(1);
        settings.failed = result.is_err();
        if let Err(e) = result {
            tracing::warn!("can't save the privacy settings: {e:#}");
        }
        hub.send_modify(|s| s.host.privacy_settings = Some(settings));
        policy_toggle
    };
    // Dispatch outside SAVE so a hook sink may call settings::set reentrantly.
    if let Some((enabled, previous)) = policy_toggle {
        let _ = lifecycle.dispatch_toggle("display.privacy", enabled, previous);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privacy_policy_toggle_dispatches_display_privacy_hooks_once_per_transition() {
        use std::sync::Arc;

        use airhand_module::manifest::{LifecycleHook, ModuleId};

        let hub = crate::status::new_hub();
        hub.send_modify(|s| {
            s.host.privacy_settings = Some(PrivacySettings {
                policy: Some(PrivacyPolicy::Manual),
                ..Default::default()
            })
        });
        let sink = Arc::new(crate::host::lifecycle::RecordingSink::default());
        let manifests = crate::host::lifecycle::fixture_manifests(&[(
            "display.privacy",
            &[LifecycleHook::OnEnable, LifecycleHook::OnDisable],
        )]);
        let dispatcher = crate::host::lifecycle::LifecycleDispatcher::new(manifests, sink.clone());

        set_with_lifecycle(&hub, Change::Policy(PrivacyPolicy::Disabled), &dispatcher);
        set_with_lifecycle(&hub, Change::Policy(PrivacyPolicy::Disabled), &dispatcher);
        assert_eq!(
            sink.take(),
            vec![airhand_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("display.privacy"),
                hook: LifecycleHook::OnDisable,
            }]
        );

        set_with_lifecycle(&hub, Change::Policy(PrivacyPolicy::Manual), &dispatcher);
        set_with_lifecycle(&hub, Change::Policy(PrivacyPolicy::Automatic), &dispatcher);
        assert_eq!(
            sink.take(),
            vec![airhand_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("display.privacy"),
                hook: LifecycleHook::OnEnable,
            }]
        );
    }

    #[test]
    fn hook_sink_reentering_settings_does_not_deadlock() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, mpsc};
        use std::time::Duration;

        use airhand_module::manifest::LifecycleHook;

        struct ReentrantSink {
            hub: StatusHub,
            reentered: AtomicBool,
        }

        impl crate::host::lifecycle::LifecycleHookSink for ReentrantSink {
            fn invoked(&self, _invocation: &airhand_module::lifecycle::LifecycleHookInvocation) {
                if !self.reentered.swap(true, Ordering::SeqCst) {
                    // Re-enter the settings path while hook dispatch is on the stack.
                    set(&self.hub, Change::Policy(PrivacyPolicy::Disabled));
                }
            }
        }

        let hub = crate::status::new_hub();
        hub.send_modify(|s| {
            s.host.privacy_settings = Some(PrivacySettings {
                policy: Some(PrivacyPolicy::Manual),
                ..Default::default()
            })
        });
        let sink = Arc::new(ReentrantSink {
            hub: hub.clone(),
            reentered: AtomicBool::new(false),
        });
        let manifests = crate::host::lifecycle::fixture_manifests(&[(
            "display.privacy",
            &[LifecycleHook::OnDisable],
        )]);
        let dispatcher = Arc::new(crate::host::lifecycle::LifecycleDispatcher::new(
            manifests,
            sink.clone(),
        ));

        let worker_hub = hub.clone();
        let (done, rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            set_with_lifecycle(
                &worker_hub,
                Change::Policy(PrivacyPolicy::Disabled),
                &dispatcher,
            );
            let _ = done.send(());
        });

        rx.recv_timeout(Duration::from_secs(10))
            .expect("lifecycle sink re-entering settings deadlocked on SAVE");
        worker.join().unwrap();
        assert!(sink.reentered.load(Ordering::SeqCst));
        assert_eq!(
            hub.borrow().host.privacy_settings.as_ref().unwrap().policy,
            Some(PrivacyPolicy::Disabled)
        );
    }

    #[test]
    fn policy_and_legacy_method_settings_use_the_console_format() {
        use serde_json::{from_value, json, to_value};
        let legacy: PrivacySettings = from_value(json!({
            "saver": true, "image": false, "revision": 1, "failed": false
        }))
        .unwrap();
        assert_eq!(legacy.policy, None);
        assert_eq!(legacy.saver, Some(true));
        assert_eq!(legacy.saver_usb, None);
        #[cfg(windows)]
        assert_eq!(
            to_value(Change::SaverUsb(true)).unwrap(),
            json!({"saverUsb": true})
        );
        for (policy, name) in [
            (PrivacyPolicy::Disabled, "disabled"),
            (PrivacyPolicy::Manual, "manual"),
            (PrivacyPolicy::Automatic, "automatic"),
        ] {
            let change = to_value(Change::Policy(policy)).unwrap();
            assert_eq!(change, json!({"policy": name}));
            let action: crate::Action =
                from_value(json!({"cmd": "setPrivacySettings", "change": change})).unwrap();
            assert!(
                matches!(action, crate::Action::SetPrivacySettings { change: Change::Policy(p) } if p == policy)
            );
        }
    }
}
