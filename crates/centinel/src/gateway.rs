//! The public listener: who is asking ([`crate::identity`]) in front of what they may do
//! ([`crate::access`]) and the API ([`crate::http`]), in this one process.
//!
//! Everything a browser or an MCP client reaches comes through here. Before 0.47 a
//! supervised Node.js process owned this port and forwarded to a private Rust listener
//! with a per-launch secret; the accounts it kept are the ones [`crate::identity`] opens.
use anyhow::{Context, Result};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{Next, from_fn, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use centinel_core::op::Ctx;
use serde_json::json;
use std::{net::SocketAddr, sync::Arc};

use crate::identity::{CLIENT_IP, Identity};

/// The largest request body any route takes.
const BODY_LIMIT: usize = 2 * 1024 * 1024;
/// How long open connections (an event stream, a long download) get to finish once
/// shutdown begins. Past it they are dropped.
const SHUTDOWN_GRACE: std::time::Duration = std::time::Duration::from_secs(5);
/// Asked for a new Nostr user's name and picture unless `CENTINEL_NOSTR_RELAYS` says
/// otherwise. An empty variable asks none.
const DEFAULT_RELAYS: &str = "wss://relay.damus.io,wss://nos.lol";

pub fn store_id(root: &std::path::Path) -> String {
    use sha2::{Digest, Sha256};
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()))
}

pub async fn serve(
    ctx: Arc<Ctx>,
    public: tokio::net::TcpListener,
    config: Option<&str>,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<()> {
    let schedules =
        crate::schedule_control::ScheduleControl::load(config, "disabled by centinel web")?;
    serve_with_schedules(ctx, public, schedules, shutdown).await
}

pub async fn serve_with_schedules(
    ctx: Arc<Ctx>,
    public: tokio::net::TcpListener,
    schedules: Arc<crate::schedule_control::ScheduleControl>,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<()> {
    let address = public.local_addr()?;
    let origin = crate::http::public_url().unwrap_or_else(|| format!("http://{address}"));
    let origin_url =
        reqwest::Url::parse(&origin).context("CENTINEL_PUBLIC_URL must be an absolute URL")?;
    anyhow::ensure!(
        origin_url.path() == "/" && origin_url.query().is_none() && origin_url.fragment().is_none(),
        "CENTINEL_PUBLIC_URL must be an origin without a path"
    );
    anyhow::ensure!(
        origin_url.scheme() == "https"
            || (origin_url.scheme() == "http"
                && matches!(
                    origin_url.host_str(),
                    Some("localhost" | "127.0.0.1" | "[::1]")
                )),
        "remote authentication requires an HTTPS CENTINEL_PUBLIC_URL"
    );
    let origin = origin.trim_end_matches('/');
    let store = ctx.store.clone();
    let auth_root = store.root().join("auth");
    std::fs::create_dir_all(&auth_root)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&auth_root, std::fs::Permissions::from_mode(0o700))?;
    }
    let relays = std::env::var("CENTINEL_NOSTR_RELAYS").unwrap_or_else(|_| DEFAULT_RELAYS.into());
    let relays = relays
        .split(',')
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(String::from)
        .collect();
    let identity = Arc::new(Identity::open(&auth_root, origin, relays).await?);
    let health = Health {
        origin: origin.to_string(),
        store_id: store_id(store.root()),
    };
    let app = app(
        crate::http::router_with_schedules(ctx, schedules),
        identity,
        health,
    );

    crate::service::Running::new(address, crate::http::public_url()).write(&store)?;
    tracing::info!(url = %origin, "authenticated web and MCP server ready");
    let (stopping, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = axum::serve(
        public,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown.await;
        let _ = stopping.send(());
    })
    .into_future();
    let result = tokio::select! {
        served = server => served.context("serving"),
        // An open event stream would hold a graceful shutdown forever.
        _ = async { if stopped.await.is_ok() { tokio::time::sleep(SHUTDOWN_GRACE).await } else { std::future::pending().await } } => Ok(()),
    };
    crate::service::Running::clear(&store);
    result
}

