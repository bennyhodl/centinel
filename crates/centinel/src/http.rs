//! HTTP, derived from the op registry.
//!
//! Like [`crate::mcp`], this module names no individual op. Routes are the registry.
//!
//! | Route | Purpose |
//! |---|---|
//! | `GET /ops` | the registry, with JSON Schema per op |
//! | `POST /ops/{name}` | invoke, JSON in / JSON out |
//! | `POST /ops/{name}/stream` | invoke with SSE progress, then the result |
//! | `POST /mcp` | MCP JSON-RPC over HTTP |
//! | `GET /workspace/classify/plan?source=&resource=&derived_sha=&questions=&model=` | what a classify run over that scope would send, and its cost |
//! | `GET /workspace/jobs` | what every process on this store is working on, and what it just finished |
//! | `GET /workspace/jobs/events` | the same, then every job event as it happens (SSE) |
//! | `POST /workspace/jobs/{id}/stop` | ask a stoppable job to stop at its next item |
//! | `GET /workspace/spend?since=` | every model call since then, by hour and model |
//! | `GET /workspace/prices` | what each model is priced at, and where the price came from |
//! | `/workspace/sources…` | the Sources page: list, define, run; see [`sources`] |
//! | `/workspace/investigations…` | investigate an address and read what it found; see [`investigate`] |
//! | `/workspace/graph…` | the Graph page: sources, the hosts they link to, and how much; see [`graph`] |
//! | `/workspace/rolodex…` | the Rolodex page: the people the corpus names, and every source a name comes up in; see [`rolodex`] |
//! | `GET /workspace/admin/health` | read-only doctor, corpus usage and collection lane diagnostics; see [`health`] |
//! | `GET /workspace/icons/{host}`, `GET /workspace/source-hosts` | the favicon beside each source and host, and the host each source collects from; see [`icons`] |
//!
//! ## Long-running operations
//!
//! Ticket #9 called this the hardest case, and the three surfaces genuinely differ:
//! the CLI prints progress to stderr, MCP waits and returns once, and HTTP offers
//! `/stream`. What does *not* differ is the op — it emits [`Progress`] events and never
//! learns who invoked it.
//!
//! `/stream` holds the connection open rather than returning a job id. That is honest
//! for the spine and wrong for a multi-hour crawl; a durable job store belongs with
//! scheduling (ticket #7), which owns resumability.
//!
//! What a watcher wants from a multi-hour crawl is not its result but its progress, and
//! that is `/workspace/jobs/events`: every long-running op on this store — a scheduled
//! `run`, a classifier run started from the page, a `centinel run` typed in a terminal —
//! is a job in [`centinel_core::jobs`], and the stream opens on a snapshot of all of them
//! before it follows. Another process's jobs reach this board through the store, so Stop
//! reaches them too. SSE rather than a
//! WebSocket because nothing travels the other way: it is plain HTTP through any proxy
//! in front of this one, and `EventSource` reconnects on its own.
//!
//! ## Access control
//!
//! [`crate::identity`] answers who is asking and puts their role on the request;
//! [`crate::access::authorize`], layered on every route but the page's, decides what that
//! role may do. MCP asks the same question per tool.
//!
//! Every write under `/workspace` must also come from this server's own origin. That is one
//! rule, [`crate::access::require_same_origin`], layered on the router: a handler never
//! asks, so a new write route cannot forget to.

use std::convert::Infallible;
use std::sync::Arc;

use anyhow::{Context, Result};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use centinel_core::jobs::JobState;
use centinel_core::op::{self, Cancel, Ctx, Progress};
use centinel_core::workspace::{
    DocumentId, DocumentQuery, ReadQuery, RestoreRequest, Review, ReviewQuery, RunDetailQuery,
    RunQuery, RunRequest, RunScope, Workspace,
};
use futures::stream::Stream;
use serde_json::{Value, json};

include!(concat!(env!("OUT_DIR"), "/web_assets.rs"));

mod graph;
mod health;
mod history;
mod icons;
mod ingest;
mod investigate;
mod maintenance;
mod rolodex;
mod schedules;
mod sources;
mod stages;
mod vectors;

/// Identifies the binary this process runs: the executable's size and modification
/// time. Two `centinel web` invocations from the same build agree on it; a rebuild
/// changes it, so a server left running from before the build is recognised as stale
/// even though its version string still matches.
pub fn build_id() -> &'static str {
    static ID: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let meta = std::env::current_exe().and_then(std::fs::metadata);
        match meta {
            Ok(meta) => {
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                format!("{}-{modified}", meta.len())
            }
            Err(_) => "unknown".to_string(),
        }
    });
    &ID
}

