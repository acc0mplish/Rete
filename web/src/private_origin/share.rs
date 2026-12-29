use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::header::{ALLOW, CONTENT_TYPE};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use qrcodegen::{QrCode, QrCodeEcc};

use super::gate::VerifiedOrigin;
use crate::http::App;

#[cfg(test)]
#[path = "share_tests.rs"]
mod tests;

pub(crate) const PATH: &str = "/api/management/private-entry";

pub(crate) async fn availability(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    if req.uri().path() == PATH
        && (app.auth.is_none() || req.extensions().get::<VerifiedOrigin>().is_none())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(req).await
}

pub(crate) async fn method_not_allowed() -> Response {
    (StatusCode::METHOD_NOT_ALLOWED, [(ALLOW, "GET")]).into_response()
}

pub(crate) async fn entry(req: Request) -> Response {
    let Some(proof) = req.extensions().get::<VerifiedOrigin>() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let origin = proof.as_str();
    let Ok(qr) = QrCode::encode_text(origin, QrCodeEcc::Medium) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let rows: Vec<String> = (0..qr.size())
        .map(|y| {
            (0..qr.size())
                .map(|x| if qr.get_module(x, y) { '1' } else { '0' })
                .collect()
        })
        .collect();
    let body = serde_json::json!({ "origin": origin, "rows": rows });
    ([(CONTENT_TYPE, "application/json")], body.to_string()).into_response()
}