/// What `/health` says about this server, so `centinel web` can tell whether a server
/// already on its port is this binary on this store.
#[derive(Clone)]
struct Health {
    origin: String,
    store_id: String,
}

/// The public application: identity's own routes, then the API with each request's
/// credential checked, behind the listener-wide rules.
fn app(api: Router, identity: Arc<Identity>, health: Health) -> Router {
    Router::new()
        .route("/health", get(healthy).with_state(health))
        .route(
            "/",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [
                        (header::LOCATION, "/web/"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                )
            }),
        )
        .merge(crate::identity::routes(identity.clone()))
        .merge(
            // Nothing the API answers is stored by a browser or a proxy unless the route
            // says it may be: an icon is kept for a week, a user's documents are not.
            api.layer(
                tower_http::set_header::SetResponseHeaderLayer::if_not_present(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("no-store"),
                ),
            )
            .layer(from_fn_with_state(
                identity.clone(),
                crate::identity::credential,
            )),
        )
        .layer(from_fn_with_state(identity, foreign_origin))
        .layer(from_fn(client_ip))
        .layer(tower_http::compression::CompressionLayer::new().compress_when(compressible))
        .layer(tower_http::limit::RequestBodyLimitLayer::new(BODY_LIMIT))
}

async fn healthy(State(health): State<Health>) -> Response {
    Json(json!({
        "product": "centinel",
        "status": "ok",
        "public_url": health.origin,
        "api_version": 1,
        "version": env!("CARGO_PKG_VERSION"),
        "store_id": health.store_id,
        "build_id": crate::http::build_id(),
    }))
    .into_response()
}

/// A browser on another origin is refused before any cookie or token is looked at.
async fn foreign_origin(
    State(identity): State<Arc<Identity>>,
    request: Request,
    next: Next,
) -> Response {
    match request
        .headers()
        .get(header::ORIGIN)
        .map(|v| v.to_str().unwrap_or_default())
    {
        Some(origin) if origin != identity.origin() => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Foreign origin" })),
        )
            .into_response(),
        _ => next.run(request).await,
    }
}

/// The peer's address, for better-auth's rate limits. Whatever a client sent under the
/// same name is replaced; behind a reverse proxy every client shares the proxy's bucket.
async fn client_ip(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut request: Request,
    next: Next,
) -> Response {
    let ip =
        HeaderValue::from_str(&peer.ip().to_string()).expect("an IP address is a header value");
    request.headers_mut().insert(CLIENT_IP, ip);
    next.run(request).await
}

/// Text is compressed as it goes out: JSON, the page, scripts. An event stream is not,
/// since it has to reach the browser as each event is written, and neither is anything
/// already compressed — images, fonts, PDFs, and the `.br` copies the build made.
fn compressible(
    _: StatusCode,
    _: axum::http::Version,
    headers: &axum::http::HeaderMap,
    _: &axum::http::Extensions,
) -> bool {
    let kind = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let text = kind.starts_with("text/") && !kind.starts_with("text/event-stream");
    let large = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .is_none_or(|length| length >= 1024);
    large
        && (text
            || [
                "application/json",
                "application/javascript",
                "image/svg+xml",
            ]
            .iter()
            .any(|t| kind.starts_with(t)))
}

#[cfg(test)]
mod tests {
    //! The public listener end to end: real accounts in a real `auth.sqlite`, the real
    //! API behind them, one request at a time through the same layers a browser meets.
    //! Each request names the address it comes from, as separate clients would, so the
    //! rate limits see what they would see in production.
    use super::*;
    use axum::body::{Body, to_bytes};
    use centinel_core::store::Store;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    const ORIGIN: &str = "http://127.0.0.1:8787";
    const CALLBACK: &str = "http://127.0.0.1:19451/callback";
    const PASSWORD: &str = "twelve-or-more-characters";

    struct Server {
        app: Router,
        root: std::path::PathBuf,
        _dir: tempfile::TempDir,
    }