/// A bundle rebuilt by `centinel web --rebuild`, served in place of the embedded one
/// for the life of this process, as `(route, content type, bytes)`. Set once, before
/// the server starts.
static REBUILT: std::sync::OnceLock<Vec<(String, &'static str, Vec<u8>)>> =
    std::sync::OnceLock::new();

/// Serves `files` instead of the embedded bundle. A second call is ignored.
pub fn serve_bundle_from(files: Vec<(String, &'static str, Vec<u8>)>) {
    let _ = REBUILT.set(files);
}

/// The content type and bytes this process serves at `route`: from the rebuilt bundle
/// when there is one, else from the copy embedded at compile time.
fn asset(route: &str) -> Option<(&'static str, &'static [u8])> {
    if let Some(files) = REBUILT.get() {
        return files
            .iter()
            .find(|file| file.0 == route)
            .map(|file| (file.1, file.2.as_slice()));
    }
    WEB_ASSETS
        .iter()
        .find(|asset| asset.0 == route)
        .map(|asset| (asset.1, asset.2))
}

/// The version stamped into the served workspace page by the Start root route.
///
/// The build script refuses a bundle whose stamp differs from the crate, so on a binary
/// built from source this always equals `CARGO_PKG_VERSION`. A release download cannot
/// rebuild the bundle, so [`crate::web::check_bundle`] only checks it, early.
pub fn web_version() -> Option<String> {
    crate::bundle::stamped_version(std::str::from_utf8(asset("/web")?.1).ok()?)
}

/// The tailnet origin `serve --tailscale` published, e.g. `https://host.tailnet.ts.net`.
/// Set once, before the server starts.
static PUBLISHED: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Records the origin this process is published at. A second call is ignored.
pub fn publish_at(origin: String) {
    let _ = PUBLISHED.set(origin);
}

/// Where an agent reaches this server when it is not the address a page was loaded from:
/// `CENTINEL_PUBLIC_URL` when the operator set one, else the tailnet origin.
pub fn public_url() -> Option<String> {
    std::env::var("CENTINEL_PUBLIC_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .or_else(|| PUBLISHED.get().cloned())
}

/// Reserves the public bind address.
pub async fn listen(bind: &str) -> Result<tokio::net::TcpListener> {
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .with_context(|| format!("binding {bind}"))?;
    Ok(listener)
}

/// Serves until `shutdown` resolves, then stops accepting and returns.
///
/// The signal is a parameter rather than a `SIGTERM` handler installed here, because what
/// happens *after* the socket closes is the caller's business: `main` uses the return to
/// cancel an in-flight scheduled run at its next item boundary and let the scheduler write
/// its `interrupted` record. Without a graceful return the process is simply killed, the
/// journal keeps no record of the run that was in flight, and the only evidence is a stale
/// `run.lock` for the next startup to reclaim.
///
/// The listener arrives bound, from [`listen`], because `serve --tailscale` has to know
/// the port before it can publish it, and publishing has to happen before the first
/// request can arrive through it.
pub async fn serve_until(
    ctx: Arc<Ctx>,
    listener: tokio::net::TcpListener,
    config: Option<&str>,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<()> {
    crate::gateway::serve(ctx, listener, config, shutdown).await
}

pub async fn serve_until_with_schedules(
    ctx: Arc<Ctx>,
    listener: tokio::net::TcpListener,
    schedules: Arc<crate::schedule_control::ScheduleControl>,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<()> {
    crate::gateway::serve_with_schedules(ctx, listener, schedules, shutdown).await
}

/// The workspace page and its assets — everything the browser loads before it calls the
/// API.
pub fn page_routes<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/web", get(web_ui))
        .route("/web/", get(web_ui))
        .route("/web/{*path}", get(web_ui))
        .route("/web/assets/{*path}", get(web_asset))
}

#[cfg(test)]
pub(crate) fn router(ctx: Arc<Ctx>) -> Router {
    let path = ctx.store.root().join("test-server.toml");
    std::fs::write(&path, "").expect("temporary server config");
    router_with_schedules(
        ctx,
        crate::schedule_control::ScheduleControl::load(path.to_str(), "disabled by centinel web")
            .expect("valid config"),
    )
}

pub(crate) fn router_with_schedules(
    ctx: Arc<Ctx>,
    schedules: Arc<crate::schedule_control::ScheduleControl>,
) -> Router {
    Router::new()
        .route("/workspace/documents", get(workspace_documents))
        .route("/workspace/counts", get(workspace_counts))
        .route("/workspace/system", get(workspace_system))
        .route("/workspace/document", get(workspace_document))
        .route("/workspace/original", get(workspace_original))
        .route(
            "/workspace/questions",
            get(workspace_questions).put(workspace_save_questions),
        )
        .route("/workspace/presets", get(workspace_presets))
        .route("/workspace/runs", get(workspace_runs).post(workspace_run))
        .route("/workspace/runs/{id}", get(workspace_run_detail))
        .route("/workspace/classify/plan", get(workspace_classify_plan))
        .route("/workspace/restore", post(workspace_restore))
        .route("/workspace/review/queue", get(workspace_review_queue))
        .route("/workspace/review", post(workspace_review))
        .route("/workspace/evaluation", get(workspace_evaluation))
        .route("/workspace/spend", get(workspace_spend))
        .route("/workspace/prices", get(workspace_prices))
        .route("/workspace/jobs", get(workspace_jobs))
        .route("/workspace/jobs/events", get(workspace_job_events))
        .route("/workspace/jobs/{id}/stop", post(workspace_stop_job))
        .merge(investigate::routes())
        .merge(sources::routes())
        .merge(schedules::routes())
        .merge(stages::routes())
        .merge(ingest::routes())
        .merge(icons::routes())
        .merge(graph::routes())
        .merge(rolodex::routes())
        .merge(vectors::routes())
        .merge(history::routes())
        .merge(health::routes())
        .route("/ops", get(list_ops))
        .route("/ops/{name}", post(invoke))
        .route("/ops/{name}/stream", post(invoke_streaming))
        .route("/mcp", post(mcp_over_http))
        .layer(axum::middleware::from_fn(crate::access::authorize))
        .merge(page_routes())
        .layer(axum::Extension(schedules))
        .layer(axum::middleware::from_fn(
            crate::access::require_same_origin,
        ))
        .layer(axum::middleware::from_fn(log_request))
        .with_state(ctx)
}

/// One line per request, once it is answered: what was asked, what came back, how long.
///
/// Every route, including the ones that return a stream — for those the line is written
/// when the headers go out, which is when the request was *answered* even if the body
/// runs for an hour. The query string is kept because on this API it is the question:
/// `/workspace/documents?source=tampa&tag=junk` is a search, and a line without it would
/// say only that someone searched. What an op was asked and how it went is the
/// invocation's own lines, under [`crate::logging::invoke`]; this is the transport's.
async fn log_request(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(str::to_string);
    let started = std::time::Instant::now();

    let response = next.run(req).await;

    let status = response.status().as_u16();
    let ms = started.elapsed().as_millis() as u64;
    let target = match &query {
        Some(q) => format!("{path}?{q}"),
        None => path,
    };
    // A 5xx is this process's fault and is worth seeing without raising the level; a
    // 4xx is the caller's, and the route that refused it has already said why.
    if status >= 500 {
        tracing::error!(status, ms, "{method} {target}");
    } else {
        tracing::info!(status, ms, "{method} {target}");
    }
    response
}

/// The bundled classifier workspace.
///
/// Embedded at build time: no asset directory to ship beside the binary and no build
/// step on the user's machine. Every path under `/web` that is not an asset gets the
/// shell, and the router takes it from there. It talks to the ops API on this origin,
/// so nothing here learns a route by name — the UI calls `/ops/read` and `/ops/search`
/// the same way the CLI does.
///
/// For a signed-in browser the shell carries the account and starts the sidebar's counts
/// in `<head>`, so the page's first paint waits on neither. That copy is this browser's
/// alone and is never stored; the sign-in page's is the same for everyone and goes out as
/// the brotli copy the build made, to a browser that takes it.
async fn web_ui(
    account: Option<axum::Extension<crate::identity::Account>>,
    headers: HeaderMap,
) -> Response {
    use axum::http::header;
    let Some((mime, page)) = asset("/web") else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(axum::Extension(account)) = account {
        let page = String::from_utf8_lossy(page);
        let at = page.find("</head>").unwrap_or(0);
        let account = serde_json::to_string(&account)
            .expect("an account serializes")
            .replace('<', "\\u003c")
            .replace('>', "\\u003e")
            .replace('&', "\\u0026")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        let script = format!(
            "<script>window.__CENTINEL_ACCOUNT__={account};window.__CENTINEL_COUNTS__=fetch(\"/workspace/counts\").then(function(r){{return r.ok?r.json():null}}).catch(function(){{return null}});</script>"
        );
        let page = format!("{}{script}{}", &page[..at], &page[at..]);
        return (
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, "private, no-store"),
            ],
            page,
        )
            .into_response();
    }
    let shared = [
        (header::CACHE_CONTROL, "no-cache"),
        (header::VARY, "accept-encoding"),
    ];
    match brotli_copy("/web/index.html", &headers) {
        Some(packed) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::CONTENT_ENCODING, "br"),
            ],
            shared,
            packed,
        )
            .into_response(),
        None => ([(header::CONTENT_TYPE, mime)], shared, page).into_response(),
    }
}

/// The `.br` copy the build left beside a script, stylesheet or the shell, when the browser
/// takes brotli. Compressed once at the highest quality, so sending it costs nothing.
fn brotli_copy(route: &str, headers: &HeaderMap) -> Option<&'static [u8]> {
    let takes_brotli = headers
        .get(axum::http::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(',')
                .any(|e| e.split(';').next().unwrap_or_default().trim() == "br")
        });
    takes_brotli
        .then(|| asset(&format!("{route}.br")).map(|(_, bytes)| bytes))
        .flatten()
}

