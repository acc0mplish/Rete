use std::{net::SocketAddr, sync::Arc};

use axum::{
    Router,
    extract::{ConnectInfo, Request, State, ws::WebSocketUpgrade},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::get,
};

use super::{Fixture, PrivateOrigin};

pub(super) fn router(fixture: Fixture) -> Router {
    let origin = PrivateOrigin::parse(&fixture.origin).unwrap();
    let fixture = Arc::new(fixture);
    origin.protect(
        Router::new()
            .route(
                "/",
                get(|| async { Html("<!doctype html><title>Private viewer fixture</title>") }),
            )
            .route("/ws", get(upgrade))
            .route_layer(middleware::from_fn_with_state(fixture.clone(), admit))
            .with_state(fixture),
    )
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
    if !fixture.admits(peer) {
        return StatusCode::FORBIDDEN.into_response();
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
