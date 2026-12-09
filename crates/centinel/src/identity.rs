//! Who is asking.
//!
//! Accounts, browser sessions, and the OAuth server an MCP client signs in through: the
//! Rust port of better-auth, over one SQLite file in the store's `auth/` directory. Every
//! other part of this process asks one question of this module — which [`Account`] is
//! behind a request, if any — and [`crate::access`] decides what that account may do.
//!
//! The files are the ones the TypeScript server kept before this one, `secret` and
//! `auth.sqlite`, with the same tables and cookies. A store served by an older Centinel
//! keeps its accounts, passwords and signed-in browsers.
//!
//! **The first account is the administrator**, and the database decides it: a trigger runs
//! inside the insert that creates the first user, so two sign-ups at once cannot both
//! win. Every later account starts `pending` until the administrator approves it.
//! **Access is read on every request**, from the user's row. A browser session or an MCP
//! token issued before a revocation stops working at the next request, not when it
//! expires.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use axum::Json;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use better_auth::{Auth, BetterAuth, HttpRequest};
use better_auth_mcp::{Rejection, ResourceServer, ServerOptions};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqliteSynchronous};

use crate::access::Role;

/// Larger than any sign-in or registration; the listener refuses more before this.
const BODY_LIMIT: usize = 2 * 1024 * 1024;
/// How long a session cookie's answer is reused. Access changes clear it at once.
const SESSION_TTL: Duration = Duration::from_secs(15);
const SESSION_CACHE_MAX: usize = 1024;
const SESSION_COOKIES: [&str; 2] = [
    "better-auth.session_token=",
    "__Secure-better-auth.session_token=",
];

/// The schema's extra columns, `role` and `access`, are declared in the options and read
/// back with SQL by [`Identity::member`], so the typed models carry none.
struct Schema;
impl Auth for Schema {
    type User = ();
    type Session = ();
}

/// A person who can sign in, as the page and the administrator see them.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub email: String,
    pub image: Option<String>,
    /// `admin` or `user`.
    pub role: String,
    /// `pending`, `approved` or `revoked`.
    pub access: String,
}

impl Account {
    pub fn approved(&self) -> bool {
        self.access == "approved"
    }
    pub fn role(&self) -> Role {
        if self.role == "admin" {
            Role::Admin
        } else {
            Role::User
        }
    }
}

type Row = (String, String, String, Option<String>, String, String);
/// A [`Row`] and the first Nostr key linked to the account, as the administrator lists it.
type Listed = (
    String,
    String,
    String,
    Option<String>,
    String,
    String,
    Option<String>,
);

/// Why a request was turned away before the route it asked for.
enum Refusal {
    /// No approved account, or not one allowed here.
    Denied,
    /// The account store could not answer.
    Failed(anyhow::Error),
    /// The bearer token's own answer: a challenge, or a 503 when it could not be checked.
    Token(Box<Response>),
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self {
            Refusal::Denied => denied(),
            Refusal::Failed(error) => failed(error),
            Refusal::Token(response) => *response,
        }
    }
}

impl From<Row> for Account {
    fn from((id, name, email, image, role, access): Row) -> Self {
        Account {
            id,
            name,
            email,
            image,
            role,
            access,
        }
    }
}

pub struct Identity {
    auth: BetterAuth<Schema>,
    db: SqlitePool,
    mcp: ResourceServer,
    /// The public origin: where cookies belong, and the only `Origin` a write may carry.
    origin: String,
    sessions: Mutex<HashMap<String, (Option<Account>, Instant)>>,
}