/// A script, stylesheet, font or image of the page. Vite names each by a hash of its
/// content, so a name never changes what it holds and a browser keeps it for good: a
/// second visit fetches the shell and nothing else. A script or stylesheet goes out as its
/// `.br` copy under the plain name, so a cache between here and the browser has to key on
/// the encoding.
async fn web_asset(Path(path): Path<String>, headers: HeaderMap) -> Response {
    use axum::http::header;
    let route = format!("/web/assets/{path}");
    let Some((mime, bytes)) = asset(&route) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let kept = [
        (header::CONTENT_TYPE, mime),
        (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
        (header::VARY, "accept-encoding"),
    ];
    match brotli_copy(&route, &headers) {
        Some(packed) => (kept, [(header::CONTENT_ENCODING, "br")], packed).into_response(),
        None => (kept, bytes).into_response(),
    }
}

async fn workspace_documents(
    State(ctx): State<Arc<Ctx>>,
    Query(query): Query<DocumentQuery>,
) -> Response {
    workspace_read(ctx, move |workspace| workspace.documents(query)).await
}

/// Lightweight badge counts for the workspace sidebar: one fast request instead of five
/// page-sized queries on every page load.
async fn workspace_counts(
    State(ctx): State<Arc<Ctx>>,
    axum::Extension(role): axum::Extension<crate::access::Role>,
) -> Response {
    let admin = matches!(role, crate::access::Role::Admin);
    let sources_count = if admin {
        centinel_core::catalog::Sources::new(&ctx.store)
            .list()
            .await
            .map(|list| list.iter().filter(|s| !s.is_removed()).count())
            .unwrap_or(0)
    } else {
        0
    };
    match tokio::task::spawn_blocking(move || Workspace::new(&ctx.store).counts(admin)).await {
        Ok(Ok(counts)) => {
            let body = if admin {
                json!({
                    "documents": counts.documents,
                    "questions": counts.questions,
                    "sources": sources_count,
                    "runs": counts.runs_total,
                    "running_runs": counts.runs_active,
                    "review_band": counts.review_band,
                })
            } else {
                json!({
                    "documents": counts.documents,
                    "questions": counts.questions,
                })
            };
            Json(body).into_response()
        }
        Ok(Err(error)) => workspace_error(error),
        Err(stopped) => workspace_error(anyhow::anyhow!("the read did not finish: {stopped}")),
    }
}

fn etag_matches(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    raw.split(',').any(|part| {
        let trimmed = part.trim().trim_start_matches("W/");
        trimmed == "*" || trimmed == etag
    })
}

/// Parses a single HTTP `Range: bytes=…` header against `total` bytes (RFC 9110).
/// Returns `Ok(Some((start, end_inclusive)))`, `Ok(None)` when absent or syntactically
/// malformed/unsupported (serve 200), or `Err(())` when syntactically valid but
/// unsatisfiable (serve 416).
fn parse_byte_range(headers: &HeaderMap, total: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(raw) = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
    else {
        return Ok(None);
    };
    let Some(spec) = raw.trim().strip_prefix("bytes=") else {
        return Ok(None);
    };
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((start_s, end_s)) = spec.split_once('-') else {
        return Ok(None);
    };
    let (start, end) = if start_s.is_empty() {
        let Ok(suffix) = end_s.parse::<u64>() else {
            return Ok(None);
        };
        if total == 0 || suffix == 0 {
            return Err(());
        }
        (total.saturating_sub(suffix), total - 1)
    } else {
        let Ok(start) = start_s.parse::<u64>() else {
            return Ok(None);
        };
        let end = if end_s.is_empty() {
            if total == 0 || start >= total {
                return Err(());
            }
            total - 1
        } else {
            let Ok(parsed) = end_s.parse::<u64>() else {
                return Ok(None);
            };
            if parsed < start {
                return Ok(None);
            }
            if total == 0 || start >= total {
                return Err(());
            }
            parsed.min(total - 1)
        };
        (start, end)
    };
    Ok(Some((start, end)))
}

async fn workspace_document(
    State(ctx): State<Arc<Ctx>>,
    headers: HeaderMap,
    Query(query): Query<ReadQuery>,
) -> Response {
    use axum::http::header;
    let ws = Workspace::new(&ctx.store);
    // Fast metadata-only 304 path: when `If-None-Match` is sent, verify `(derived_sha,
    // excluded)` in SQLite without reading or hashing the derived text blob on disk.
    if headers.contains_key(header::IF_NONE_MATCH)
        && let Ok(Some((derived_sha, excluded))) = ws.read_etag(&query).await
    {
        let etag = format!("\"{derived_sha}-{}\"", u8::from(excluded));
        if etag_matches(&headers, &etag) {
            return (
                StatusCode::NOT_MODIFIED,
                [
                    (header::ETAG, etag),
                    (
                        header::CACHE_CONTROL,
                        "private, max-age=60, stale-while-revalidate=3600".to_string(),
                    ),
                ],
            )
                .into_response();
        }
    }
    match ws.read(query).await {
        Ok(doc) => {
            let etag = format!("\"{}-{}\"", doc.derived_sha, u8::from(doc.excluded));
            (
                [
                    (header::ETAG, etag),
                    (
                        header::CACHE_CONTROL,
                        "private, max-age=60, stale-while-revalidate=3600".to_string(),
                    ),
                ],
                Json(doc),
            )
                .into_response()
        }
        Err(error) => workspace_error(error),
    }
}

#[derive(serde::Deserialize)]
struct OriginalQuery {
    /// A blob hash, full or short, as the reader holds it.
    blob: String,
    source: Option<String>,
    /// Ask the browser to save the file rather than show it.
    #[serde(default)]
    download: bool,
}

/// A document's original bytes, for the reader to show and to save.
///
/// Streams directly from disk with `ETag`/`304` and HTTP `Range`/`206` support so large
/// PDFs open page 1 immediately without buffering or re-hashing the whole file in memory.
///
/// Collected HTML is another site's page served from this origin, beside the workspace's
/// writes, so nothing served here may run: every response carries a sandbox policy and
/// `nosniff`. A PDF is the one exception, because the browser's own viewer will not open
/// a sandboxed document, and a PDF viewer runs no page script on this origin.
async fn workspace_original(
    State(ctx): State<Arc<Ctx>>,
    headers: HeaderMap,
    Query(query): Query<OriginalQuery>,
) -> Response {
    use axum::body::Body;
    use axum::http::header;
    use centinel_core::content::ContentKind;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    // Require revalidation so a signed-out browser cannot serve cached originals without
    // auth; valid sessions get a 0-byte 304 via the strong blob-SHA ETag.
    const ORIGINAL_CACHE: &str = "private, no-cache";

    // Fast path for full 64-hex blob SHAs that are in `centinel.db`: resolves the URL,
    // kind, and filename in <1ms via `placement_by_blob` and streams bytes from disk.
    let fast_hit = if query.blob.len() == 64 && query.blob.bytes().all(|b| b.is_ascii_hexdigit()) {
        if let Ok(index_path) = ctx.store.require_index() {
            let blob = query.blob.clone();
            let source = query.source.clone();
            tokio::task::spawn_blocking(move || {
                centinel_core::index::Index::open(index_path)
                    .ok()
                    .and_then(|idx| {
                        idx.placement_by_blob(&blob, source.as_deref())
                            .ok()
                            .flatten()
                    })
            })
            .await
            .ok()
            .flatten()
        } else {
            None
        }
    } else {
        None
    };

    if let Some((_, resource, blob_sha, tool)) = fast_hit {
        let etag = format!("\"{blob_sha}\"");
        if etag_matches(&headers, &etag) {
            return (
                StatusCode::NOT_MODIFIED,
                [
                    (header::ETAG, etag),
                    (header::CACHE_CONTROL, ORIGINAL_CACHE.to_string()),
                    (header::ACCEPT_RANGES, "bytes".to_string()),
                ],
            )
                .into_response();
        }
        let sha = match centinel_core::domain::BlobSha::from_hex(&blob_sha) {
            Ok(sha) => sha,
            Err(error) => return workspace_error(error.into()),
        };
        let path = ctx.store.blob_path_of(&sha);
        let mut file = match tokio::fs::File::open(&path).await {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return workspace_error(centinel_core::store::StoreError::BlobNotFound(sha).into());
            }
            Err(error) => return workspace_error(error.into()),
        };
        let total = match file.metadata().await {
            Ok(m) => m.len(),
            Err(error) => return workspace_error(error.into()),
        };

        // Sniff only the first 4 KB to classify kind & filename without reading the whole file.
        let sniff_len = (total as usize).min(centinel_core::content::SNIFF_BYTES);
        let mut head_buf = vec![0u8; sniff_len];
        if sniff_len > 0
            && let Err(error) = file.read_exact(&mut head_buf).await
        {
            return workspace_error(error.into());
        }
        let mut meta = std::collections::BTreeMap::new();
        meta.insert("url".to_string(), resource.clone());
        let mut kind = ContentKind::classify(&meta, &head_buf);
        if kind == ContentKind::Other
            && centinel_core::extract::Reader::named(&tool)
                .map(centinel_core::extract::Reader::reads)
                == Some("spreadsheet")
            && !head_buf.contains(&0)
        {
            kind = ContentKind::Csv;
        }
        let head16 = &head_buf[..head_buf.len().min(16)];
        let filename = centinel_core::materialize::relative_path(&resource, kind, head16)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "document".into());
        let content_type = ContentKind::declared_type_for_path(std::path::Path::new(&filename))
            .map(str::to_string)
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let name: String = filename
            .chars()
            .filter(|c| c.is_ascii_graphic() || *c == ' ')
            .filter(|c| *c != '"' && *c != '\\')
            .collect();
        let disposition = format!(
            "{}; filename=\"{name}\"",
            if query.download {
                "attachment"
            } else {
                "inline"
            }
        );

        let range = match parse_byte_range(&headers, total) {
            Ok(r) => r,
            Err(()) => {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                )
                    .into_response();
            }
        };
        let (status, start, len) = match range {
            Some((s, e)) => (StatusCode::PARTIAL_CONTENT, s, e - s + 1),
            None => (StatusCode::OK, 0, total),
        };
        if let Err(error) = file.seek(std::io::SeekFrom::Start(start)).await {
            return workspace_error(error.into());
        }
        let stream = async_stream::stream! {
            let mut remaining = len;
            let mut buf = vec![0u8; 64 * 1024];
            while remaining > 0 {
                let to_read = (remaining as usize).min(buf.len());
                match file.read(&mut buf[..to_read]).await {
                    Ok(0) => break,
                    Ok(n) => {
                        remaining -= n as u64;
                        yield Ok::<axum::body::Bytes, std::io::Error>(
                            axum::body::Bytes::copy_from_slice(&buf[..n]),
                        );
                    }
                    Err(e) => {
                        yield Err(e);
                        break;
                    }
                }
            }
        };
        let mut response = (status, Body::from_stream(stream)).into_response();
        let h = response.headers_mut();
        if let Ok(v) = content_type.parse() {
            h.insert(header::CONTENT_TYPE, v);
        }
        if let Ok(v) = disposition.parse() {
            h.insert(header::CONTENT_DISPOSITION, v);
        }
        h.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            axum::http::HeaderValue::from_static("nosniff"),
        );
        h.insert(
            header::CACHE_CONTROL,
            axum::http::HeaderValue::from_static(ORIGINAL_CACHE),
        );
        h.insert(
            header::ACCEPT_RANGES,
            axum::http::HeaderValue::from_static("bytes"),
        );
        if let Ok(v) = etag.parse() {
            h.insert(header::ETAG, v);
        }
        if let Ok(v) = len.to_string().parse() {
            h.insert(header::CONTENT_LENGTH, v);
        }
        if let Some((s, e)) = range
            && let Ok(v) = format!("bytes {s}-{e}/{total}").parse()
        {
            h.insert(header::CONTENT_RANGE, v);
        }
        if kind != ContentKind::Pdf {
            h.insert(
                header::CONTENT_SECURITY_POLICY,
                axum::http::HeaderValue::from_static("sandbox"),
            );
        }
        return response;
    }

    // Slow/short-SHA fallback via `ops::original` (also supports ETag & Range).
    let doc = match centinel_core::ops::original(&ctx, &query.blob, query.source.as_deref()).await {
        Ok(doc) => doc,
        Err(error) => return workspace_error(error),
    };
    let etag = format!("\"{}\"", doc.blob_sha);
    if etag_matches(&headers, &etag) {
        return (
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, etag),
                (header::CACHE_CONTROL, ORIGINAL_CACHE.to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
            ],
        )
            .into_response();
    }
    let content_type = doc
        .media_type
        .or_else(|| {
            ContentKind::declared_type_for_path(std::path::Path::new(&doc.filename))
                .map(str::to_string)
        })
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let name: String = doc
        .filename
        .chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .filter(|c| *c != '"' && *c != '\\')
        .collect();
    let disposition = format!(
        "{}; filename=\"{name}\"",
        if query.download {
            "attachment"
        } else {
            "inline"
        }
    );
    let total = doc.bytes.len() as u64;
    let range = match parse_byte_range(&headers, total) {
        Ok(r) => r,
        Err(()) => {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{total}"))],
            )
                .into_response();
        }
    };
    let (status, payload) = match range {
        Some((s, e)) => (
            StatusCode::PARTIAL_CONTENT,
            doc.bytes[s as usize..=e as usize].to_vec(),
        ),
        None => (StatusCode::OK, doc.bytes),
    };
    let mut response = (
        status,
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_DISPOSITION, disposition),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (header::CACHE_CONTROL, ORIGINAL_CACHE.to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::ETAG, etag),
        ],
        payload,
    )
        .into_response();
    if let Some((s, e)) = range
        && let Ok(v) = format!("bytes {s}-{e}/{total}").parse()
    {
        response.headers_mut().insert(header::CONTENT_RANGE, v);
    }
    if doc.kind != ContentKind::Pdf {
        response.headers_mut().insert(
            header::CONTENT_SECURITY_POLICY,
            axum::http::HeaderValue::from_static("sandbox"),
        );
    }
    response
}

