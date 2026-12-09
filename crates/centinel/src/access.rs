//! The permissions shared by HTTP and MCP: what each role may do.
use axum::{
    Json,
    extract::Request,
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::json;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Admin,
}
impl Role {
    pub fn allows_op(self, name: &str) -> bool {
        self == Self::Admin || matches!(name, "search" | "read" | "list" | "download")
    }
}

/// What the asker's role may do. Their role is put on the request by
/// [`crate::identity::credential`], which answers who is asking; a request that reaches
/// the API without one was never identified, and is refused.
pub async fn authorize(request: Request, next: Next) -> Response {
    let Some(&role) = request.extensions().get::<Role>() else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if role != Role::Admin
        && request.uri().path().starts_with("/workspace/")
        && (!matches!(request.method().as_str(), "GET" | "HEAD")
            || !user_may_read(request.uri().path()))
    {
        return forbidden();
    }
    next.run(request).await
}

/// Every write under `/workspace` must come from this server's own origin: the page it
/// serves, not another site's script aimed at a loopback port. One rule on the router
/// ([`crate::http::router`]), so no handler asks and a new route cannot forget to.
///
/// Reads are open to any origin, and so is everything outside `/workspace` — the ops API
/// and MCP are authenticated by credential, not by where a browser stands.
pub async fn require_same_origin(request: Request, next: Next) -> Response {
    let write = !matches!(request.method().as_str(), "GET" | "HEAD");
    if write
        && request.uri().path().starts_with("/workspace/")
        && !crate::http::same_origin(request.headers())
    {
        return forbidden_origin();
    }
    next.run(request).await
}

fn forbidden_origin() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({ "error": "workspace mutations require a same-origin Origin and Host" })),
    )
        .into_response()
}

/// The `/workspace` paths a user may GET. Everything else under it is the administrator's,
/// and no user may write to any of it.
fn user_may_read(path: &str) -> bool {
    matches!(
        path,
        "/workspace/documents"
            | "/workspace/counts"
            | "/workspace/document"
            | "/workspace/original"
            | "/workspace/questions"
            | "/workspace/system"
            | "/workspace/source-hosts"
            | "/workspace/graph"
            | "/workspace/rolodex"
            | "/workspace/rolodex/person"
    ) || path.starts_with("/workspace/icons/")
        || path
            .strip_prefix("/workspace/graph/host/")
            .is_some_and(|host| !host.is_empty() && !host.contains('/'))
}

