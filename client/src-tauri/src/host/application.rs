//! Window-only host sessions share the encoder and input queue.
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rete_link::host::{Acks, Admitted, Flows, Platform, Request, Senders, Start};
use rete_proto::session::{
    AppWindow, ApplicationState as State, ByeReason, DisplayInfo, HostHello, HostMsg, QualitySettings,
    stricter_short,
};
use anyhow::Result;
use tokio::time::{Interval, MissedTickBehavior};

use super::capture::{
    Source,
    window::{self, Target, Window},
};
use super::gate::DesktopGate;
use super::input::InjectorThread;
use super::pipeline::{self, Pipeline};
use super::{desktop, ending, power, session};

#[path = "application/selection.rs"]
mod selection;
#[path = "application/window_lifecycle.rs"]
mod window_lifecycle;
use selection::{Lookup, Selection};
use window_lifecycle::{RequestOwner, VideoAction, retire, video_action};

struct Selected {
    target: Arc<Target>,
    input: InjectorThread,
    pipeline: Option<Pipeline>,
    info: AppWindow,
    state: State,
    first_seq: u32,
    started: Instant,
}

pub(super) struct Application {
    session_id: u64,
    senders: Senders,
    presence: ending::Slot,
    identity: Option<(Arc<DesktopGate>, IpAddr, Admitted)>,
    flows: Arc<Flows>,
    settings: QualitySettings,
    limit: u16,
    tick: Interval,
    _awake: Option<power::Awake>,
    selection: Selection<(Window, AppWindow), Selected>,
    initial_list: bool,
    locked: bool,
}

impl Application {
    pub(super) fn new(
        session_id: u64,
        senders: Senders,
        presence: ending::Slot,
        identity: (Arc<DesktopGate>, IpAddr, Admitted),
    ) -> Self {
        let mut tick = tokio::time::interval(Duration::from_millis(300));
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        Self {
            session_id,
            senders,
            presence,
            identity: Some(identity),
            flows: Arc::default(),
            settings: QualitySettings::default(),
            limit: 0,
            tick,
            _awake: None,
            selection: Selection::new(),
            initial_list: true,
            locked: false,
        }
    }
    fn quality(&self) -> QualitySettings {
        QualitySettings {
            draw_cursor: false,
            max_short: stricter_short(self.settings.max_short, self.limit),
            ..self.settings
        }
    }

    async fn clear(&mut self) {
        retire(self.selection.invalidate(), |s| {
            s.target.retire();
            s.input.cancel();
        }, |mut s| async move {
            Pipeline::suspend(&mut s.pipeline).await;
        }).await;
        self.limit = 0;
    }

    async fn list(&mut self, state: State) -> Result<()> {
        self.clear().await;
        self.initial_list = false;
        let listed = if state == State::Locked || !desktop::user_desktop() {
            None
        } else {
            Some(tokio::task::spawn_blocking(window::list).await?)
        };
        let choices = selection::checked_catalog(listed, desktop::user_desktop);
        self.locked = choices.is_none();
        let mut windows = Vec::new();
        for (window, mut info) in choices.into_iter().flatten() {
            let offered = self.selection.offer(|id| { info.id = id; (window, info) })
                .ok_or_else(|| anyhow::anyhow!("window id space exhausted"))?;
            windows.push(offered.1.clone());
        }
        self.senders.out.send(&HostMsg::Applications {
            state: if self.locked { State::Locked } else { state },
            windows,
            first_seq: 0,
        })?;
        Ok(())
    }

    fn report(&self) -> Result<()> {
        if let Some(s) = self.selection.active() {
            self.senders.out.send(&HostMsg::Applications {
                state: s.state,
                windows: vec![s.info.clone()],
                first_seq: s.first_seq,
            })?;
        }
        Ok(())
    }

    async fn select(&mut self, id: u32) -> Result<()> {
        let (window, info) = match self.selection.lookup(id, desktop::user_desktop()) {
            Lookup::Current(s) => {
                s.target.activate();
                return self.refresh().await;
            }
            Lookup::Offered(choice) => choice.clone(),
            Lookup::Locked => return self.list(State::Locked).await,
            Lookup::Missing => return self.list(State::Closed).await,
        };
        self.clear().await;
        let target = Target::new(window, id);
        target.activate();
        let state = target.state();
        if !matches!(state, State::Active | State::Inactive | State::Minimized) {
            return self.list(state).await;
        }
        let Some(info) = window.selected(&info, state) else {
            return self.list(State::Closed).await;
        };
        self.selection.select(id, Selected {
            input: InjectorThread::window(target.clone()),
            target,
            pipeline: None,
            info,
            state,
            first_seq: self.flows.get(0).unwrap().next_seq(),
            started: Instant::now(),
        });
        self.report()?;
        self.sync_video().await;
        Ok(())
    }