/// The `snapshot` event: the jobs as they stand, or the one job asked for.
fn job_snapshot(all: Vec<JobState>, wanted: Option<&str>) -> Event {
    let jobs: Vec<JobState> = all
        .into_iter()
        .filter(|job| wanted.is_none_or(|id| id == job.id))
        .collect();
    Event::default()
        .event("snapshot")
        .json_data(json!({ "jobs": jobs }))
        .expect("a job snapshot always serializes")
}

async fn workspace_system(State(ctx): State<Arc<Ctx>>) -> Response {
    let root =
        std::fs::canonicalize(ctx.store.root()).unwrap_or_else(|_| ctx.store.root().to_path_buf());
    Json(json!({
        "product": "centinel",
        "api_version": 1,
        "version": env!("CARGO_PKG_VERSION"),
        "web_version": web_version(),
        "build_id": build_id(),
        "store_root": root,
        // Where an agent reaches MCP when this server sits behind another address. Unset,
        // the page offers the address it was loaded from.
        "public_url": public_url(),
    }))
    .into_response()
}

async fn workspace_questions(State(ctx): State<Arc<Ctx>>) -> Response {
    workspace_read(ctx, |workspace| {
        Ok(json!({ "questions": workspace.questions()? }))
    })
    .await
}

async fn workspace_review_queue(
    State(ctx): State<Arc<Ctx>>,
    Query(query): Query<ReviewQuery>,
) -> Response {
    workspace_read(ctx, move |workspace| workspace.review_queue(query)).await
}

/// A person's verdicts on one document. A write: it can restore or exclude the document
/// and it puts tags on it.
async fn workspace_review(State(ctx): State<Arc<Ctx>>, Json(review): Json<Review>) -> Response {
    let workspace = Workspace::new(&ctx.store);
    let report = workspace.review(review);
    workspace_response(match report {
        Ok(report) => workspace.sync_vectors().await.map(|_| report),
        Err(error) => Err(error),
    })
}

