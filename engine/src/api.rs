//! The HTTP API SchroDrive uses. Every request needs the token SchroDrive made up when it started us.

use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use serde::Deserialize;
use serde_json::json;

use crate::{manager::{AddRequest, Manager, TrackerRules, TrackerView, View, parse_hash}, rules::SeedRule};

type M = State<Arc<Manager>>;

struct Failure(anyhow::Error);
impl<E: Into<anyhow::Error>> From<E> for Failure {
    fn from(e: E) -> Self {
        Self(e.into())
    }
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let msg = format!("{:#}", self.0);
        let code = if msg == "no such torrent" { StatusCode::NOT_FOUND } else { StatusCode::BAD_REQUEST };
        (code, Json(json!({ "error": msg }))).into_response()
    }
}
type Res<T> = Result<Json<T>, Failure>;

pub fn router(m: Arc<Manager>, token: String) -> Router {
    let token: Arc<str> = format!("Bearer {token}").into();
    Router::new()
        .route("/status", get(|State(m): M| async move { Json(m.status()) }))
        .route("/torrents", get(list).post(add))
        .route("/torrents/{hash}", delete(remove))
        .route("/torrents/{hash}/pause", post(|State(m): M, Path(h): Path<String>| paused(m, h, true)))
        .route("/torrents/{hash}/resume", post(|State(m): M, Path(h): Path<String>| paused(m, h, false)))
        .route("/torrents/{hash}/rule", put(rule))
        .route("/trackers", get(|State(m): M| async move { Json::<Vec<TrackerView>>(m.trackers().await) }))
        .route("/trackers/{host}", put(tracker))
        .route("/limits", put(limits))
        .route("/tunnel/check", post(|State(m): M| async move { Res::Ok(Json(m.check_tunnel().await?)) }))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            let ok = req.headers().get("authorization").is_some_and(|v| v.as_bytes() == token.as_bytes());
            async move { if ok { next.run(req).await } else { StatusCode::UNAUTHORIZED.into_response() } }
        }))
        .with_state(m)
}

async fn list(State(m): M) -> Json<Vec<View>> {
    Json(m.list().await)
}

async fn add(State(m): M, Json(r): Json<AddRequest>) -> Res<serde_json::Value> {
    Ok(Json(json!({ "hash": m.add(r).await? })))
}

#[derive(Deserialize)]
struct RemoveQuery {
    #[serde(default)]
    files: bool,
    /// Keep seeding one that still owes its tracker, and remove it after.
    #[serde(default)]
    keep_owing: bool,
}

async fn remove(State(m): M, Path(h): Path<String>, Query(q): Query<RemoveQuery>) -> Res<serde_json::Value> {
    let removed = m.remove(&parse_hash(&h)?, q.files, q.keep_owing).await?;
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

async fn paused(m: Arc<Manager>, h: String, paused: bool) -> Res<serde_json::Value> {
    m.set_paused(&parse_hash(&h)?, paused).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn rule(State(m): M, Path(h): Path<String>, Json(r): Json<Option<SeedRule>>) -> Res<serde_json::Value> {
    m.set_rule(&parse_hash(&h)?, r).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn tracker(State(m): M, Path(h): Path<String>, Json(r): Json<TrackerRules>) -> Res<Vec<TrackerView>> {
    m.set_tracker(&h, &r).await?;
    Ok(Json(m.trackers().await))
}

#[derive(Deserialize)]
struct LimitsRequest {
    down_kbps: Option<f64>,
    up_kbps: Option<f64>,
}

async fn limits(State(m): M, Json(l): Json<LimitsRequest>) -> Json<serde_json::Value> {
    m.set_limits(l.down_kbps, l.up_kbps);
    Json(m.status())
}