    async fn sync_video(&mut self) {
        let settings = self.quality();
        let Some(s) = self.selection.active_mut() else { return };
        match video_action(settings.video_paused, s.pipeline.is_some()) {
            VideoAction::Suspend => Pipeline::suspend(&mut s.pipeline).await,
            VideoAction::Update => s.pipeline.as_ref().unwrap().update_settings(settings),
            VideoAction::Start => {
                s.started = Instant::now();
                s.pipeline = Some(Pipeline::start(pipeline::Config {
                    stream: 0,
                    display: Source::Window(s.target.clone()),
                    settings,
                    video: self.senders.video[0].clone(),
                    out: self.senders.out.clone(),
                    flow: self.flows.get(0).unwrap().clone(),
                    cursor: Arc::default(),
                    display_index: 0,
                    watermark: None,
                }));
            }
        }
    }

    async fn refresh(&mut self) -> Result<()> {
        let Some(s) = self.selection.active_mut() else {
            let locked = !desktop::user_desktop();
            if self.initial_list || self.locked != locked {
                self.list(State::Choose).await?;
            }
            return Ok(());
        };
        let state = s.target.state();
        if !matches!(state, State::Active | State::Inactive | State::Minimized) {
            return self.list(state).await;
        }
        if state == State::Minimized || s.pipeline.is_none() {
            s.started = Instant::now();
        } else if !s.target.ready() && s.started.elapsed() > Duration::from_secs(8) {
            return self.list(State::Failed).await;
        }
        let Some(info) = s.target.window.selected(&s.info, state) else {
            return self.list(State::Closed).await;
        };
        if s.state != state || s.info != info {
            if state != State::Active {
                s.input.release_all();
            }
            s.state = state;
            s.info = info;
            self.report()?;
        }
        Ok(())
    }
}

impl Platform for Application {
    type Event = ();
    fn acks(&self) -> Arc<dyn Acks> {
        self.flows.clone()
    }
    async fn start(&mut self, start: Start) -> Result<()> {
        self.settings = start.settings;
        let (hostname, os) = crate::sysinfo::host_identity();
        let codecs = tokio::task::spawn_blocking(super::encoder::available_codecs).await?;
        self.senders.out.send(&HostMsg::Hello(HostHello {
            hostname,
            os,
            version: crate::config::VERSION.into(),
            platform: session::PLATFORM,
            displays: vec![],
            current_display: 0,
            shown: vec![],
            streams: 1,
            codecs,
            touch: false,
            actions: vec![],
        }))?;
        Ok(())
    }
    fn confirmed(&mut self) {
        if let Some((gate, ip, admitted)) = self.identity.take() {
            gate.admitted(self.session_id, ip, &admitted);
            self.presence.confirmed(self.session_id, false);
            self._awake = Some(power::keep_awake());
            self.tick.reset_immediately();
        }
    }
    async fn request(&mut self, req: Request) -> Result<()> {
        let owner = RequestOwner::new(self.identity.is_none(), self.selection.owner());
        if let Some(state) = self.selection.active().map(|s| s.target.state())
            && !matches!(state, State::Active | State::Inactive | State::Minimized)
        {
            self.list(state).await?;
        }
        let current = self.selection.owner();
        let owns = owner.owns(current);
        match req {
            Request::Application(id) if owner.can_choose(current) => match id {
                Some(id) => self.select(id).await?,
                None => self.list(State::Choose).await?,
            },
            Request::ResizeApplication { id, size } if owns => {
                if let Some(s) = self.selection.active().filter(|s| s.target.id == id && s.pipeline.is_some())
                {
                    s.target.resize(size);
                }
            }
            Request::Input(events) if owns => {
                if let Some(s) = self.selection.active_mut() {
                    s.input.handle(events, &[DisplayInfo {
                        index: 0, name: String::new(), x: 0, y: 0,
                        width: s.info.width, height: s.info.height, primary: true,
                    }]);
                }
            }
            Request::Settings(settings) => {
                self.settings = settings;
                self.sync_video().await;
            }
            Request::View(streams) if owns => {
                if let [v] = streams.as_slice()
                    && v.display == 0
                {
                    self.limit = v.max_short;
                    self.sync_video().await;
                }
            }
            Request::Keyframe(req) if owns => {
                if let Some(p) = self.selection.active().and_then(|s| s.pipeline.as_ref())
                    && req.is_none_or(|(stream, _)| stream == 0)
                {
                    p.request_keyframe(req.map(|(_, after)| after));
                }
            }
            Request::ClipboardFiles(offer) => offer.ready(),
            _ => {}
        }
        Ok(())
    }

    async fn next_event(&mut self) {
        self.tick.tick().await;
    }
    async fn event(&mut self, (): ()) -> Result<Option<ByeReason>> {
        if self.identity.is_none() {
            self.refresh().await?;
        }
        Ok(None)
    }

    fn video_stalled(&self) -> bool {
        self.selection.active().is_some() && self.flows.get(0).unwrap().ack_stalled()
    }

    fn revoke_input(&mut self) {
        if let Some(s) = self.selection.active_mut() {
            s.target.retire();
            s.input.cancel();
        }
    }
    async fn stop(mut self) {
        self.clear().await;
    }
}

impl Drop for Application {
    fn drop(&mut self) {
        if let Some(s) = self.selection.active_mut() {
            s.target.retire();
            s.input.cancel();
        }
    }
}