async fn workspace_evaluation(State(ctx): State<Arc<Ctx>>) -> Response {
    workspace_read(ctx, |workspace| workspace.evaluation()).await
}

#[derive(serde::Deserialize)]
struct SpendQuery {
    /// RFC 3339. The page asks from the start of its window in the reader's own zone.
    since: String,
}

async fn workspace_spend(State(ctx): State<Arc<Ctx>>, Query(query): Query<SpendQuery>) -> Response {
    let since = match query
        .since
        .parse::<jiff::Timestamp>()
        .with_context(|| format!("`since` is not a timestamp: {}", query.since))
    {
        Ok(since) => since,
        Err(error) => return workspace_error(error),
    };
    match tokio::task::spawn_blocking(move || centinel_core::spend::summary(&ctx.store, since))
        .await
    {
        Ok(result) => workspace_response(result),
        Err(stopped) => workspace_error(anyhow::anyhow!("the read did not finish: {stopped}")),
    }
}

async fn workspace_prices() -> Response {
    Json(json!({ "prices": centinel_core::spend::prices() })).into_response()
}

/// The shipped question groups, for the Add menu. The saved set is seeded from these on
/// first use, so this is what a page offers back rather than what it starts from.
async fn workspace_presets() -> Response {
    Json(json!({ "presets": centinel_core::workspace::presets() })).into_response()
}

async fn workspace_save_questions(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<Value>,
) -> Response {
    let questions =
        match serde_json::from_value(body.get("questions").cloned().unwrap_or(Value::Null)) {
            Ok(questions) => questions,
            Err(error) => return workspace_error(error.into()),
        };
    let workspace = Workspace::new(&ctx.store);
    match workspace.save_questions(questions) {
        Ok(questions) => match workspace.sync_vectors().await {
            Ok(_) => Json(json!({ "questions": questions })).into_response(),
            Err(error) => workspace_error(error),
        },
        Err(error) => workspace_error(error),
    }
}

async fn workspace_runs(State(ctx): State<Arc<Ctx>>, Query(query): Query<RunQuery>) -> Response {
    workspace_read(ctx, move |workspace| workspace.runs(query)).await
}

async fn workspace_run_detail(
    State(ctx): State<Arc<Ctx>>,
    Path(id): Path<String>,
    Query(query): Query<RunDetailQuery>,
) -> Response {
    workspace_read(ctx, move |workspace| workspace.run_detail(&id, query)).await
}

async fn workspace_run(State(ctx): State<Arc<Ctx>>, Json(request): Json<RunRequest>) -> Response {
    // Answer with the run as started, then score it on a task of its own, as a job under
    // the run's id. The browser follows it on the job stream and reads the answers from
    // the run detail; a request held open for a thousand documents sat behind proxies,
    // browser limits, and a person wondering whether anything was happening.
    let prepared = match Workspace::new(&ctx.store).prepare(request) {
        Ok(prepared) => prepared,
        Err(error) => return workspace_error(error),
    };
    let started = prepared.run().clone();
    let job = ctx.jobs.start_as(
        started.id.clone(),
        "classify",
        format!("{} documents · {}", started.document_count, started.model),
    );
    let worker = Arc::clone(&ctx);
    tokio::spawn(async move {
        let id = prepared.run().id.clone();
        let progress = job.watch(Progress::none());
        let result = Workspace::new(&worker.store)
            .execute_with(prepared, &progress, &Cancel::none())
            .await;
        match &result {
            Ok(run) => tracing::info!(
                run = %run.id,
                documents = run.scored,
                errors = run.errors,
                duration_ms = run.duration_ms.unwrap_or_default(),
                "classifier run finished"
            ),
            Err(error) => {
                tracing::warn!(run = %id, error = %format!("{error:#}"), "classifier run failed")
            }
        }
        job.finish(&result);
    });
    (StatusCode::ACCEPTED, Json(started)).into_response()
}

/// What the Classify button is about to send: a scope — the corpus, `source`, or one
/// document by `source`, `resource` and `derived_sha` — or a run to continue; the
/// question ids, comma-separated, empty for every saved one; and the model to price at.
#[derive(serde::Deserialize)]
struct PlanQuery {
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    derived_sha: Option<String>,
    #[serde(default)]
    continue_from: Option<String>,
    #[serde(default)]
    questions: String,
    #[serde(default)]
    model: String,
}

/// The same estimate the command and the run use, so the page never computes its own.
async fn workspace_classify_plan(
    State(ctx): State<Arc<Ctx>>,
    Query(query): Query<PlanQuery>,
) -> Response {
    workspace_read(ctx, move |workspace| {
        let ids: Vec<String> = query
            .questions
            .split(',')
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .collect();
        let questions = centinel_core::workspace::chosen(&workspace.questions()?, &ids)?;
        let document = match (&query.resource, &query.derived_sha) {
            (Some(resource), Some(derived_sha)) => Some(DocumentId {
                source: query.source.clone().unwrap_or_default(),
                resource: resource.clone(),
                derived_sha: derived_sha.clone(),
            }),
            _ => None,
        };
        let scope = RunScope {
            source: match document {
                Some(_) => None,
                None => query.source.clone().filter(|s| !s.trim().is_empty()),
            },
            document,
        };
        workspace.plan(
            Some(&scope),
            query.continue_from.as_deref(),
            &questions,
            &query.model,
        )
    })
    .await
}

#[derive(serde::Deserialize)]
struct JobsQuery {
    /// One job's id. Absent is every job.
    job: Option<String>,
}

/// Every active job, then the recently finished, each with its latest log lines.
async fn workspace_jobs(State(ctx): State<Arc<Ctx>>) -> Response {
    Json(json!({ "jobs": ctx.jobs.snapshot() })).into_response()
}

/// Asks a job to stop. It ends at its next item boundary, where everything so far is
/// durable, and a run so stopped is journaled `interrupted` ([`crate::lane`]). A job that
/// is not running, or was not started as stoppable, is a 404: the page offered a button
/// for a job that is not there to stop.
async fn workspace_stop_job(State(ctx): State<Arc<Ctx>>, Path(id): Path<String>) -> Response {
    match ctx.jobs.stop(&id) {
        true => Json(json!({ "stopped": id })).into_response(),
        false => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("no running job `{id}` can be stopped") })),
        )
            .into_response(),
    }
}

/// A `snapshot` event with the jobs as they stand, then one `job` event per thing that
/// happens to them, for one job when `?job=` names it.
///
/// A subscriber that falls too far behind is sent a fresh snapshot rather than dropped:
/// the events it missed are already folded into the state it is sent, and each carries a
/// `seq` so the client skips any it then sees twice.
async fn workspace_job_events(
    State(ctx): State<Arc<Ctx>>,
    Query(query): Query<JobsQuery>,
) -> Response {
    use tokio::sync::broadcast::error::RecvError;

    let jobs = ctx.jobs.clone();
    let (first, mut rx) = jobs.subscribe();
    let wanted = query.job;
    let stream = async_stream::stream! {
        yield Ok(job_snapshot(first, wanted.as_deref()));
        loop {
            match rx.recv().await {
                Ok(event) => {
                    if wanted.as_deref().is_none_or(|id| id == event.job) {
                        yield Ok(Event::default()
                            .event("job")
                            .json_data(&event)
                            .expect("a job event always serializes"));
                    }
                }
                Err(RecvError::Lagged(_)) => yield Ok(job_snapshot(jobs.snapshot(), wanted.as_deref())),
                Err(RecvError::Closed) => break,
            }
        }
    };

    let mut response =
        Sse::new(Box::pin(stream)
            as std::pin::Pin<
                Box<dyn Stream<Item = Result<Event, Infallible>> + Send>,
            >)
        .keep_alive(KeepAlive::default())
        .into_response();
    // A proxy that buffers responses would hold every event until the stream ends.
    response.headers_mut().insert(
        "x-accel-buffering",
        axum::http::HeaderValue::from_static("no"),
    );
    response
}