impl Identity {
    /// Opens the accounts in `root`, creating the secret, the database and its tables on
    /// first use. `relays` are asked for a new Nostr user's name and picture; none means
    /// never ask.
    pub async fn open(root: &Path, origin: &str, relays: Vec<String>) -> Result<Self> {
        std::fs::create_dir_all(root)?;
        let secret = read_or_create_secret(&root.join("secret"))?;
        let path = root.join("auth.sqlite");
        // One connection, so writes take turns. better-auth's transactions begin deferred:
        // two sign-ups at once both read, then both try to write, and on a WAL database the
        // second write fails at once rather than waiting. Sign-ins are not where a server
        // spends its time.
        let db = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true)
                    .journal_mode(SqliteJournalMode::Wal)
                    .synchronous(SqliteSynchronous::Normal)
                    .foreign_keys(true)
                    .busy_timeout(Duration::from_secs(5))
                    .pragma("temp_store", "MEMORY")
                    .pragma("cache_size", "-16000"),
            )
            .await
            .with_context(|| format!("opening {}", path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        }
        let options = serde_json::from_value(json!({
            "appName": "Centinel",
            "baseURL": origin,
            "secret": secret,
            "trustedOrigins": [origin],
            "advanced": { "disableOriginCheck": false, "ipAddress": { "ipAddressHeaders": [CLIENT_IP] } },
            "rateLimit": { "enabled": true, "storage": "memory", "window": 60, "max": 100 },
            "emailAndPassword": { "enabled": true, "minPasswordLength": 12 },
            "user": { "additionalFields": {
                "role": { "type": "string", "required": true, "defaultValue": "user", "input": false },
                "access": { "type": "string", "required": true, "defaultValue": "pending", "input": false },
            } },
            "session": { "cookieCache": { "enabled": false } },
        }))
        .context("better-auth options")?;
        let strings = |values: &[&str]| Some(values.iter().map(|v| v.to_string()).collect());
        let resource = format!("{origin}/mcp");
        let auth = BetterAuth::builder(options, Schema)
            .database(db.clone())
            .plugin(better_auth_nostr::Options {
                relays: Some(relays),
                // Sign-up waits on the lookup; a name is not worth more than this.
                relay_timeout_ms: Some(2_500),
                ..Default::default()
            })
            .plugin(better_auth::plugins::jwt::Options::default())
            .plugin(better_auth_cimd::Options {
                metadata_profile: Some(better_auth_cimd::MetadataProfile::Mcp20260728),
                ..better_auth_cimd::Options::new(better_auth_cimd::HttpsFetch::new()?)
            })
            .plugin(better_auth_mcp::Options {
                resource: resource.clone(),
                provider: better_auth_mcp::provider::Options {
                    login_page: "/web/login".into(),
                    consent_page: "/web/consent".into(),
                    scopes: strings(&["openid", "profile", "offline_access", "mcp:tools"]),
                    allow_dynamic_client_registration: true,
                    allow_unauthenticated_client_registration: true,
                    // An MCP client that registers a loopback callback without saying
                    // `application_type` is a native app (RFC 8252 §7.3), not a web client
                    // that must use https. Only loopback http and custom schemes infer
                    // native; every other http redirect is still refused.
                    client_registration_default_application_type: Some("infer".into()),
                    grant_types: strings(&["authorization_code", "refresh_token"]),
                    ..Default::default()
                },
            })
            .build()
            .await
            .context("configuring better-auth")?;
        auth.migrate().await.context("migrating auth.sqlite")?;
        // The trigger runs inside the user insert's transaction, so concurrent sign-ups
        // elect one administrator. The bootstrap row outlives that user: once it exists,
        // no later account is ever elected.
        sqlx::raw_sql(
            "CREATE TABLE IF NOT EXISTS centinel_bootstrap (id INTEGER PRIMARY KEY CHECK (id = 1), user_id TEXT NOT NULL);
            CREATE TRIGGER IF NOT EXISTS centinel_first_admin AFTER INSERT ON user
            WHEN NOT EXISTS (SELECT 1 FROM centinel_bootstrap)
            BEGIN
              INSERT INTO centinel_bootstrap VALUES (1, NEW.id);
              UPDATE user SET role = 'admin', access = 'approved' WHERE id = NEW.id;
            END;",
        )
        .execute(&db)
        .await
        .context("creating the first-administrator trigger")?;
        // A token is checked with this server's own keys, read in process: nothing is
        // fetched from the public origin, which this machine may not be able to resolve
        // (a tailnet host with MagicDNS off).
        let mcp = ResourceServer::for_server(
            &auth,
            ServerOptions {
                resource: Some(resource),
                required_scopes: strings(&["mcp:tools"]),
                ..Default::default()
            },
        )
        .context("configuring the MCP token check")?;
        Ok(Identity {
            auth,
            db,
            mcp,
            origin: origin.to_string(),
            sessions: Mutex::default(),
        })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub async fn member(&self, id: &str) -> Result<Option<Account>> {
        let row: Option<Row> =
            sqlx::query_as("SELECT id, name, email, image, role, access FROM user WHERE id = ?")
                .bind(id)
                .fetch_optional(&self.db)
                .await?;
        Ok(row.map(Account::from))
    }

    /// The account a browser's session cookie belongs to. Answers are kept for a few
    /// seconds per cookie, so a page's burst of requests asks the database once.
    pub async fn account(&self, headers: &HeaderMap) -> Result<Option<Account>> {
        let Some(key) = session_cookie(headers) else {
            return Ok(None);
        };
        if let Some((account, at)) = self.sessions.lock().unwrap().get(&key)
            && at.elapsed() < SESSION_TTL
        {
            return Ok(account.clone());
        }
        let account = match self.auth.api().get_session(headers).await? {
            Some(session) => self.member(&session.user.id).await?,
            None => None,
        };
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.len() >= SESSION_CACHE_MAX {
            sessions.clear();
        }
        sessions.insert(key, (account.clone(), Instant::now()));
        Ok(account)
    }

    /// The account an MCP request's bearer token was issued to.
    async fn bearer(
        &self,
        method: &str,
        headers: &HeaderMap,
    ) -> std::result::Result<Account, Refusal> {
        let claims = self
            .mcp
            .verify(method, &format!("{}/mcp", self.origin), headers)
            .await
            .map_err(|rejection| {
                if let Rejection::Unavailable(error) = &rejection {
                    tracing::error!(%error, "could not check an MCP access token");
                }
                let (parts, body) = rejection.into_response().into_parts();
                Refusal::Token(Box::new(Response::from_parts(parts, body.into())))
            })?;
        match claims.subject() {
            Some(id) => match self.member(id).await {
                Ok(Some(account)) if account.approved() => Ok(account),
                Ok(_) => Err(Refusal::Denied),
                Err(error) => Err(Refusal::Failed(error)),
            },
            None => Err(Refusal::Denied),
        }
    }

    fn forget_sessions(&self) {
        self.sessions.lock().unwrap().clear();
    }

    async fn users(&self) -> Result<Vec<Value>> {
        let rows: Vec<Listed> = sqlx::query_as(
            "SELECT u.id, u.name, u.email, u.image, u.role, u.access,
               (SELECT publicKey FROM nostrPubkey WHERE userId = u.id LIMIT 1)
             FROM user u ORDER BY u.createdAt DESC",
        )
        .fetch_all(&self.db)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, name, email, image, role, access, public_key)| {
                let mut user = json!(Account::from((id, name, email, image, role, access)));
                user["publicKey"] = json!(public_key);
                user
            })
            .collect())
    }

    async fn set_access(&self, id: &str, access: &str) -> Result<()> {
        sqlx::query("UPDATE user SET access = ?, updatedAt = ? WHERE id = ?")
            .bind(access)
            .bind(now_ms())
            .bind(id)
            .execute(&self.db)
            .await?;
        self.forget_sessions();
        Ok(())
    }

    /// better-auth's own endpoints, under `/api/auth` and `/.well-known`.
    async fn handle(&self, request: Request) -> Result<Response> {
        let (parts, body) = request.into_parts();
        let body = axum::body::to_bytes(body, BODY_LIMIT)
            .await
            .context("reading the request body")?;
        let path = parts.uri.path_and_query().map_or("/", |p| p.as_str());
        let reply = self
            .auth
            .handle(HttpRequest {
                method: parts.method.to_string(),
                url: format!("{}{path}", self.origin),
                headers: parts.headers,
                body: body.to_vec(),
            })
            .await?;
        // A sign-in, sign-out or account change: no cached answer outlives it.
        if !matches!(parts.method, Method::GET | Method::HEAD) {
            self.forget_sessions();
        }
        let mut response = Response::new(axum::body::Body::from(reply.body));
        *response.status_mut() =
            StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        *response.headers_mut() = reply.headers;
        Ok(response)
    }
}

