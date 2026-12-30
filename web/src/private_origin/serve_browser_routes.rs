use std::{net::SocketAddr, sync::Arc};

use axum::{
    Router,
    extract::{ConnectInfo, Request, State, ws::WebSocketUpgrade},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::get,
};

use super::{Fixture, Mode, PrivateOrigin};
use crate::private_origin::serve::{ServeConnection, ServePolicy};

pub(super) fn router(fixture: Fixture) -> Router {
    let origin = PrivateOrigin::parse(&fixture.origin).unwrap();
    let fixture = Arc::new(fixture);
    let routes = Router::new()
        .route(
            "/",
            get(|| async { Html("<!doctype html><title>Private viewer fixture</title>") }),
        )
        .route("/ws", get(upgrade))
        .with_state(fixture.clone());
    let direct = matches!(fixture.mode, Mode::Direct);
    let admit = middleware::from_fn_with_state(fixture, admit);
    if direct {
        origin.protect(routes.route_layer(admit))
    } else {
        origin.protect(routes).route_layer(admit)
    }
}

async fn admit(
    State(fixture): State<Arc<Fixture>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let mut cookies = request.headers().get_all(header::COOKIE).iter();
    let authenticated = cookies.next().and_then(|value| value.to_str().ok())
        == Some(fixture.credential.as_str())
        && cookies.next().is_none();
    if !authenticated {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !matches!(fixture.mode, Mode::Direct) {
        let origin = PrivateOrigin::parse(&fixture.origin).unwrap();
        let policy = fixture.policy(&origin);
        // The fixture origin is initialized from listener.local_addr().
        let connection = fixture
            .origin
            .strip_prefix("https://")
            .and_then(|bound| bound.parse().ok())
            .map(|local| ServeConnection { local, peer });
        if ServePolicy::check(
            Some(&policy),
            Some(fixture.entry(peer)),
            connection,
            &request,
        )
        .is_err()
        {
            return (StatusCode::FORBIDDEN, [(header::CACHE_CONTROL, "no-store")]).into_response();
        }
    }
    next.run(request).await
}

async fn upgrade(
    State(fixture): State<Arc<Fixture>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    ws: WebSocketUpgrade,
    request: Request,
) -> Response {
    let (parts, _) = request.into_parts();
    fixture.upgrade(peer, axum::http::Request::from_parts(parts, ()), ws)
}