async fn workspace_restore(
    State(ctx): State<Arc<Ctx>>,
    Json(request): Json<RestoreRequest>,
) -> Response {
    let workspace = Workspace::new(&ctx.store);
    let report = workspace.restore(request);
    workspace_response(match report {
        Ok(report) => workspace.sync_vectors().await.map(|_| report),
        Err(error) => Err(error),
    })
}

/// Answers with a read of the workspace's index, made on the blocking pool.
///
/// These reads are synchronous SQLite, and a search over a large corpus can run for many
/// seconds. On a request worker it would hold that worker the whole time, and a machine
/// has as many of those as cores: two slow searches on a small server and every other
/// request waits behind them, the job stream and the page's own polls included.
async fn workspace_read<T>(
    ctx: Arc<Ctx>,
    read: impl FnOnce(Workspace<'_>) -> anyhow::Result<T> + Send + 'static,
) -> Response
where
    T: serde::Serialize + Send + 'static,
{
    match tokio::task::spawn_blocking(move || read(Workspace::new(&ctx.store))).await {
        Ok(result) => workspace_response(result),
        Err(stopped) => workspace_error(anyhow::anyhow!("the read did not finish: {stopped}")),
    }
}

fn workspace_response<T: serde::Serialize>(result: anyhow::Result<T>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => workspace_error(error),
    }
}

/// Starts `work` as a stoppable job and answers `202 { "id" }`, the id the page follows on
/// the job stream and hands to `POST /workspace/jobs/{id}/stop`.
///
/// The id is `{kind}-{ns}`, the instant rather than the process's counter, so a result filed
/// under it before a restart is not overwritten by the first job after one. The work is
/// handed the context, its own id, the job's progress and the token Stop trips; how it ended
/// is the job's record, written here once rather than at every route that starts one.
fn spawn_job<T, Fut>(
    ctx: &Arc<Ctx>,
    kind: &str,
    label: impl Into<String>,
    work: impl FnOnce(Arc<Ctx>, String, Progress, Cancel) -> Fut + Send + 'static,
) -> Response
where
    T: Send + 'static,
    Fut: std::future::Future<Output = Result<T>> + Send + 'static,
{
    let (job, cancel) = ctx.jobs.start_stoppable(
        format!("{kind}-{}", jiff::Timestamp::now().as_nanosecond()),
        kind,
        label,
    );
    let id = job.id().to_string();
    let (worker, own_id) = (Arc::clone(ctx), id.clone());
    tokio::spawn(async move {
        let progress = job.watch(Progress::none());
        let result = work(worker, own_id, progress, cancel).await;
        job.finish(&result);
    });
    (StatusCode::ACCEPTED, Json(json!({ "id": id }))).into_response()
}

fn workspace_error(error: anyhow::Error) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": format!("{error:#}") })),
    )
        .into_response()
}

/// Workspace writes can cause paid inference or change corpus usage. A browser must send
/// the same authority in `Origin` and `Host`, which blocks a page on another origin from
/// using the loopback server as its write target. Asked once, by
/// [`crate::access::require_same_origin`].
pub fn same_origin(headers: &HeaderMap) -> bool {
    same_origin_with(headers, PUBLISHED.get().map(String::as_str))
}

/// [`same_origin`] against a given published origin, so the rule is testable without
/// the process-wide one.
fn same_origin_with(headers: &HeaderMap, published: Option<&str>) -> bool {
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok());
    let origin = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    let origin_uri = origin.and_then(|value| value.parse::<Uri>().ok());
    let origin_host = origin_uri
        .as_ref()
        .and_then(|uri| uri.authority().map(|a| a.as_str()));
    let loopback = host
        .and_then(|authority| authority.parse::<axum::http::uri::Authority>().ok())
        .is_some_and(|authority| {
            matches!(
                authority.host(),
                "localhost" | "127.0.0.1" | "[::1]" | "::1"
            )
        });
    if loopback
        && origin_uri.as_ref().and_then(Uri::scheme_str) == Some("http")
        && host.is_some()
        && host == origin_host
    {
        return true;
    }
    // The tailnet address, exactly: an `https` origin Tailscale holds the certificate
    // for, which no other site can present, arriving with the `Host` it forwarded.
    published.is_some_and(|published| {
        origin == Some(published) && host == published.strip_prefix("https://")
    })
}

/// The registry as JSON — the same information the CLI turns into help text and MCP
/// turns into a tool list.
async fn list_ops(axum::Extension(role): axum::Extension<crate::access::Role>) -> Json<Value> {
    let ops: Vec<Value> = op::remote_ops()
        .into_iter()
        .filter(|def| role.allows_op(def.name))
        .map(|def| {
            json!({
                "name": def.name,
                "about": def.about,
                "long_running": def.long_running,
                "mcp": def.mcp,
                "schema": (def.schema)(),
            })
        })
        .collect();
    tracing::debug!(count = ops.len(), "listing ops");
    Json(json!({ "ops": ops }))
}

async fn invoke(
    State(ctx): State<Arc<Ctx>>,
    Path(name): Path<String>,
    axum::Extension(role): axum::Extension<crate::access::Role>,
    body: Option<Json<Value>>,
) -> Response {
    if !role.allows_op(&name) {
        return crate::access::forbidden();
    }
    let Some(def) = remote_op(&name) else {
        return not_found(&name);
    };
    // An absent body is an empty argument set, so zero-arg ops work with `curl -X POST`.
    let args = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));

    // No sink: this route returns once and has nowhere to put progress, so `logging`
    // sends it to the log rather than dropping it. `/stream` below is the route that
    // does have somewhere better.
    match crate::logging::invoke("http", def, ctx, args, None).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => op_error(e),
    }
}

/// Streams progress as SSE, then a terminal `result` or `error` event.
async fn invoke_streaming(
    State(ctx): State<Arc<Ctx>>,
    Path(name): Path<String>,
    axum::Extension(role): axum::Extension<crate::access::Role>,
    body: Option<Json<Value>>,
) -> Response {
    if !role.allows_op(&name) {
        return crate::access::forbidden();
    }
    let Some(def) = remote_op(&name) else {
        return not_found(&name);
    };
    let args = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));

    let (progress, mut rx) = Progress::channel();
    let handle = tokio::spawn(async move {
        crate::logging::invoke("http-stream", def, ctx, args, Some(progress)).await
    });

    let stream = async_stream::stream! {
        while let Some(ev) = rx.recv().await {
            yield Ok(Event::default()
                .event("progress")
                .json_data(&ev)
                .expect("ProgressEvent always serializes"));
        }

        let event = match handle.await {
            Ok(Ok(value)) => Event::default().event("result").json_data(&value),
            Ok(Err(e)) => Event::default()
                .event("error")
                .json_data(json!({ "error": format!("{e:#}") })),
            Err(join) => Event::default()
                .event("error")
                .json_data(json!({ "error": format!("op task panicked: {join}") })),
        };
        yield Ok(event.expect("terminal event always serializes"));
    };

    Sse::new(Box::pin(stream)
        as std::pin::Pin<
            Box<dyn Stream<Item = Result<Event, Infallible>> + Send>,
        >)
    .keep_alive(KeepAlive::default())
    .into_response()
}