/// The header the listener writes the peer's address into, for better-auth's rate limits.
/// A client's own value is replaced, never trusted.
pub const CLIENT_IP: &str = "x-centinel-client-ip";

/// The account and administration routes, and better-auth's own.
pub fn routes(identity: Arc<Identity>) -> axum::Router {
    axum::Router::new()
        .route("/api/auth/{*rest}", any(auth))
        .route("/.well-known/{*rest}", any(auth))
        .route("/api/account", get(account))
        .route("/api/admin/users", get(list_users).post(change_access))
        .with_state(identity)
}

async fn auth(State(identity): State<Arc<Identity>>, request: Request) -> Response {
    let path = request.uri().path();
    // Only an approved account may hand its access to a client.
    if matches!(
        path,
        "/api/auth/oauth2/consent" | "/api/auth/oauth2/continue"
    ) {
        match identity.account(request.headers()).await {
            Ok(Some(account)) if account.approved() => {}
            Ok(_) => return denied(),
            Err(error) => return failed(error),
        }
    }
    identity.handle(request).await.unwrap_or_else(failed)
}

async fn account(State(identity): State<Arc<Identity>>, headers: HeaderMap) -> Response {
    match identity.account(&headers).await {
        Ok(account) => no_store(StatusCode::OK, json!({ "account": account })),
        Err(error) => failed(error),
    }
}

async fn administrator(
    identity: &Identity,
    headers: &HeaderMap,
) -> std::result::Result<Account, Refusal> {
    match identity.account(headers).await {
        Ok(Some(account)) if account.approved() && account.role() == Role::Admin => Ok(account),
        Ok(_) => Err(Refusal::Denied),
        Err(error) => Err(Refusal::Failed(error)),
    }
}