    async fn server() -> Server {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        centinel_core::index::Index::open(store.index_path()).unwrap();
        let root = store.root().join("auth");
        let identity = Arc::new(Identity::open(&root, ORIGIN, vec![]).await.unwrap());
        let health = Health {
            origin: ORIGIN.into(),
            store_id: store_id(store.root()),
        };
        let app = app(
            crate::http::router(Arc::new(Ctx::new(store))),
            identity,
            health,
        );
        Server {
            app,
            root,
            _dir: dir,
        }
    }

    struct Reply {
        status: u16,
        headers: axum::http::HeaderMap,
        body: Vec<u8>,
    }

    impl Reply {
        fn json(&self) -> Value {
            serde_json::from_slice(&self.body).unwrap_or(Value::Null)
        }
        fn header(&self, name: &str) -> &str {
            self.headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
        }
        fn cookies(&self) -> String {
            let cookies = self.headers.get_all("set-cookie").iter();
            cookies
                .filter_map(|v| v.to_str().ok()?.split(';').next().map(String::from))
                .collect::<Vec<_>>()
                .join("; ")
        }
    }

    /// One request, from `peer`, with this server's `Origin` unless `headers` names another.
    async fn send(
        server: &Server,
        peer: u8,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> Reply {
        let mut request = axum::http::Request::builder().method(method).uri(path);
        if !headers.iter().any(|(name, _)| *name == "origin") {
            request = request.header("origin", ORIGIN);
        }
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let body = match body {
            Some(body) => {
                request = request.header("content-type", "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let mut request = request.body(body).unwrap();
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([192, 0, 2, peer], 40000))));
        let response = server.app.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        Reply {
            status: parts.status.as_u16(),
            headers: parts.headers,
            body: to_bytes(body, 1 << 24).await.unwrap().to_vec(),
        }
    }

    async fn get(server: &Server, path: &str, cookie: &str) -> Reply {
        send(server, 1, "GET", path, &[("cookie", cookie)], None).await
    }

    async fn sign_up(server: &Server, peer: u8, email: &str) -> (String, Value) {
        // A client may ask to be an approved administrator. The server decides.
        let body = json!({ "email": email, "name": email, "password": PASSWORD, "role": "admin", "access": "approved" });
        let reply = send(
            server,
            peer,
            "POST",
            "/api/auth/sign-up/email",
            &[],
            Some(body),
        )
        .await;
        assert_eq!(reply.status, 200, "{}", reply.json());
        let cookie = reply.cookies();
        let account = get(server, "/api/account", &cookie).await.json()["account"].clone();
        (cookie, account)
    }

    async fn sign_in(server: &Server, peer: u8, email: &str) -> String {
        let body = json!({ "email": email, "password": PASSWORD });
        let reply = send(
            server,
            peer,
            "POST",
            "/api/auth/sign-in/email",
            &[],
            Some(body),
        )
        .await;
        assert_eq!(reply.status, 200, "{}", reply.json());
        reply.cookies()
    }

    async fn set_access(
        server: &Server,
        admin: &str,
        id: &Value,
        access: &str,
        origin: &str,
    ) -> u16 {
        let body = json!({ "id": id, "access": access });
        send(
            server,
            1,
            "POST",
            "/api/admin/users",
            &[("cookie", admin), ("origin", origin)],
            Some(body),
        )
        .await
        .status
    }

    async fn mcp(server: &Server, token: &str, method: &str) -> Reply {
        let bearer = format!("Bearer {token}");
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method });
        send(
            server,
            1,
            "POST",
            "/mcp",
            &[
                ("authorization", &bearer),
                ("accept", "application/json, text/event-stream"),
            ],
            Some(body),
        )
        .await
    }

    fn base64url(bytes: &[u8]) -> String {
        use base64::Engine;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    }

    #[tokio::test]
    async fn approval_mcp_sign_in_and_revocation_share_the_current_account() {
        let server = server().await;
        assert_eq!(get(&server, "/workspace/documents", "").await.status, 401);
        let challenge = send(
            &server,
            1,
            "POST",
            "/mcp",
            &[],
            Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" })),
        )
        .await;
        assert_eq!(challenge.status, 401);
        assert!(
            challenge
                .header("www-authenticate")
                .contains("oauth-protected-resource"),
            "{}",
            challenge.header("www-authenticate")
        );
        let protected = get(&server, "/.well-known/oauth-protected-resource/mcp", "").await;
        assert_eq!(protected.status, 200);
        assert_eq!(protected.json()["resource"], format!("{ORIGIN}/mcp"));

        // Two sign-ups at once elect one administrator.
        let (first, second) = tokio::join!(
            sign_up(&server, 2, "operator@example.com"),
            sign_up(&server, 3, "concurrent@example.com")
        );
        let (admin, other) = if first.1["role"] == "admin" {
            (first, second)
        } else {
            (second, first)
        };
        assert_eq!(
            (&admin.1["role"], &admin.1["access"]),
            (&json!("admin"), &json!("approved"))
        );
        let reader = sign_up(&server, 4, "reader@example.com").await;
        for (_, account) in [&reader, &other] {
            assert_eq!(
                (&account["role"], &account["access"]),
                (&json!("user"), &json!("pending"))
            );
        }
        let (admin, (cookie, account)) = (admin.0, reader);
        let id = &account["id"];

        assert_eq!(
            get(&server, "/workspace/documents", &cookie).await.status,
            403
        );
        assert_eq!(
            set_access(&server, &cookie, id, "approved", ORIGIN).await,
            403,
            "a user approves nobody"
        );
        assert_eq!(
            set_access(
                &server,
                &admin,
                &admin_id(&server, &admin).await,
                "revoked",
                ORIGIN
            )
            .await,
            400
        );
        assert_eq!(
            set_access(&server, &admin, id, "approved", "https://foreign.example").await,
            403
        );
        assert_eq!(
            set_access(&server, &admin, id, "approved", ORIGIN).await,
            200
        );
        let documents = send(
            &server,
            1,
            "GET",
            "/workspace/documents",
            &[("cookie", &cookie), ("x-centinel-role", "admin")],
            None,
        )
        .await;
        assert_eq!(
            documents.status,
            200,
            "{}",
            String::from_utf8_lossy(&documents.body)
        );
        assert_eq!(
            documents.header("cache-control"),
            "no-store",
            "nothing the API says goes into a cache unless it says so"
        );
        let escalation = send(
            &server,
            1,
            "PUT",
            "/workspace/questions",
            &[("cookie", &cookie), ("x-centinel-role", "admin")],
            Some(json!({ "questions": [] })),
        )
        .await;
        assert_eq!(
            escalation.status, 403,
            "a role is the account's, never a header's"
        );

        // An MCP client registers, the reader signs in and consents, and the client
        // trades the code for tokens.
        let metadata = get(
            &server,
            "/.well-known/oauth-authorization-server/api/auth",
            "",
        )
        .await;
        assert_eq!(metadata.status, 200);
        let token_endpoint = metadata.json()["token_endpoint"]
            .as_str()
            .unwrap()
            .strip_prefix(ORIGIN)
            .unwrap()
            .to_string();
        let registration = send(&server, 5, "POST", "/api/auth/oauth2/register", &[], Some(json!({
            "client_name": "Integration test", "redirect_uris": [CALLBACK], "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"], "scope": "openid mcp:tools offline_access",
        }))).await;
        assert_eq!(registration.status, 201, "{}", registration.json());
        let client = registration.json()["client_id"]
            .as_str()
            .unwrap()
            .to_string();
        // The grant comes from a browser session of its own, so signing it out below
        // leaves the reader's other session to the rest of the test.
        let browser = sign_in(&server, 6, "reader@example.com").await;
        let verifier = base64url(&[7; 32]);
        let challenge = base64url(&better_auth::crypto::sha256(verifier.as_bytes()));
        let query: String = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([
                ("client_id", client.as_str()),
                ("redirect_uri", CALLBACK),
                ("response_type", "code"),
                ("scope", "openid mcp:tools offline_access"),
                ("state", "test-state"),
                ("code_challenge_method", "S256"),
                ("code_challenge", challenge.as_str()),
                ("resource", &format!("{ORIGIN}/mcp")),
            ])
            .finish();
        let authorization = send(
            &server,
            6,
            "GET",
            &format!("/api/auth/oauth2/authorize?{query}"),
            &[
                ("cookie", &browser),
                ("accept", "text/html"),
                ("sec-fetch-mode", "navigate"),
            ],
            None,
        )
        .await;
        assert_eq!(
            authorization.status,
            302,
            "{}",
            String::from_utf8_lossy(&authorization.body)
        );
        let consent = authorization.header("location").to_string();
        let consent = consent.strip_prefix(ORIGIN).unwrap_or(&consent);
        let (page, oauth_query) = consent.split_once('?').unwrap();
        assert_eq!(page, "/web/consent");
        let answer = send(
            &server,
            6,
            "POST",
            "/api/auth/oauth2/consent",
            &[("cookie", &browser)],
            Some(json!({ "accept": true, "oauth_query": oauth_query })),
        )
        .await;
        assert_eq!(answer.status, 200, "{}", answer.json());
        let callback = url::Url::parse(answer.json()["url"].as_str().unwrap()).unwrap();
        let param = |name: &str| {
            callback
                .query_pairs()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.into_owned())
                .unwrap()
        };
        assert_eq!(param("state"), "test-state");
        let form = |pairs: &[(&str, &str)]| {
            url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(pairs)
                .finish()
        };
        let exchange = |body: String| {
            let server = &server;
            let token_endpoint = token_endpoint.clone();
            async move {
                let mut request = axum::http::Request::post(token_endpoint)
                    .header("content-type", "application/x-www-form-urlencoded")
                    .body(Body::from(body))
                    .unwrap();
                request
                    .extensions_mut()
                    .insert(ConnectInfo(SocketAddr::from(([192, 0, 2, 5], 40000))));
                let response = server.app.clone().oneshot(request).await.unwrap();
                let status = response.status().as_u16();
                (
                    status,
                    serde_json::from_slice::<Value>(
                        &to_bytes(response.into_body(), 1 << 20).await.unwrap(),
                    )
                    .unwrap(),
                )
            }
        };
        let resource = format!("{ORIGIN}/mcp");
        let (status, token) = exchange(form(&[
            ("grant_type", "authorization_code"),
            ("code", &param("code")),
            ("client_id", &client),
            ("redirect_uri", CALLBACK),
            ("code_verifier", &verifier),
            ("resource", &resource),
        ]))
        .await;
        assert_eq!(status, 200, "{token}");
        let access = token["access_token"].as_str().unwrap().to_string();
        for method in ["initialize", "tools/list"] {
            let call = mcp(&server, &access, method).await;
            assert_eq!(
                call.status,
                200,
                "{method}: {}",
                String::from_utf8_lossy(&call.body)
            );
        }
        // The same header and claims, signed by a key that is not this server's.
        let (signed, _) = access.rsplit_once('.').unwrap();
        let forged = format!("{signed}.{}", base64url(&[0; 64]));
        let rejected = mcp(&server, &forged, "tools/list").await;
        assert_eq!(rejected.status, 401);
        assert!(
            rejected
                .header("www-authenticate")
                .contains("error=\"invalid_token\""),
            "{}",
            rejected.header("www-authenticate")
        );

        // Signing in once is enough: the browser session ends, and the client still trades
        // its refresh token for a working access token, as it does every hour.
        assert_eq!(
            send(
                &server,
                6,
                "POST",
                "/api/auth/sign-out",
                &[("cookie", &browser)],
                Some(json!({}))
            )
            .await
            .status,
            200
        );
        assert_eq!(
            get(&server, "/api/account", &browser).await.json()["account"],
            Value::Null
        );
        let (status, renewed) = exchange(form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", token["refresh_token"].as_str().unwrap()),
            ("client_id", &client),
            ("resource", &resource),
        ]))
        .await;
        assert_eq!(status, 200, "{renewed}");
        let renewed = renewed["access_token"].as_str().unwrap().to_string();
        assert_ne!(renewed, access);
        assert_eq!(mcp(&server, &renewed, "tools/list").await.status, 200);
        // An agent's token is not a browser session. It never reaches /workspace, where an
        // administrator can start collection — only the browser carries that authority.
        let bearer = format!("Bearer {access}");
        assert_eq!(
            send(
                &server,
                1,
                "GET",
                "/workspace/sources",
                &[("authorization", &bearer)],
                None
            )
            .await
            .status,
            401
        );
        let investigate = send(
            &server,
            1,
            "POST",
            "/workspace/investigations",
            &[("authorization", &bearer)],
            Some(json!({ "url": "https://example.gov/" })),
        )
        .await;
        assert_eq!(investigate.status, 401);

        // Revocation reaches the browser and the agent at their next request.
        assert_eq!(
            set_access(&server, &admin, id, "revoked", ORIGIN).await,
            200
        );
        assert_eq!(
            get(&server, "/workspace/documents", &cookie).await.status,
            403
        );
        assert_eq!(mcp(&server, &access, "tools/list").await.status, 403);
        let users = get(&server, "/api/admin/users", &admin).await.json();
        let listed = users["users"]
            .as_array()
            .unwrap()
            .iter()
            .find(|u| &u["id"] == id)
            .unwrap()
            .clone();
        assert_eq!(listed["access"], "revoked");
        let reopened = Identity::open(&server.root, ORIGIN, vec![]).await.unwrap();
        assert_eq!(
            reopened
                .member(id.as_str().unwrap())
                .await
                .unwrap()
                .unwrap()
                .access,
            "revoked"
        );
        let admin_id = admin_id(&server, &admin).await;
        assert_eq!(
            reopened
                .member(admin_id.as_str().unwrap())
                .await
                .unwrap()
                .unwrap()
                .role,
            "admin"
        );
    }

    async fn admin_id(server: &Server, cookie: &str) -> Value {
        get(server, "/api/account", cookie).await.json()["account"]["id"].clone()
    }

    /// A NIP-98 signature over the login request.
    fn nostr_authorization(key: &k256::schnorr::SigningKey, nonce: &str) -> String {
        use base64::Engine;
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let pubkey = hex(&key.verifying_key().to_bytes());
        let body = json!({ "nonce": nonce }).to_string();
        let created_at = jiff::Timestamp::now().as_second();
        let tags = json!([
            ["u", format!("{ORIGIN}/api/auth/nostr/login")],
            ["method", "POST"],
            [
                "payload",
                hex(&better_auth::crypto::sha256(body.as_bytes()))
            ]
        ]);
        let id = better_auth::crypto::sha256(
            json!([0, pubkey, created_at, 27235, tags, ""])
                .to_string()
                .as_bytes(),
        );
        let sig = hex(&key.sign_raw(&id, &[0; 32]).unwrap().to_bytes());
        let event = json!({ "id": hex(&id), "pubkey": pubkey, "created_at": created_at, "kind": 27235, "tags": tags, "content": "", "sig": sig });
        format!(
            "Nostr {}",
            base64::engine::general_purpose::STANDARD.encode(event.to_string())
        )
    }

    #[tokio::test]
    async fn a_nostr_signature_creates_a_pending_user_once_per_nonce() {
        let server = server().await;
        sign_up(&server, 2, "operator@example.com").await;
        let key = k256::schnorr::SigningKey::from_bytes(&[9; 32]).unwrap();
        let public_key: String = key
            .verifying_key()
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let nonce = send(
            &server,
            3,
            "POST",
            "/api/auth/nostr/nonce",
            &[],
            Some(json!({ "publicKey": public_key })),
        )
        .await;
        assert_eq!(nonce.status, 200, "{}", nonce.json());
        let nonce = nonce.json()["nonce"].as_str().unwrap().to_string();
        let authorization = nostr_authorization(&key, &nonce);
        let login = send(
            &server,
            3,
            "POST",
            "/api/auth/nostr/login",
            &[("authorization", &authorization)],
            Some(json!({ "nonce": nonce })),
        )
        .await;
        assert_eq!(login.status, 200, "{}", login.json());
        let account =
            get(&server, "/api/account", &login.cookies()).await.json()["account"].clone();
        assert_eq!(
            (&account["role"], &account["access"]),
            (&json!("user"), &json!("pending"))
        );
        let replay = send(
            &server,
            3,
            "POST",
            "/api/auth/nostr/login",
            &[("authorization", &authorization)],
            Some(json!({ "nonce": nonce })),
        )
        .await;
        assert_eq!(replay.status, 401);
    }

    #[tokio::test]
    async fn a_client_registers_a_loopback_callback_without_saying_it_is_native_and_nothing_else_on_http()
     {
        let server = server().await;
        // Each case comes from its own address, as separate clients would: registration
        // allows five a minute from one.
        let mut peer = 10;
        let mut register = async |redirect_uris: &[&str], extra: Value| {
            peer += 1;
            let mut body = json!({ "client_name": "Registration test", "redirect_uris": redirect_uris, "token_endpoint_auth_method": "none" });
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            send(
                &server,
                peer,
                "POST",
                "/api/auth/oauth2/register",
                &[],
                Some(body),
            )
            .await
        };
        for callback in [
            "http://127.0.0.1:53682/callback",
            "http://localhost:53682/callback",
            "http://[::1]:53682/callback",
        ] {
            let registered = register(&[callback], json!({})).await;
            assert_eq!(registered.status, 201, "{callback}: {}", registered.json());
            assert_eq!(registered.json()["application_type"], "native");
        }
        assert_eq!(
            register(
                &["http://127.0.0.1:53682/callback"],
                json!({ "application_type": "native" })
            )
            .await
            .status,
            201
        );
        // A client that says it is a web app is held to https, and loopback does not make a
        // non-loopback http callback beside it acceptable.
        for (uris, extra) in [
            (&["http://centinel.example/callback"][..], json!({})),
            (
                &[
                    "http://127.0.0.1:53682/callback",
                    "http://centinel.example/callback",
                ][..],
                json!({}),
            ),
            (
                &["http://127.0.0.1:53682/callback"][..],
                json!({ "application_type": "web" }),
            ),
        ] {
            let refused = register(uris, extra).await;
            assert_eq!(refused.status, 400, "{uris:?}");
            assert_eq!(refused.json()["error"], "invalid_redirect_uri");
        }
    }

    #[tokio::test]
    async fn a_token_the_server_cannot_check_is_a_503_not_a_401_or_a_bare_500() {
        let server = server().await;
        let db = sqlx::SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new().filename(server.root.join("auth.sqlite")),
        )
        .await
        .unwrap();
        sqlx::query("DROP TABLE jwks").execute(&db).await.unwrap();
        let part = |value: Value| base64url(value.to_string().as_bytes());
        let token = format!(
            "{}.{}.{}",
            part(json!({ "alg": "EdDSA", "kid": "any" })),
            part(json!({ "sub": "anyone" })),
            part(json!({}))
        );
        let response = mcp(&server, &token, "tools/list").await;
        assert_eq!(response.status, 503);
        assert_eq!(response.header("retry-after"), "30");
        assert!(
            response.json()["error"]["message"]
                .as_str()
                .unwrap()
                .contains("could not check the access token")
        );
    }

    #[tokio::test]
    async fn a_script_goes_out_as_the_brotli_copy_the_build_made_to_a_browser_that_takes_brotli() {
        let server = server().await;
        // A script the build compressed, as it is embedded in this binary.
        let (route, _, plain) = crate::http::WEB_ASSETS
            .iter()
            .find(|(route, _, _)| route.starts_with("/web/assets/") && route.ends_with(".js"))
            .expect("the bundle has a script");
        let (_, _, packed_copy) = crate::http::WEB_ASSETS
            .iter()
            .find(|(r, _, _)| *r == format!("{route}.br"))
            .expect("and its brotli copy");
        let packed = send(
            &server,
            1,
            "GET",
            route,
            &[("accept-encoding", "gzip, deflate, br")],
            None,
        )
        .await;
        assert_eq!(packed.status, 200);
        assert_eq!(packed.header("content-encoding"), "br");
        assert!(
            packed.header("content-type").starts_with("text/javascript"),
            "{}",
            packed.header("content-type")
        );
        assert_eq!(
            packed.header("cache-control"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(packed.body, *packed_copy, "the build's copy, as it lies");
        let head = send(
            &server,
            1,
            "HEAD",
            route,
            &[("accept-encoding", "br")],
            None,
        )
        .await;
        assert_eq!(head.status, 200);
        let identity = send(
            &server,
            1,
            "GET",
            route,
            &[("accept-encoding", "identity")],
            None,
        )
        .await;
        assert_eq!(identity.header("content-encoding"), "");
        assert_eq!(identity.body, *plain);
        assert_eq!(
            send(
                &server,
                1,
                "GET",
                "/web/assets/missing.css",
                &[("accept-encoding", "br")],
                None
            )
            .await
            .status,
            404
        );
    }

    #[tokio::test]
    async fn a_page_navigation_without_an_approved_session_goes_to_sign_in_and_one_with_it_carries_the_account()
     {
        let server = server().await;
        for path in ["/web", "/web/", "/web/runs"] {
            let navigation = get(&server, path, "").await;
            assert_eq!(navigation.status, 302, "{path}");
            assert_eq!(navigation.header("location"), "/web/login");
        }
        assert_eq!(get(&server, "/web/login", "").await.status, 200);
        let (admin, _) = sign_up(&server, 2, "operator@example.com").await;
        let shell = send(
            &server,
            1,
            "GET",
            "/web",
            &[("cookie", &admin), ("accept-encoding", "identity")],
            None,
        )
        .await;
        assert_eq!(shell.status, 200);
        assert_eq!(shell.header("cache-control"), "private, no-store");
        let html = String::from_utf8(shell.body).unwrap();
        for expected in [
            "window.__CENTINEL_ACCOUNT__=",
            "window.__CENTINEL_COUNTS__=",
            "operator@example.com",
        ] {
            assert!(html.contains(expected), "{expected}");
        }
        let (pending, _) = sign_up(&server, 3, "pending@example.com").await;
        assert_eq!(
            get(&server, "/web/runs", &pending).await.header("location"),
            "/web/login"
        );
    }

    /// The process as `serve` runs it: the listener, `serve.json` while it runs, and a
    /// stop that closes the port.
    #[tokio::test]
    async fn serve_answers_on_its_port_until_it_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        centinel_core::index::Index::open(store.index_path()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let serving = serve(Arc::new(Ctx::new(store.clone())), listener, None, async {
            let _ = stopped.await;
        });
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap();
        let health = format!("{origin}/health");
        let asking = async {
            let mut answered = None;
            for _ in 0..100 {
                if let Ok(response) = client.get(&health).send().await {
                    answered = Some(response.json::<Value>().await.unwrap());
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            let answered = answered.expect("health answered");
            assert_eq!(answered["product"], "centinel");
            assert_eq!(answered["store_id"], store_id(store.root()));
            assert!(crate::service::Running::read(&store).is_some());
            let mcp = client
                .post(format!("{origin}/mcp"))
                .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }))
                .send()
                .await
                .unwrap();
            assert_eq!(mcp.status(), 401);
            assert!(mcp.headers().contains_key("www-authenticate"));
            stop.send(()).unwrap();
        };
        let (served, ()) = tokio::time::timeout(std::time::Duration::from_secs(20), async {
            tokio::join!(serving, asking)
        })
        .await
        .unwrap();
        served.unwrap();
        assert!(crate::service::Running::read(&store).is_none());
        assert!(client.get(&health).send().await.is_err());
    }
}
