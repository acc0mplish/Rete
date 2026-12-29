use std::{collections::HashMap, sync::{Arc, Mutex}, time::Instant};

use axum::{
    Router, body::{Body, Bytes}, extract::{Path, State},
    http::{HeaderMap, StatusCode, header::{AUTHORIZATION, CACHE_CONTROL, COOKIE, SET_COOKIE}},
    response::{IntoResponse, Response}, routing::{get, post},
};
use tokio::{io::AsyncReadExt, net::UnixStream};

use super::{
    browser_session::BrowserSessions,
    organization::{Actor, Tab},
    organization_tests::controller,
    session_grants::Grant,
    socket_fixture::TARGET,
};

type Shared = State<Arc<Mutex<Fixture>>>;

struct View {
    session: String,
    authorization: String,
    tab: Tab,
}

struct Fixture {
    browser: BrowserSessions,
    control: Actor,
    paused: Actor,
    offboarded: Actor,
    views: HashMap<u64, View>,
    grants: HashMap<u64, Grant>,
    // Keep handoff expiry out of the browser scheduling path.
    now: Instant,
}

pub(super) fn router() -> Router {
    let alice = controller("org", "issuer", "alice", "desk");
    let offboarded = controller("other-org", "issuer", "alice", "desk");
    let control = controller("org", "other-issuer", "alice", "desk");
    let mut browser = BrowserSessions::synthetic([
        ("alice", alice.clone()), ("offboarded", offboarded.clone()), ("control", control.clone()),
    ]);
    for device in [&alice, &offboarded, &control] {
        browser.authority.register_controller(device.clone());
    }
    Router::new()
        .route("/", get(|| async { "Synthetic organization browser fixture" }))
        .route("/login/{provider}", post(login))
        .route("/logout", post(logout))
        .route("/account", get(account))
        .route("/personal", get(personal).post(personal_login))
        .route("/role/{event}", post(role))
        .route("/prepare", post(prepare))
        .route("/view/{view}/{grant}", get(redeem))
        .route("/pulse/{view}", post(pulse))
        .route("/counts", get(counts))
        .with_state(Arc::new(Mutex::new(Fixture {
            browser, control: control.actor, paused: alice.actor, offboarded: offboarded.actor,
            views: HashMap::new(), grants: HashMap::new(), now: Instant::now(),
        })))
}

async fn login(State(state): Shared, Path(provider): Path<String>, headers: HeaderMap) -> Response {
    let assertion = match provider.as_str() {
        "alice" => Some("alice"),
        "offboarded" => Some("offboarded"),
        "control" => Some("control"),
        _ => None,
    };
    state.lock().unwrap().browser.login(&headers, assertion)
}

async fn logout(State(state): Shared, headers: HeaderMap) -> Response {
    state.lock().unwrap().browser.logout(&headers)
}

async fn account(State(state): Shared, headers: HeaderMap) -> Response {
    let state = state.lock().unwrap();
    let mut response = match state.browser.account(&headers) {
        Some((actor, key, _)) => format!(
            "{}/{}/{} {}", actor.organization, actor.issuer, actor.subject,
            rete_link::secure::hex(key),
        ).into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    };
    response.headers_mut().insert(CACHE_CONTROL, "no-store".parse().unwrap());
    response
}

async fn personal_login() -> impl IntoResponse {
    (StatusCode::NO_CONTENT, [(SET_COOKIE, "rete_auth=synthetic-personal; Path=/; Secure; HttpOnly; SameSite=Strict")])
}

async fn personal(headers: HeaderMap) -> StatusCode {
    if headers.get_all(COOKIE).iter().filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';')).any(|pair| pair.trim() == "rete_auth=synthetic-personal")
    {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::UNAUTHORIZED
    }
}

async fn role(State(state): Shared, Path(event): Path<String>, headers: HeaderMap) -> StatusCode {
    let mut state = state.lock().unwrap();
    match state.browser.account(&headers) {
        None => return StatusCode::UNAUTHORIZED,
        Some((actor, _, _)) if actor != &state.control => return StatusCode::FORBIDDEN,
        _ => {}
    }
    let actor = match event.as_str() {
        "pause" => state.paused.clone(),
        "offboard" => state.offboarded.clone(),
        _ => return StatusCode::NOT_FOUND,
    };
    state.browser.revoke(&actor);
    StatusCode::NO_CONTENT
}

async fn prepare(State(state): Shared, headers: HeaderMap) -> Result<Response, StatusCode> {
    let mut state = state.lock().unwrap();
    let session = state.browser.session_id(&headers).ok_or(StatusCode::UNAUTHORIZED)?.to_owned();
    let mut secret = [0; 32];
    rustls::crypto::ring::default_provider().secure_random
        .fill(&mut secret).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let credential = rete_link::secure::hex(&secret);
    let authorization = format!("Bearer {credential}");
    let name = state.views.len().to_string();
    let tab = state.browser.open_tab(&headers, &name).expect("validated session");
    let now = state.now;
    let live = state.browser.authority.issue(&tab, TARGET, now).unwrap();
    let pending = state.browser.authority.issue(&tab, TARGET, now).unwrap();
    let body = format!("{} {} {credential}", live.number, pending.number);
    state.views.insert(live.number, View { session, authorization, tab });
    state.grants.insert(live.number, live);
    state.grants.insert(pending.number, pending);
    Ok(([(CACHE_CONTROL, "private, no-store")], body).into_response())
}

impl Fixture {
    fn view(&self, headers: &HeaderMap, number: u64) -> Result<&View, StatusCode> {
        let id = self.browser.session_id(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        let authorization = headers.get_all(AUTHORIZATION);
        let mut values = authorization.iter();
        let proof = values.next().ok_or(StatusCode::FORBIDDEN)?;
        self.views.get(&number).filter(|view| {
            view.session == id && values.next().is_none()
                && proof.as_bytes() == view.authorization.as_bytes()
        }).ok_or(StatusCode::FORBIDDEN)
    }
}

async fn redeem(
    State(state): Shared, Path((view, grant)): Path<(u64, u64)>, headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let mut state = state.lock().unwrap();
    let tab = state.view(&headers, view)?.tab.clone();
    let grant = state.grants.get(&grant).ok_or(StatusCode::FORBIDDEN)?.clone();
    let now = state.now;
    let (stream, peer) = UnixStream::pair().expect("fixture socket pair");
    let authority = &mut state.browser.authority;
    authority.redeem_socket(&grant, &tab, TARGET, now, stream).ok_or(StatusCode::FORBIDDEN)?;
    authority.queue_socket_data(&grant, b"view").expect("initial frame");
    let body = Body::from_stream(futures_util::stream::try_unfold(peer, |mut peer| async move {
        let mut bytes = [0; 256];
        let read = peer.read(&mut bytes).await?;
        Ok::<_, std::io::Error>((read != 0).then(|| (Bytes::copy_from_slice(&bytes[..read]), peer)))
    }));
    Ok(([(CACHE_CONTROL, "no-store")], body).into_response())
}

async fn pulse(
    State(state): Shared, Path(view): Path<u64>, headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    let state = state.lock().unwrap();
    state.view(&headers, view)?;
    let grant = state.grants.get(&view).ok_or(StatusCode::FORBIDDEN)?;
    state.browser.authority.queue_socket_data(grant, b"pulse").ok_or(StatusCode::FORBIDDEN)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn counts(State(state): Shared) -> String {
    let (pending, live) = state.lock().unwrap().browser.authority.counts();
    format!("{pending} {live}")
}