/// MCP over HTTP, delegating to the same handler stdio uses.
async fn mcp_over_http(
    State(ctx): State<Arc<Ctx>>,
    axum::Extension(role): axum::Extension<crate::access::Role>,
    Json(req): Json<Value>,
) -> Response {
    // The dispatch itself logs the method; this only records which transport it arrived on.
    tracing::debug!("mcp over http");
    match crate::mcp::handle_as(&ctx, req, role).await {
        Some(resp) => Json(resp).into_response(),
        // A notification: accepted, nothing to say.
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// Resolves an op, refusing everything beyond [`op::Reach::Public`].
///
/// Two kinds are refused here and they fail for different reasons. A `Host` op acts on
/// the machine it runs on — launching a GUI, running a configured command — and remotely
/// those operations belong to the local operator, even after authentication. An `Operator` op
/// *causes collection*, and this server may report on the record but never grow it: the
/// authority to start a crawl comes from the operator's config file, not from a request.
///
/// Either way it is invisible here rather than merely refused.
fn remote_op(name: &str) -> Option<&'static op::OpDef> {
    op::find(name).filter(|d| d.reach.is_remote())
}

fn not_found(name: &str) -> Response {
    // Warn, not debug: over HTTP this is either a typo or a client built against a
    // different build, and both are worth seeing without raising the level.
    tracing::warn!(op = %name, "no such op, or host-local");
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": format!("unknown op `{name}`") })),
    )
        .into_response()
}

