use std::sync::Arc;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::http::header::CACHE_CONTROL;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};

use super::PrivateOrigin;
use crate::http::Conn;

impl PrivateOrigin {
    pub fn protect(self, router: Router) -> Router {
        router.layer(middleware::from_fn_with_state(Arc::new(self), check))
    }
}

async fn check(State(origin): State<Arc<PrivateOrigin>>, req: Request, next: Next) -> Response {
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

    next.run(req).await
}