pub fn forbidden() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({"error": "Administrator permission required"})),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use centinel_core::{op::Ctx, store::Store};
    use std::sync::Arc;
    use tower::ServiceExt;

    /// One rule for every write under `/workspace`, whichever handler it reaches: from
    /// another origin it is refused before the handler runs, and a read is not asked.
    #[tokio::test]
    async fn a_workspace_write_from_another_origin_is_refused_for_every_route() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Arc::new(Ctx::new(Store::open(dir.path()).await.unwrap()));
        let app = crate::http::router(ctx).layer(axum::Extension(Role::Admin));
        let send = |method: &str, path: &str, origin: &str| {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header("host", "127.0.0.1:8787")
                .header("origin", origin)
                .header("content-type", "application/json")
                .body(Body::from("{\"questions\":[]}"))
                .unwrap();
            app.clone().oneshot(request)
        };
        for (method, path) in [
            ("PUT", "/workspace/questions"),
            ("POST", "/workspace/jobs/anything/stop"),
            ("POST", "/workspace/sources/tampa/enabled"),
            ("POST", "/workspace/graph/host/x.com/refuse"),
        ] {
            let refused = send(method, path, "https://evil.example").await.unwrap();
            assert_eq!(refused.status(), StatusCode::FORBIDDEN, "{method} {path}");
        }
        let own = send("PUT", "/workspace/questions", "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert_eq!(own.status(), StatusCode::OK);
        let read = send("GET", "/workspace/questions", "https://evil.example")
            .await
            .unwrap();
        assert_eq!(read.status(), StatusCode::OK, "a read is not a write");
    }

    #[tokio::test]
    async fn the_api_refuses_an_unidentified_request_and_enforces_roles() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Arc::new(Ctx::new(Store::open(dir.path()).await.unwrap()));
        let app = crate::http::router(ctx);
        const USER: Option<Role> = Some(Role::User);
        const ADMIN: Option<Role> = Some(Role::Admin);
        for (role, path, method, status) in [
            // Nobody put a role on these: identity never answered for them.
            (None, "/ops", "GET", 401),
            (None, "/workspace/questions", "GET", 401),
            (None, "/mcp", "POST", 401),
            (USER, "/workspace/questions", "GET", 200),
            (USER, "/workspace/counts", "GET", 200),
            (USER, "/workspace/counts", "POST", 403),
            (USER, "/workspace/questions", "PUT", 403),
            (USER, "/workspace/runs", "POST", 403),
            (USER, "/workspace/jobs/events", "GET", 403),
            // Icons and the host each source collects from: a user sees sources in Search,
            // so may read these. A 404 is the route answering, which is past the role check.
            (USER, "/workspace/icons/tampa.gov", "GET", 404),
            (USER, "/workspace/source-hosts", "GET", 200),
            (USER, "/workspace/graph", "GET", 200),
            (USER, "/workspace/rolodex", "GET", 200),
            // A 400 is the route answering — `name` is required — past the role check.
            (USER, "/workspace/rolodex/person", "GET", 400),
            (USER, "/workspace/rolodex/person", "POST", 403),
            (USER, "/workspace/graph/host/example.com", "GET", 200),
            (
                USER,
                "/workspace/graph/host/example.com/refuse",
                "POST",
                403,
            ),
            (USER, "/workspace/graph/host/example.com/allow", "POST", 403),
            (USER, "/workspace/icons/tampa.gov", "POST", 403),
            (USER, "/workspace/icons/tampa.gov", "PUT", 403),
            (USER, "/workspace/sources", "GET", 403),
            (USER, "/ops/doctor", "POST", 403),
            (ADMIN, "/workspace/questions", "PUT", 200),
        ] {
            let mut req = Request::builder()
                .method(method)
                .uri(path)
                .header("origin", "http://127.0.0.1:8787")
                .header("host", "127.0.0.1:8787")
                .header("content-type", "application/json")
                .body(Body::from("{\"questions\":[]}"))
                .unwrap();
            if let Some(role) = role {
                req.extensions_mut().insert(role);
            }
            let response = app.clone().oneshot(req).await.unwrap();
            assert_eq!(
                response.status().as_u16(),
                status,
                "{role:?} {method} {path}"
            );
        }
        for (role, expects_admin_fields) in [(Role::User, false), (Role::Admin, true)] {
            let req = Request::builder()
                .method("GET")
                .uri("/workspace/counts")
                .extension(role)
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body: serde_json::Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap())
                    .unwrap();
            assert!(body.get("documents").is_some());
            assert!(body.get("questions").is_some());
            assert_eq!(body.get("sources").is_some(), expects_admin_fields);
            assert_eq!(body.get("runs").is_some(), expects_admin_fields);
            assert_eq!(body.get("review_band").is_some(), expects_admin_fields);
        }
        for (method, params) in [
            ("tools/list", json!({})),
            ("tools/call", json!({"name":"doctor", "arguments":{}})),
        ] {
            let req = Request::builder()
                .method("POST")
                .uri("/mcp")
                .extension(Role::User)
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}).to_string(),
                ))
                .unwrap();
            let response = app.clone().oneshot(req).await.unwrap();
            let body: serde_json::Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap())
                    .unwrap();
            if method == "tools/list" {
                let tools = body["result"]["tools"].as_array().unwrap();
                assert!(tools.iter().any(|tool| tool["name"] == "search"));
                assert!(!tools.iter().any(|tool| tool["name"] == "doctor"));
            } else {
                assert!(body.get("error").is_some());
            }
        }
    }
}