async fn list_users(State(identity): State<Arc<Identity>>, headers: HeaderMap) -> Response {
    if let Err(refused) = administrator(&identity, &headers).await {
        return refused.into_response();
    }
    match identity.users().await {
        Ok(users) => no_store(StatusCode::OK, json!({ "users": users })),
        Err(error) => failed(error),
    }
}

#[derive(Deserialize)]
struct AccessChange {
    id: Option<String>,
    access: Option<String>,
}

async fn change_access(
    State(identity): State<Arc<Identity>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if let Err(refused) = administrator(&identity, &headers).await {
        return refused.into_response();
    }
    if !from_origin(&headers, &identity.origin) {
        return error(StatusCode::FORBIDDEN, "Same-origin request required");
    }
    let change: AccessChange = serde_json::from_slice(&body).unwrap_or(AccessChange {
        id: None,
        access: None,
    });
    let (Some(id), Some(access @ ("approved" | "revoked"))) =
        (change.id.as_deref(), change.access.as_deref())
    else {
        return error(StatusCode::BAD_REQUEST, "Invalid access change");
    };
    match identity.member(id).await {
        Ok(None) => error(StatusCode::NOT_FOUND, "User not found"),
        Ok(Some(target)) if target.role() == Role::Admin => error(
            StatusCode::BAD_REQUEST,
            "The administrator cannot be revoked.",
        ),
        Ok(Some(_)) => match identity
            .set_access(id, access)
            .await
            .and(identity.member(id).await)
        {
            Ok(account) => no_store(StatusCode::OK, json!(account)),
            Err(error) => failed(error),
        },
        Err(error) => failed(error),
    }
}

/// Puts the asker's [`Role`] on a request to the API, and their [`Account`] on a request for
/// the page, or answers it here.
///
/// - `/mcp` takes a bearer token, and nothing else: an agent is not a browser.
/// - `/workspace` and `/ops` take a browser session, and nothing else: an agent's token
///   never reaches the routes that start collection. A write must come from this origin.
/// - The page needs a session, except its sign-in and consent screens and its assets.
pub async fn credential(
    State(identity): State<Arc<Identity>>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    let under = |prefix: &str| path == prefix || path.starts_with(&format!("{prefix}/"));
    if path == "/mcp" {
        match identity
            .bearer(request.method().as_str(), request.headers())
            .await
        {
            Ok(account) => {
                request.extensions_mut().insert(account.role());
            }
            Err(refused) => return refused.into_response(),
        }
    } else if under("/workspace") || under("/ops") {
        let account = match identity.account(request.headers()).await {
            Ok(Some(account)) => account,
            Ok(None) => return error(StatusCode::UNAUTHORIZED, "Sign in required"),
            Err(error) => return failed(error),
        };
        if !account.approved() {
            return denied();
        }
        if !matches!(*request.method(), Method::GET | Method::HEAD)
            && !from_origin(request.headers(), &identity.origin)
        {
            return error(StatusCode::FORBIDDEN, "Same-origin request required");
        }
        request.extensions_mut().insert(account.role());
    } else if under("/web")
        && !path.starts_with("/web/assets/")
        && !matches!(path, "/web/login" | "/web/consent")
    {
        match identity.account(request.headers()).await {
            Ok(Some(account)) if account.approved() => {
                request.extensions_mut().insert(account);
            }
            Ok(_) => {
                return (
                    StatusCode::FOUND,
                    [
                        (header::LOCATION, "/web/login"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                )
                    .into_response();
            }
            Err(error) => return failed(error),
        }
    }
    next.run(request).await
}

fn from_origin(headers: &HeaderMap, origin: &str) -> bool {
    headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) == Some(origin)
}

fn session_cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .map(str::trim)
        .find(|part| SESSION_COOKIES.iter().any(|name| part.starts_with(name)))
        .map(String::from)
}

fn read_or_create_secret(path: &Path) -> Result<String> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut file, 0o600);
    match file.open(path) {
        Ok(mut file) => {
            let mut random = [0u8; 48];
            getrandom::fill(&mut random)
                .map_err(|e| anyhow::anyhow!("generating the auth secret: {e}"))?;
            let secret: String = random.iter().map(|b| format!("{b:02x}")).collect();
            file.write_all(secret.as_bytes())?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error).with_context(|| format!("creating {}", path.display())),
    }
    std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))
}

fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

fn no_store(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn error(status: StatusCode, message: &str) -> Response {
    no_store(status, json!({ "error": message }))
}

fn denied() -> Response {
    error(StatusCode::FORBIDDEN, "Administrator approval is required.")
}

fn failed(error: impl Into<anyhow::Error>) -> Response {
    let error = error.into();
    tracing::error!(error = format!("{error:#}"), "identity");
    self::error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "The account store could not answer. The cause is in the server's log.",
    )
}