/// Op failures are 400, not 500.
///
/// Nearly every failure reachable here is a bad argument or an unreachable upstream —
/// caller-actionable. A genuine internal fault shows up as a panic, which axum already
/// turns into a 500.
fn op_error(e: anyhow::Error) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": format!("{e:#}") })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use centinel_core::store::Store;
    use tower::ServiceExt;

    async fn app() -> (tempfile::TempDir, Router) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        (
            dir,
            router(Arc::new(Ctx::new(store))).layer(axum::Extension(crate::access::Role::Admin)),
        )
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn ops_endpoint_exposes_every_remote_op() {
        let (_d, app) = app().await;
        let resp = app
            .oneshot(Request::get("/ops").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let json = body_json(resp).await;
        let ops = json["ops"].as_array().unwrap();
        assert_eq!(ops.len(), op::remote_ops().len());
        assert!(ops.iter().any(|o| o["name"] == "doctor"));
    }

    /// `Host` ops act on the machine they run on: `open` launches a configured command.
    /// Over HTTP — which has no local operator authority — that is remote command
    /// execution.
    /// `Operator` ops *cause collection*, which over the same surface is an unbounded
    /// crawl against a city's web server, attributed to whoever runs this store.
    ///
    /// Written over the whole registry rather than named ops, so a future non-`Public`
    /// op is covered the day it is added rather than the day someone remembers to.
    #[tokio::test]
    async fn ops_beyond_public_reach_are_neither_listed_nor_invokable() {
        let (_d, app) = app().await;

        let local: Vec<&str> = op::all()
            .into_iter()
            .filter(|d| !d.reach.is_remote())
            .map(|d| d.name)
            .collect();
        assert!(!local.is_empty(), "the guard would pass vacuously");

        let listed = body_json(
            app.clone()
                .oneshot(Request::get("/ops").body(Body::empty()).unwrap())
                .await
                .unwrap(),
        )
        .await;
        for name in &local {
            assert!(
                !listed["ops"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|o| o["name"] == *name),
                "`{name}` must not appear in the remote registry"
            );
        }

        // Not merely hidden — calling one directly must fail too.
        for name in &local {
            let resp = app
                .clone()
                .oneshot(
                    Request::post(format!("/ops/{name}"))
                        .header("content-type", "application/json")
                        .body(Body::from(r#"{"target":"x","with":"sh -c whoami"}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "`{name}` is reachable over HTTP"
            );
        }
    }

    /// A fresh store answers its first question read with the shipped defaults, and the
    /// same defaults are offered as presets to add back after an edit.
    #[tokio::test]
    async fn a_fresh_workspace_has_the_default_questions_and_offers_them_as_presets() {
        let (_d, app) = app().await;
        let questions = body_json(
            app.clone()
                .oneshot(
                    Request::get("/workspace/questions")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        let ids: Vec<&str> = questions["questions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|q| q["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids[0], "page_kind");
        assert!(
            ids.contains(&"record_type") && ids.contains(&"body"),
            "{ids:?}"
        );

        let presets = body_json(
            app.oneshot(
                Request::get("/workspace/presets")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
        )
        .await;
        let groups = presets["presets"].as_array().unwrap();
        assert_eq!(groups[0]["id"], "junk");
        assert_eq!(groups[0]["questions"][0]["id"], "page_kind");
    }

    #[tokio::test]
    async fn invoking_an_op_with_no_body_works() {
        let (_d, app) = app().await;
        let resp = app
            .oneshot(Request::post("/ops/list").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(body_json(resp).await["sources"].is_array());
    }

    #[tokio::test]
    async fn unknown_op_is_404() {
        let (_d, app) = app().await;
        let resp = app
            .oneshot(Request::post("/ops/nope").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    /// A bad argument is the caller's mistake, not a fault. Asked of a `Public` op —
    /// which is now the only kind reachable here at all, so a writing op used as the
    /// example would test the 404 above instead of the 400 this one is about.
    #[tokio::test]
    async fn bad_arguments_are_400_not_500() {
        let (_d, app) = app().await;
        let resp = app
            .oneshot(
                Request::post("/ops/list")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"source":"NOT VALID"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn mcp_over_http_shares_the_stdio_handler() {
        let (_d, app) = app().await;
        let resp = app
            .oneshot(
                Request::post("/mcp")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let json = body_json(resp).await;
        assert_eq!(
            json["result"]["tools"].as_array().unwrap().len(),
            op::mcp_tools().len()
        );
    }

    #[tokio::test]
    async fn web_serves_the_embedded_ui() {
        let (_d, app) = app().await;
        let resp = app
            .clone()
            .oneshot(Request::get("/web").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()["content-type"],
            "text/html; charset=utf-8",
            "the browser has to be told what it received"
        );
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let shell = std::str::from_utf8(&bytes).unwrap();
        assert!(shell.contains("Centinel"), "the embedded document arrived");
        let start = shell
            .find("/web/assets/")
            .expect("the shell loads its assets");
        let end = start + shell[start..].find('"').unwrap();
        let asset = app
            .clone()
            .oneshot(
                Request::get(&shell[start..end])
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(asset.status(), StatusCode::OK, "{}", &shell[start..end]);
        assert_ne!(asset.headers()["content-type"], "text/html; charset=utf-8");
        assert!(
            asset.headers()["cache-control"]
                .to_str()
                .unwrap()
                .contains("immutable"),
            "an asset is named by its content, so a browser keeps it"
        );
        for path in ["/web/", "/web/classifiers", "/web/runs", "/web/review"] {
            assert_eq!(
                app.clone()
                    .oneshot(Request::get(path).body(Body::empty()).unwrap())
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK,
                "SPA route {path}"
            );
        }
    }

    /// The spend page reads what the ledger holds from its window on and every price, and a
    /// window it cannot read is refused with the reason.
    #[tokio::test]
    async fn spend_answers_from_the_ledger_and_refuses_a_bad_window() {
        use centinel_core::spend::{Ledger, Spend, Stage};
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        Ledger::new(&store).record(Spend::new(Stage::Classify, "jev-1.13.0", 1_000, 0));
        let app =
            router(Arc::new(Ctx::new(store))).layer(axum::Extension(crate::access::Role::Admin));

        let resp = app
            .clone()
            .oneshot(
                Request::get("/workspace/spend?since=2000-01-01T00:00:00Z")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let summary = body_json(resp).await;
        assert_eq!(summary["buckets"][0]["model"], "jev-1.13.0");
        assert_eq!(summary["buckets"][0]["provider"], "jev");
        assert_eq!(summary["buckets"][0]["requests"], 1);

        let prices = body_json(
            app.clone()
                .oneshot(
                    Request::get("/workspace/prices")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert!(
            prices["prices"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["model"] == "qwen3-embedding-4b" && p["priced_as"].is_string())
        );

        let resp = app
            .oneshot(
                Request::get("/workspace/spend?since=last-week")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(
            body_json(resp).await["error"]
                .as_str()
                .unwrap()
                .contains("last-week")
        );
    }

    /// The review surfaces read before anything is written: an empty store has an empty
    /// evaluation and no queue, and a review from another origin is refused.
    #[tokio::test]
    async fn review_surfaces_answer_on_an_empty_store_and_refuse_foreign_writes() {
        let (_d, app) = app().await;
        let evaluation = body_json(
            app.clone()
                .oneshot(
                    Request::get("/workspace/evaluation")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(evaluation["reviews"], 0);
        assert!(evaluation["questions"].is_array());

        let resp = app
            .clone()
            .oneshot(
                Request::post("/workspace/review")
                    .header("content-type", "application/json")
                    .header("host", "127.0.0.1:8787")
                    .header("origin", "http://attacker.example")
                    .body(Body::from(
                        r#"{"source":"s","resource":"r","derived_sha":"d","verdicts":{}}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    /// A page opened after a run started is told about it at once: the list names every
    /// job, and the stream opens on the one asked for as it stands — its count and the
    /// page in hand — before anything new happens.
    #[tokio::test]
    async fn the_job_stream_opens_on_the_job_asked_for_as_it_stands() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Arc::new(Ctx::new(Store::open(dir.path()).await.unwrap()));
        let app = router(Arc::clone(&ctx)).layer(axum::Extension(crate::access::Role::Admin));
        let wanted = ctx.jobs.start("run", "schedule");
        let _other = ctx.jobs.start("embed", "schedule");
        wanted.watch(Progress::none()).step_on(
            "0 stored, 0 failed",
            0,
            1005,
            "https://www.tampa.gov/a",
        );

        let listed = body_json(
            app.clone()
                .oneshot(Request::get("/workspace/jobs").body(Body::empty()).unwrap())
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(listed["jobs"].as_array().unwrap().len(), 2);

        let resp = app
            .oneshot(
                Request::get(format!("/workspace/jobs/events?job={}", wanted.id()))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.headers()["content-type"], "text/event-stream");
        let mut body = resp.into_body().into_data_stream();
        let frame = futures::StreamExt::next(&mut body).await.unwrap().unwrap();
        let text = std::str::from_utf8(&frame).unwrap();
        assert!(text.contains("event: snapshot"), "{text}");
        let data: Value =
            serde_json::from_str(text.lines().find_map(|l| l.strip_prefix("data: ")).unwrap())
                .unwrap();
        let jobs = data["jobs"].as_array().unwrap();
        assert_eq!(jobs.len(), 1, "only the job asked for");
        assert_eq!(jobs[0]["id"], wanted.id());
        assert_eq!(jobs[0]["current"], "https://www.tampa.gov/a");
        assert_eq!(jobs[0]["total"], 1005);
    }

    /// Stop reaches the token the op polls, through the job's id, and refuses a job that
    /// cannot be stopped rather than answering as if it had.
    #[tokio::test]
    async fn a_stoppable_job_is_stopped_through_its_route_and_a_plain_one_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Arc::new(Ctx::new(Store::open(dir.path()).await.unwrap()));
        let app = router(Arc::clone(&ctx)).layer(axum::Extension(crate::access::Role::Admin));
        let (job, cancel) = ctx
            .jobs
            .start_stoppable("2026-10-13T00:00:00Z", "run", "tampa");
        let plain = ctx.jobs.start("embed", "schedule");
        let stop = |id: &str| {
            Request::post(format!("/workspace/jobs/{id}/stop"))
                .header("host", "127.0.0.1:8787")
                .header("origin", "http://127.0.0.1:8787")
                .body(Body::empty())
                .unwrap()
        };

        let resp = app.clone().oneshot(stop(plain.id())).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert!(!cancel.is_cancelled());

        let resp = app.clone().oneshot(stop(job.id())).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(cancel.is_cancelled(), "the op's token must trip");

        let foreign = Request::post(format!("/workspace/jobs/{}/stop", job.id()))
            .header("host", "127.0.0.1:8787")
            .header("origin", "http://attacker.example")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.oneshot(foreign).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn workspace_writes_require_same_loopback_origin() {
        let mut headers = HeaderMap::new();
        headers.insert("host", "127.0.0.1:8787".parse().unwrap());
        headers.insert("origin", "http://127.0.0.1:8787".parse().unwrap());
        assert!(same_origin(&headers));

        headers.insert("origin", "http://attacker.example".parse().unwrap());
        assert!(!same_origin(&headers));

        headers.insert("host", "attacker.example".parse().unwrap());
        headers.insert("origin", "http://attacker.example".parse().unwrap());
        assert!(
            !same_origin(&headers),
            "matching attacker headers are not loopback"
        );
    }

    /// Behind `serve --tailscale` the page is loaded from the tailnet address, and
    /// Tailscale forwards the browser's `Host` and `Origin` as they were sent — measured
    /// against `tailscale serve`. That pair is a write from the workspace; any other
    /// non-loopback pair is still refused.
    #[test]
    fn workspace_writes_accept_the_published_tailnet_origin() {
        let published = Some("https://box.tailnet.ts.net:8787");
        let mut headers = HeaderMap::new();
        headers.insert("host", "box.tailnet.ts.net:8787".parse().unwrap());
        headers.insert("origin", "https://box.tailnet.ts.net:8787".parse().unwrap());
        assert!(same_origin_with(&headers, published));
        assert!(
            !same_origin_with(&headers, None),
            "not accepted until this process published it"
        );

        headers.insert("origin", "https://attacker.example".parse().unwrap());
        assert!(!same_origin_with(&headers, published));

        headers.insert("host", "attacker.example".parse().unwrap());
        headers.insert("origin", "https://box.tailnet.ts.net:8787".parse().unwrap());
        assert!(
            !same_origin_with(&headers, published),
            "the origin alone is not enough; the Host must be the tailnet's too"
        );

        // On 443 neither header carries a port.
        let mut headers = HeaderMap::new();
        headers.insert("host", "box.tailnet.ts.net".parse().unwrap());
        headers.insert("origin", "https://box.tailnet.ts.net".parse().unwrap());
        assert!(same_origin_with(
            &headers,
            Some("https://box.tailnet.ts.net")
        ));
    }

    #[test]
    fn byte_range_and_etag_matching_handle_standard_cases() {
        let mut headers = HeaderMap::new();
        assert_eq!(parse_byte_range(&headers, 100), Ok(None));

        headers.insert("range", "bytes=0-9".parse().unwrap());
        assert_eq!(parse_byte_range(&headers, 100), Ok(Some((0, 9))));

        headers.insert("range", "bytes=90-".parse().unwrap());
        assert_eq!(parse_byte_range(&headers, 100), Ok(Some((90, 99))));

        headers.insert("range", "bytes=-15".parse().unwrap());
        assert_eq!(parse_byte_range(&headers, 100), Ok(Some((85, 99))));

        headers.insert("range", "bytes=100-110".parse().unwrap());
        assert_eq!(parse_byte_range(&headers, 100), Err(()));

        headers.insert("range", "bytes=abc".parse().unwrap());
        assert_eq!(parse_byte_range(&headers, 100), Ok(None));

        headers.insert("if-none-match", "W/\"abc\", \"def\"".parse().unwrap());
        assert!(etag_matches(&headers, "\"abc\""));
        assert!(etag_matches(&headers, "\"def\""));
        assert!(!etag_matches(&headers, "\"xyz\""));
    }
}
