use std::sync::Arc;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::http::header::CACHE_CONTROL;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};

use super::PrivateOrigin;
use crate::http::Conn;

#[derive(Clone)]
pub(super) struct VerifiedOrigin(Arc<PrivateOrigin>);

impl VerifiedOrigin {
    pub(super) fn as_str(&self) -> &str {
        &self.0.origin
    }
}

impl PrivateOrigin {
    pub fn protect(self, router: Router) -> Router {
        router.layer(middleware::from_fn_with_state(Arc::new(self), check))
    }
}

async fn check(State(origin): State<Arc<PrivateOrigin>>, mut req: Request, next: Next) -> Response {
    let uri = req.uri();
    let path = uri.path();
    let tls = req.extensions().get::<Conn>().is_some_and(|conn| conn.tls);
    if uri.scheme().is_some()
        || uri.authority().is_some()
        || !path.starts_with('/')
        || !origin.permits(tls, path, req.headers())
    {
        return (StatusCode::FORBIDDEN, [(CACHE_CONTROL, "no-store")]).into_response();
    }

    req.extensions_mut().insert(VerifiedOrigin(origin));
    next.run(req).await
}
