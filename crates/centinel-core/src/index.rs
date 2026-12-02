//! The search index: SQLite with FTS5.
//!
//! **Derived and disposable.** Delete `centinel.db` and it rebuilds from the blob pool
//! and the log in minutes (SPEC §5). Nothing here is truth.
//!
//! SQLite because FTS5 gives real BM25 — Postgres `ts_rank` does not — and because it is
//! a file rather than a service, which keeps the local-only constraint intact.
//!
//! ## Chunks and placements are separate tables
//!
//! A chunk is identified by the hash of its text, so the same passage appearing on fifty
//! pages is **one** row in `chunk` and fifty rows in `placement`. That is what stops a
//! site's boilerplate from crowding the index, and it means the eventual embedding step
//! embeds each distinct passage once rather than once per page.
//!
//! ## What the workspace decided is read, not kept
//!
//! Tags and exclusions live in `workspace/workspace.db`, which every connection here
//! attaches as `ws` (see [`crate::workspace`]). Search joins them; nothing here writes
//! them, and nothing here caches them, so a threshold moved in the workspace is what the
//! next query sees.

use std::collections::{BTreeMap, HashMap};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::chunk::{Chunk, HashSlice};
use crate::store::Store;
use crate::workspace::DocumentId;
use crate::workspace::classifications::Classifications;

/// Where a chunk was found, and everything needed to cite it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Placement {
    pub source: String,
    /// The address — a URL, a vendor id.
    pub resource: String,
    /// The original bytes as served. Evidentiary identity.
    pub blob_sha: String,
    /// The derived text blob this chunk came from.
    pub derived_sha: String,
    pub ordinal: usize,
    pub heading: String,
    pub char_start: usize,
    pub char_end: usize,
    pub observed_at: String,
    /// Which extraction pipeline produced the text.
    pub tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// A search result: a passage plus where it came from.
///
/// SPEC §6 requires results be ranked passages with full provenance, not document ids.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Hit {
    pub chunk_hash: String,
    pub text: String,
    /// Higher is better. FTS5's `bm25()` is negated so callers never have to remember
    /// that SQLite ranks ascending.
    pub score: f64,
    /// Every place this passage appears. Usually one; more when it is shared text.
    pub placements: Vec<Placement>,
    /// The tags on the document the first placement cites. Filled by the caller that
    /// decides which placement is primary — see `ops::search` — and empty until then.
    pub tags: Vec<String>,
}

/// What a search is narrowed to, beyond "included".
///
/// Both arms apply the same one: the keyword arm inside its SQL here, the vector arm
/// inside its Lance query (`vectors::VectorTable::nearest`), and the placements any hit
/// cites are filtered by it again on the way out — so a shared chunk never cites a
/// document the filter left out. Exclusion is not a field here because it is not a
/// choice: an excluded document is never in play for anyone.
#[derive(Clone, Copy, Debug, Default)]
pub struct Filter<'a> {
    /// Only placements in this source.
    pub source: Option<&'a str>,
    /// Every one of these must be on the placement's document. A yes-or-no question's id,
    /// or `choice:option`, as the workspace spells them.
    pub tags: &'a [String],
    /// None of these may be.
    pub not_tags: &'a [String],
}

/// The clauses that make placement `p` one the filter admits, each pushing its value onto
/// `values` in order. Inclusion first — the one condition nobody can turn off.
fn admits(filter: &Filter<'_>, values: &mut Vec<rusqlite::types::Value>) -> String {
    const ON_DOCUMENT: &str =
        "t.source=p.source AND t.resource=p.resource AND t.derived_sha=p.derived_sha";
    let mut sql = String::from(
        " AND NOT EXISTS (SELECT 1 FROM ws.excluded x WHERE x.source=p.source \
         AND x.resource=p.resource AND x.derived_sha=p.derived_sha)",
    );
    if let Some(source) = filter.source {
        sql.push_str(" AND p.source=?");
        values.push(source.to_owned().into());
    }
    for tag in filter.tags {
        sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM ws.tag t WHERE {ON_DOCUMENT} AND t.tag=?)"
        ));
        values.push(tag.clone().into());
    }
    for tag in filter.not_tags {
        sql.push_str(&format!(
            " AND NOT EXISTS (SELECT 1 FROM ws.tag t WHERE {ON_DOCUMENT} AND t.tag=?)"
        ));
        values.push(tag.clone().into());
    }
    sql
}

/// One slice of the index's placements as `embed` walks them: the documents once, and
/// each `(chunk_hash, document)` pair as an index into them. See
/// [`Index::placements_by_length`].
#[derive(Clone, Debug, Default)]
pub struct Placements {
    pub documents: Vec<DocumentId>,
    pub pairs: Vec<(String, u32)>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct IndexStats {
    pub chunks: usize,
    pub placements: usize,
    pub sources: usize,
    pub chars: usize,
}

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS meta (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chunk (
    id          INTEGER PRIMARY KEY,
    chunk_hash  TEXT NOT NULL UNIQUE,
    text        TEXT NOT NULL,
    chars       INTEGER NOT NULL
);

-- Covered `placements_by_length`'s `ORDER BY chars, id` when it read the whole corpus.
-- It reads a slice of the hash space now, by the placement key, and sorts the slice;
-- the index stays because dropping it rewrites a store's index file.
CREATE INDEX IF NOT EXISTS chunk_by_chars ON chunk(chars, id, chunk_hash);
-- Covers FTS5 rowid -> chunk_hash joins without reading `chunk.text` pages.
CREATE INDEX IF NOT EXISTS chunk_id_hash ON chunk(id, chunk_hash);

CREATE TABLE IF NOT EXISTS placement (
    chunk_hash  TEXT NOT NULL,
    source      TEXT NOT NULL,
    resource    TEXT NOT NULL,
    blob_sha    TEXT NOT NULL,
    derived_sha TEXT NOT NULL,
    ordinal     INTEGER NOT NULL,
    heading     TEXT NOT NULL,
    char_start  INTEGER NOT NULL,
    char_end    INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    tool        TEXT NOT NULL,
    title       TEXT,
    PRIMARY KEY (chunk_hash, source, resource, derived_sha, ordinal)
);

-- External-content FTS5: the text lives once, in `chunk`.
CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
    text,
    content='chunk',
    content_rowid='id',
    tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunk_ai AFTER INSERT ON chunk BEGIN
    INSERT INTO chunk_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS chunk_ad AFTER DELETE ON chunk BEGIN
    INSERT INTO chunk_fts(chunk_fts, rowid, text) VALUES('delete', old.id, old.text);
END;
"#;

/// Kept apart from [`SCHEMA`] because a migration that replaces `placement` drops these
/// with it, and the one copy is what stops the rebuilt table from quietly losing an index.
const PLACEMENT_INDEXES: &str = r#"
CREATE INDEX IF NOT EXISTS placement_by_chunk   ON placement(chunk_hash);
CREATE INDEX IF NOT EXISTS placement_by_source  ON placement(source);
CREATE INDEX IF NOT EXISTS placement_by_derived ON placement(derived_sha);
CREATE INDEX IF NOT EXISTS placement_by_blob    ON placement(blob_sha);

-- Serves the resume predicate in `ops::build_index`. The primary key leads with
-- `chunk_hash`, so it cannot answer "is this derived text already placed at this address".
CREATE INDEX IF NOT EXISTS placement_by_address ON placement(source, resource, derived_sha);
"#;

/// Tuning PRAGMAs for SQLite connections on `centinel.db` and `workspace.db`: keep WAL
/// commits at `NORMAL` on every connection (not just first-time schema creation), keep temp
/// sorts/tables in RAM, cap per-connection cache to 16 MiB (paired with 256 MiB mmap so
/// idle pooled connections stay light on memory-constrained hosts).
pub(crate) fn apply_pragmas(conn: &Connection) {
    let _ = conn.execute_batch(
        "PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16384;
         PRAGMA mmap_size = 268435456;",
    );
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FileId {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    created_nanos: Option<u128>,
}

fn file_id(path: &Path) -> Option<FileId> {
    let meta = std::fs::metadata(path).ok()?;
    let created_nanos = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(FileId {
            dev: meta.dev(),
            ino: meta.ino(),
            created_nanos,
        })
    }
    #[cfg(not(unix))]
    {
        Some(FileId { created_nanos })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PoolKey {
    path: PathBuf,
    file: FileId,
    attached_path: Option<PathBuf>,
    attached_file: Option<FileId>,
}

const MAX_POOLED_KEYS: usize = 6;
const MAX_CONNS_PER_KEY: usize = 3;

struct PoolBucket {
    conns: Vec<Connection>,
    last_used: Instant,
}

static SQLITE_POOL: LazyLock<Mutex<HashMap<PoolKey, PoolBucket>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// A checked-out SQLite connection that returns to [`SQLITE_POOL`] on drop so the page
/// cache and `prepare_cached` statements stay hot across requests.
pub(crate) struct PooledConn {
    key: Option<PoolKey>,
    conn: Option<Connection>,
}

impl PooledConn {
    pub(crate) fn owned(conn: Connection) -> Self {
        Self {
            key: None,
            conn: Some(conn),
        }
    }

    pub(crate) fn checkout(path: &Path, attached: Option<&Path>) -> Option<Self> {
        let key = PoolKey {
            path: path.to_path_buf(),
            file: file_id(path)?,
            attached_path: attached.map(Path::to_path_buf),
            attached_file: match attached {
                Some(p) => Some(file_id(p)?),
                None => None,
            },
        };
        let mut pool = SQLITE_POOL.lock().unwrap_or_else(|e| e.into_inner());
        let bucket = pool.get_mut(&key)?;
        let conn = bucket.conns.pop()?;
        bucket.last_used = Instant::now();
        Some(Self {
            key: Some(key),
            conn: Some(conn),
        })
    }

    pub(crate) fn poolable(conn: Connection, path: &Path, attached: Option<&Path>) -> Self {
        let key = file_id(path).and_then(|file| {
            let attached_file = match attached {
                Some(p) => Some(file_id(p)?),
                None => None,
            };
            Some(PoolKey {
                path: path.to_path_buf(),
                file,
                attached_path: attached.map(Path::to_path_buf),
                attached_file,
            })
        });
        Self {
            key,
            conn: Some(conn),
        }
    }
}

impl Deref for PooledConn {
    type Target = Connection;
    fn deref(&self) -> &Self::Target {
        self.conn.as_ref().expect("PooledConn active before drop")
    }
}

impl DerefMut for PooledConn {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.conn.as_mut().expect("PooledConn active before drop")
    }
}

impl Drop for PooledConn {
    fn drop(&mut self) {
        let Some(conn) = self.conn.take() else {
            return;
        };
        let Some(key) = self.key.take() else {
            return;
        };
        if !conn.is_autocommit() {
            return;
        }
        // Keep pooled connections clean of request-scoped temp tables.
        let _ = conn.execute_batch(
            "DROP TABLE IF EXISTS temp.matched_doc; DROP TABLE IF EXISTS temp.matched;",
        );
        // Only return if both the main file and attached file still exist with the same identity.
        if file_id(&key.path).as_ref() != Some(&key.file) {
            return;
        }
        if let Some(attached_path) = &key.attached_path
            && file_id(attached_path).as_ref() != key.attached_file.as_ref()
        {
            return;
        }
        let mut pool = SQLITE_POOL.lock().unwrap_or_else(|e| e.into_inner());
        if !pool.contains_key(&key)
            && pool.len() >= MAX_POOLED_KEYS
            && let Some(evict) = pool
                .iter()
                .min_by_key(|(_, b)| b.last_used)
                .map(|(k, _)| k.clone())
        {
            pool.remove(&evict);
        }
        let bucket = pool.entry(key).or_insert_with(|| PoolBucket {
            conns: Vec::new(),
            last_used: Instant::now(),
        });
        bucket.last_used = Instant::now();
        if bucket.conns.len() < MAX_CONNS_PER_KEY {
            bucket.conns.push(conn);
        }
    }
}

/// The shape of `placement`'s primary key, and the only thing versioned here.
///
/// `2` — the address joined the key. At `1` it was `(chunk_hash, derived_sha, ordinal)`,
/// which silently discarded every address after the first whenever two of them shared one
/// derived blob.
const SCHEMA_VERSION: i64 = 2;

/// The projections of the workspace's ledgers an older build kept in this file, rebuilt
/// on every open. Their facts live in `workspace/workspace.db` now, so a table found here
/// is dropped: it says nothing current, and a reader joining it would see a corpus with no
/// tags and no exclusions.
const RETIRED_PROJECTIONS: &str = r#"
DROP TABLE IF EXISTS workspace_exclusion;
DROP TABLE IF EXISTS workspace_tag;
DROP TABLE IF EXISTS workspace_classification;
DROP TABLE IF EXISTS workspace_current_key;
DROP TABLE IF EXISTS workspace_required_question;
DROP TABLE IF EXISTS workspace_review;
DROP TABLE IF EXISTS workspace_open_follow_up;
DELETE FROM meta WHERE key = 'workspace_decisions_fingerprint';
"#;

pub struct Index {
    conn: PooledConn,
}

impl Index {
    /// Opens (and migrates) the index at `path`, with the workspace's live state attached
    /// as `ws`. Reuses a pooled connection when the database and attached workspace are
    /// already current, keeping the 64 MiB page cache and prepared statements warm.
    pub fn open(path: impl AsRef<Path>) -> anyhow::Result<Self> {
        let path = path.as_ref();
        let ws_path = path
            .parent()
            .map(|root| Store::at(root).workspace_db_path());
        if let Some(root) = path.parent() {
            let store = Store::at(root);
            if let Some(conn) = PooledConn::checkout(path, ws_path.as_deref()) {
                Classifications::ensure_ready(&store)?;
                return Ok(Self { conn });
            }
        }
        let conn = Connection::open(path)?;
        // The web workspace and a rebuild share this file across processes; see
        // `workspace::open_index` for why a lock is waited on rather than failed on.
        conn.busy_timeout(crate::workspace::INDEX_BUSY_TIMEOUT)?;
        apply_pragmas(&conn);
        let index = Self {
            conn: PooledConn::owned(conn),
        };
        if !index.is_current() {
            index.conn.execute_batch(SCHEMA)?;
            index.migrate()?;
        }
        // The store root is the index file's directory; `Store` names the layout.
        if let Some(root) = path.parent() {
            Classifications::attach(&index.conn, &Store::at(root))?;
        }
        let mut index = index;
        if let Some(raw) = index.conn.conn.take() {
            index.conn = PooledConn::poolable(raw, path, ws_path.as_deref());
        }
        Ok(index)
    }

    /// True when the database is already at [`SCHEMA_VERSION`] with current indexes and no
    /// retired projection tables left behind. Checking this with read-only queries avoids
    /// taking a SQLite write lock (`DROP TABLE IF EXISTS`, `DELETE FROM meta`) on every
    /// read-only open.
    fn is_current(&self) -> bool {
        let recorded: Option<i64> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'schema_version'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
            .and_then(|v| v.parse().ok());
        if recorded != Some(SCHEMA_VERSION) {
            return false;
        }
        let has_indexes: bool = self
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'placement_by_blob')
                  AND EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'chunk_id_hash')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if !has_indexes {
            return false;
        }
        let has_retired: bool = self
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM meta WHERE key = 'workspace_decisions_fingerprint')
                 OR EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN (
                    'workspace_exclusion','workspace_tag','workspace_classification',
                    'workspace_current_key','workspace_required_question',
                    'workspace_review','workspace_open_follow_up'))",
                [],
                |r| r.get(0),
            )
            .unwrap_or(true);
        !has_retired
    }

    /// An in-memory index, for tests, with an empty in-memory `ws` beside it.
    pub fn in_memory() -> anyhow::Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA)?;
        let index = Self {
            conn: PooledConn::owned(conn),
        };
        index.migrate()?;
        Classifications::attach_in_memory(&index.conn)?;
        Ok(index)
    }

    /// Brings an older `placement` table up to [`SCHEMA_VERSION`], keeping its rows.
    ///
    /// `CREATE TABLE IF NOT EXISTS` cannot change a primary key, so a table written at
    /// version 1 keeps the narrow key until something replaces it. This does, by copy —
    /// **not** by dropping and re-deriving. The rows are still correct as far as they go;
    /// what version 1 got wrong is the addresses it never wrote, and those come back on the
    /// next `centinel index` now that the resume predicate asks about addresses. Re-deriving
    /// instead would leave every read path answering from an empty index until that run
    /// finished, which is a worse failure than the one being fixed.
    ///
    /// Chunk text is untouched, so no `chunk_hash` moves and no cached vector is orphaned.
    fn migrate(&self) -> anyhow::Result<()> {
        self.conn.execute_batch(RETIRED_PROJECTIONS)?;
        let recorded: Option<i64> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'schema_version'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .and_then(|v| v.parse().ok());

        if recorded == Some(SCHEMA_VERSION) {
            self.conn.execute_batch(PLACEMENT_INDEXES)?;
            self.conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS chunk_id_hash ON chunk(id, chunk_hash);",
            )?;
            return Ok(());
        }

        // An unversioned but *empty* table is a fresh one this build just created at the
        // current shape. Only a populated one was written by an older build.
        let populated: i64 =
            self.conn
                .query_row("SELECT EXISTS(SELECT 1 FROM placement)", [], |r| r.get(0))?;

        if recorded.is_none() && populated != 0 {
            self.conn.execute_batch(
                r#"
                CREATE TABLE placement_migrating (
                    chunk_hash  TEXT NOT NULL,
                    source      TEXT NOT NULL,
                    resource    TEXT NOT NULL,
                    blob_sha    TEXT NOT NULL,
                    derived_sha TEXT NOT NULL,
                    ordinal     INTEGER NOT NULL,
                    heading     TEXT NOT NULL,
                    char_start  INTEGER NOT NULL,
                    char_end    INTEGER NOT NULL,
                    observed_at TEXT NOT NULL,
                    tool        TEXT NOT NULL,
                    title       TEXT,
                    PRIMARY KEY (chunk_hash, source, resource, derived_sha, ordinal)
                );

                INSERT INTO placement_migrating
                SELECT chunk_hash, source, resource, blob_sha, derived_sha, ordinal,
                       heading, char_start, char_end, observed_at, tool, title
                FROM placement;

                DROP TABLE placement;
                ALTER TABLE placement_migrating RENAME TO placement;
                "#,
            )?;
        }

        self.conn.execute_batch(PLACEMENT_INDEXES)?;
        self.conn.execute(
            "INSERT INTO meta (key, value) VALUES ('schema_version', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![SCHEMA_VERSION.to_string()],
        )?;
        Ok(())
    }

    /// Opens a write batch: one transaction covering however many rows the caller adds.
    ///
    /// **A batch holds whole documents.** A commit here is a WAL checkpoint and an FTS5
    /// index flush, and FTS5 is built to accumulate rows and flush in bulk — so committing
    /// once per row does not merely pay the commit cost 450,000 times, it defeats the
    /// design of the thing being written to, and once per document still pays it once per
    /// page. Several documents' rows in one transaction is safe because
    /// [`Self::has_placement`] subtracts placements *per address*: a batch lost to a crash
    /// is documents the next run simply redoes.
    pub fn batch(&mut self) -> anyhow::Result<Batch<'_>> {
        Ok(Batch {
            tx: self.conn.transaction()?,
        })
    }

    /// Inserts a chunk and one placement, in a transaction of its own.
    ///
    /// Convenience over [`Self::batch`] for a caller with one row to write. Anything
    /// writing a whole document should open a batch instead — see its note.
    pub fn insert(&mut self, chunk: &Chunk, placement: &Placement) -> anyhow::Result<bool> {
        let mut batch = self.batch()?;
        let body_is_new = batch.insert(chunk, placement)?;
        batch.commit()?;
        Ok(body_is_new)
    }

    /// How many documents of each source are in the index, by source id. A document is
    /// an address, whichever of its texts is placed.
    pub fn documents_by_source(&self) -> anyhow::Result<BTreeMap<String, usize>> {
        // When `workspace_document` is already built and clean, it holds one row per
        // distinct `(source, resource)` with an index on `source` — an index-only scan
        // instead of deduplicating millions of chunk placements.
        let clean: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM workspace_meta WHERE key = 'documents_dirty'",
                [],
                |r| r.get(0),
            )
            .ok();
        let sql = if clean.as_deref() == Some("0") {
            "SELECT source, COUNT(*) FROM workspace_document GROUP BY source"
        } else {
            "SELECT source, COUNT(*) FROM (SELECT DISTINCT source, resource FROM placement)
             GROUP BY source"
        };
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as usize)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Fast index lookup of a placement matching a full `blob_sha` (and optional `source`).
    /// Returns `(source, resource, blob_sha, tool)`.
    pub fn placement_by_blob(
        &self,
        blob_sha: &str,
        source: Option<&str>,
    ) -> anyhow::Result<Option<(String, String, String, String)>> {
        let row = match source {
            Some(src) => self
                .conn
                .query_row(
                    "SELECT source, resource, blob_sha, tool FROM placement
                     WHERE blob_sha = ?1 AND source = ?2 LIMIT 1",
                    params![blob_sha, src],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?,
            None => self
                .conn
                .query_row(
                    "SELECT source, resource, blob_sha, tool FROM placement
                     WHERE blob_sha = ?1 LIMIT 1",
                    params![blob_sha],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?,
        };
        Ok(row)
    }

    /// The chunk geometry this index's hashes were built with, if it has been recorded.
    ///
    /// A `chunk_hash` is the hash of the chunk's *text*, and the text is decided by the
    /// geometry — so re-chunking at a different size produces a wholly different set of
    /// hashes. Nothing in the index or the vector table can tell the two sets apart, so
    /// mixing them leaves the old chunks in place and re-embeds the entire corpus.
    /// Recording the geometry is what makes that a question the caller gets asked
    /// instead of a bill they get later.
    pub fn geometry(&self) -> anyhow::Result<Option<(usize, usize)>> {
        let read = |key: &str| -> anyhow::Result<Option<usize>> {
            let v: Option<String> = self
                .conn
                .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
                .optional()?;
            Ok(v.and_then(|v| v.parse().ok()))
        };
        Ok(match (read("target_chars")?, read("overlap_chars")?) {
            (Some(t), Some(o)) => Some((t, o)),
            _ => None,
        })
    }

    pub fn set_geometry(&self, target_chars: usize, overlap_chars: usize) -> anyhow::Result<()> {
        for (key, value) in [
            ("target_chars", target_chars),
            ("overlap_chars", overlap_chars),
        ] {
            self.conn.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value.to_string()],
            )?;
        }
        Ok(())
    }

    /// True when this derived text is already placed at this address.
    ///
    /// Keyed on the **address**, not on the derived blob alone. One derived blob can be
    /// the extracted text of many addresses — two proclamations issued on the same day
    /// reduce to the same bytes, a PDF is linked from two pages — and `WHERE derived_sha =
    /// ?` calls the second address done the moment the first is written. On the corpus that
    /// found this, that silently dropped 285 of 1005 pages: collected, extracted, and
    /// absent from every search, with another page's URL cited in place of each.
    pub fn has_placement(
        &self,
        source: &str,
        resource: &str,
        derived_sha: &str,
    ) -> anyhow::Result<bool> {
        has_placement(&self.conn, source, resource, derived_sha)
    }

    /// Per source, how many documents hold any of these phrases word for word — every one,
    /// unranked.
    ///
    /// Not [`Self::search`], which answers *which passages best fit a question*: it ranks,
    /// stops at a limit, and matches each word anywhere in a chunk. This answers *where
    /// does this name appear at all*, so a phrase is matched as a phrase and nothing is
    /// cut. A document is an address, so two pages with identical text are two. No
    /// workspace filter either: a page the classifier set aside as junk still names
    /// whoever it names.
    ///
    /// `sources` narrows it to those, in the query rather than after it: a common name over
    /// one source should not pay for every source's matches. Empty means every source.
    pub fn sources_naming(
        &self,
        phrases: &[String],
        sources: &[String],
    ) -> anyhow::Result<BTreeMap<String, usize>> {
        let expr = phrases
            .iter()
            .map(|p| p.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|p| !p.is_empty())
            // A phrase is one double-quoted string in FTS5; a quote inside it is doubled.
            .map(|p| format!("\"{}\"", p.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" OR ");
        if expr.is_empty() {
            return Ok(BTreeMap::new());
        }
        let only = match sources.len() {
            0 => String::new(),
            n => format!(" AND p.source IN ({})", vec!["?"; n].join(", ")),
        };
        let mut stmt = self.conn.prepare(&format!(
            "SELECT p.source, COUNT(DISTINCT p.resource)
             FROM chunk_fts
             JOIN chunk c ON c.id = chunk_fts.rowid
             JOIN placement p ON p.chunk_hash = c.chunk_hash
             WHERE chunk_fts MATCH ?{only}
             GROUP BY p.source"
        ))?;
        let values = std::iter::once(&expr).chain(sources);
        let rows = stmt.query_map(rusqlite::params_from_iter(values), |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// BM25 search over the chunks with a placement the filter admits.
    ///
    /// Takes top-K rowids from `chunk_fts` by `bm25` before joining `chunk` and checking
    /// placements/exclusions so broad terms do not read hundreds of thousands of chunk text
    /// pages. Widens automatically if the filter starves the candidate window, falling back
    /// to an unbounded scan only if every widened window is still short.
    pub fn search(
        &self,
        query: &str,
        limit: usize,
        filter: &Filter<'_>,
    ) -> anyhow::Result<Vec<Hit>> {
        let match_expr = to_fts_query(query);
        if match_expr.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        let mut filter_values: Vec<rusqlite::types::Value> = Vec::new();
        let admits = admits(filter, &mut filter_values);

        // When no narrow source/tag filter is active, take top-K FTS5 rowids by bm25 before
        // touching `chunk.text` pages, widening at most once if exclusions shrink the window.
        // Narrow filters go straight to the unbounded query so selective filters never pay
        // redundant bounded passes.
        let mut ranked: Vec<(String, String, f64)> = Vec::new();
        let has_narrow_filter =
            filter.source.is_some() || !filter.tags.is_empty() || !filter.not_tags.is_empty();
        let mut solved = false;

        if !has_narrow_filter {
            let bounded_sql = format!(
                "WITH top_fts AS (
                     SELECT rowid, bm25(chunk_fts) AS bm
                     FROM chunk_fts
                     WHERE chunk_fts MATCH ?
                     ORDER BY bm25(chunk_fts)
                     LIMIT ?
                 )
                 SELECT c.chunk_hash, c.text, -top_fts.bm AS score
                 FROM top_fts
                 JOIN chunk c ON c.id = top_fts.rowid
                 WHERE EXISTS (SELECT 1 FROM placement p WHERE p.chunk_hash = c.chunk_hash{admits})
                 ORDER BY top_fts.bm
                 LIMIT ?"
            );
            let mut window = (limit.saturating_mul(4)).max(250);
            for _ in 0..2 {
                let mut values: Vec<rusqlite::types::Value> =
                    Vec::with_capacity(filter_values.len() + 3);
                values.push(match_expr.clone().into());
                values.push((window as i64).into());
                values.extend(filter_values.iter().cloned());
                values.push((limit as i64).into());

                let mut stmt = self.conn.prepare_cached(&bounded_sql)?;
                let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, f64>(2)?,
                    ))
                })?;
                ranked = rows.collect::<Result<Vec<_>, _>>()?;
                if ranked.len() >= limit {
                    solved = true;
                    break;
                }
                let raw_count: i64 = self.conn.query_row(
                    "SELECT COUNT(*) FROM (SELECT 1 FROM chunk_fts WHERE chunk_fts MATCH ? LIMIT ?)",
                    params![&match_expr, window as i64],
                    |r| r.get(0),
                )?;
                if (raw_count as usize) < window {
                    solved = true;
                    break;
                }
                window = window.saturating_mul(8);
            }
        }

        if !solved {
            let mut values: Vec<rusqlite::types::Value> =
                Vec::with_capacity(filter_values.len() + 2);
            values.push(match_expr.into());
            values.extend(filter_values);
            values.push((limit as i64).into());
            let sql = format!(
                "SELECT c.chunk_hash, c.text, -bm25(chunk_fts) AS score
                 FROM chunk_fts
                 JOIN chunk c ON c.id = chunk_fts.rowid
                 WHERE chunk_fts MATCH ?
                   AND EXISTS (SELECT 1 FROM placement p WHERE p.chunk_hash = c.chunk_hash{admits})
                 ORDER BY bm25(chunk_fts)
                 LIMIT ?"
            );
            let mut stmt = self.conn.prepare_cached(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, f64>(2)?,
                ))
            })?;
            ranked = rows.collect::<Result<Vec<_>, _>>()?;
        }

        // Hydrated in one query rather than one per row, under the same filter: a chunk
        // the filter admitted through one placement must not cite another the filter
        // left out.
        let hashes: Vec<String> = ranked.iter().map(|(h, _, _)| h.clone()).collect();
        let mut placements = self.placements_ofs(&hashes, filter)?;

        Ok(ranked
            .into_iter()
            .map(|(chunk_hash, text, score)| Hit {
                placements: placements.remove(&chunk_hash).unwrap_or_default(),
                chunk_hash,
                text,
                score,
                tags: Vec::new(),
            })
            .collect())
    }

    /// Every chunk hash in the index.
    ///
    /// Hashes only, not text: this answers "what exists?" so that `embed` can subtract
    /// what is already cached. Pulling the text too would load hundreds of megabytes to
    /// compute a set difference.
    pub fn chunk_hashes(&self) -> anyhow::Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT chunk_hash FROM chunk ORDER BY id")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Every chunk in `slice` placed in a document — of `source`, or of any — shortest
    /// text first, each document named once and the placements pointing at it.
    ///
    /// The order `embed` wants its work list in. A batch decodes as physical passes of
    /// whole sequences, so texts of one length pack them evenly — and the oversized
    /// tail, each of which forces its whole group through a bespoke context, arrives
    /// together at the end instead of taxing every group it would otherwise visit. The
    /// placements of one chunk are adjacent, so a chunk is embedded once for all of them.
    /// The order is free to vary: resumability is a set difference against the vector
    /// table, not a cursor into this list.
    ///
    /// A slice and not the corpus, because the sort is held in memory (`temp_store =
    /// MEMORY`) and so is what comes back. No `DISTINCT` for the same reason: it is a
    /// second sort of every row. A chunk placed at two ordinals of one document comes
    /// back as two adjacent rows, and the second is dropped here.
    ///
    /// Documents are interned because a corpus has thirty placements per document, and
    /// each carrying three strings is memory the machine doing the embedding wants.
    pub fn placements_by_length(
        &self,
        slice: HashSlice,
        source: Option<&str>,
    ) -> anyhow::Result<Placements> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT p.chunk_hash, p.source, p.resource, p.derived_sha
             FROM placement p JOIN chunk c ON c.chunk_hash = p.chunk_hash
             WHERE {}{}
             ORDER BY c.chars, c.id, p.source, p.resource, p.derived_sha",
            slice.predicate("p.chunk_hash"),
            match source {
                Some(_) => " AND p.source = ?1",
                None => "",
            },
        ))?;
        let mut rows = stmt.query(rusqlite::params_from_iter(source))?;
        let mut out = Placements::default();
        let mut interned: HashMap<DocumentId, u32> = HashMap::new();
        while let Some(row) = rows.next()? {
            let chunk_hash: String = row.get(0)?;
            let id = DocumentId {
                source: row.get(1)?,
                resource: row.get(2)?,
                derived_sha: row.get(3)?,
            };
            let document = match interned.get(&id) {
                Some(&document) => document,
                None => {
                    let document = out.documents.len() as u32;
                    out.documents.push(id.clone());
                    interned.insert(id, document);
                    document
                }
            };
            if out
                .pairs
                .last()
                .is_some_and(|(hash, last)| *last == document && *hash == chunk_hash)
            {
                continue;
            }
            out.pairs.push((chunk_hash, document));
        }
        Ok(out)
    }

    /// Whether anything is placed — in `source`, or in any source.
    pub fn has_placements(&self, source: Option<&str>) -> anyhow::Result<bool> {
        let sql = match source {
            Some(_) => "SELECT EXISTS (SELECT 1 FROM placement WHERE source = ?1)",
            None => "SELECT EXISTS (SELECT 1 FROM placement)",
        };
        Ok(self
            .conn
            .query_row(sql, rusqlite::params_from_iter(source), |r| r.get(0))?)
    }

    /// The distinct chunks placed in one document — the rows the vector table holds for
    /// it.
    pub fn chunk_hashes_of(&self, document: &DocumentId) -> anyhow::Result<Vec<String>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT DISTINCT chunk_hash FROM placement WHERE source=?1 AND resource=?2 AND derived_sha=?3",
        )?;
        let rows = stmt.query_map(
            params![document.source, document.resource, document.derived_sha],
            |r| r.get::<_, String>(0),
        )?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// The text of specific chunks, in the order requested.
    ///
    /// Batched deliberately — `embed` walks the corpus a batch at a time so that only a
    /// batch's worth of text is resident, however large the corpus.
    pub fn chunk_texts(&self, hashes: &[String]) -> anyhow::Result<Vec<String>> {
        let mut found = self.texts_of(hashes)?;
        // In the order requested, and still an error rather than a gap: `embed` pairs
        // these with the hashes it asked for, so a silent hole would attach a vector to
        // the wrong chunk.
        hashes
            .iter()
            .map(|h| {
                found
                    .remove(h)
                    .ok_or_else(|| anyhow::anyhow!("chunk {h} is not in the index"))
            })
            .collect()
    }

    /// The text of whichever of `hashes` the index holds, by hash. A hash it does not hold
    /// is simply absent — for `embed --adopt`, which samples stored vectors and has no way
    /// to know which of them belong to chunks the index has since dropped.
    pub fn texts_of(&self, hashes: &[String]) -> anyhow::Result<HashMap<String, String>> {
        let mut found: HashMap<String, String> = HashMap::new();
        if hashes.is_empty() {
            return Ok(found);
        }
        // One `IN (…)` — a statement per hash was the shape this batched signature existed
        // to avoid, and `fuse` calls `chunk_texts` with a single hash per vector-only
        // survivor, which made it a round trip each.
        let holes = std::iter::repeat_n("?", hashes.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("SELECT chunk_hash, text FROM chunk WHERE chunk_hash IN ({holes})");

        let mut stmt = self.conn.prepare(&sql)?;
        let params: Vec<&dyn rusqlite::ToSql> =
            hashes.iter().map(|h| h as &dyn rusqlite::ToSql).collect();
        let rows = stmt.query_map(params.as_slice(), |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (hash, text) = row?;
            found.insert(hash, text);
        }
        Ok(found)
    }

    /// The tags on one document, for the result that cites it.
    ///
    /// `prepare_cached`, like `placements_of`: this runs once per hit handed to the
    /// reranker, which is forty times a query.
    pub fn document_tags(
        &self,
        source: &str,
        resource: &str,
        derived_sha: &str,
    ) -> anyhow::Result<Vec<String>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT DISTINCT tag FROM ws.tag
             WHERE source=?1 AND resource=?2 AND derived_sha=?3 ORDER BY tag",
        )?;
        let rows = stmt.query_map(params![source, resource, derived_sha], |r| {
            r.get::<_, String>(0)
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Batched tag lookup for several documents in a single SQL query.
    pub fn document_tags_batch(
        &self,
        docs: &[DocumentId],
    ) -> anyhow::Result<HashMap<DocumentId, Vec<String>>> {
        let mut out: HashMap<DocumentId, Vec<String>> = HashMap::new();
        if docs.is_empty() {
            return Ok(out);
        }
        let mut values: Vec<rusqlite::types::Value> = Vec::with_capacity(docs.len() * 3);
        let mut clauses = Vec::with_capacity(docs.len());
        for doc in docs {
            clauses.push("(source=? AND resource=? AND derived_sha=?)");
            values.push(doc.source.clone().into());
            values.push(doc.resource.clone().into());
            values.push(doc.derived_sha.clone().into());
        }
        let sql = format!(
            "SELECT DISTINCT source, resource, derived_sha, tag FROM ws.tag
             WHERE {} ORDER BY tag",
            clauses.join(" OR ")
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |r| {
            Ok((
                DocumentId {
                    source: r.get(0)?,
                    resource: r.get(1)?,
                    derived_sha: r.get(2)?,
                },
                r.get::<_, String>(3)?,
            ))
        })?;
        for row in rows {
            let (doc, tag) = row?;
            out.entry(doc).or_default().push(tag);
        }
        Ok(out)
    }

    /// Where a chunk sits, everywhere the filter admits it.
    ///
    /// `prepare_cached` because the hybrid arms reach 100 deep each, so this runs a
    /// hundred times per query rather than the ten it did when `search` was the only
    /// caller and took `limit` directly. Compiling the same statement each time measured
    /// 1.11 ms against 0.61 ms per query on a 460,000-placement corpus — small beside a
    /// reranker pass, and free to not pay. The filter changes the statement's text, and
    /// the cache is keyed by it, so each shape of filter is compiled once.
    pub fn placements_of(
        &self,
        chunk_hash: &str,
        filter: &Filter<'_>,
    ) -> anyhow::Result<Vec<Placement>> {
        let mut values: Vec<rusqlite::types::Value> = vec![chunk_hash.to_owned().into()];
        let admits = admits(filter, &mut values);
        let sql = format!(
            "SELECT source, resource, blob_sha, derived_sha, ordinal, heading,
                    char_start, char_end, observed_at, tool, title
             FROM placement p WHERE chunk_hash = ?{admits}
             ORDER BY source, resource"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |r| {
            Ok(Placement {
                source: r.get(0)?,
                resource: r.get(1)?,
                blob_sha: r.get(2)?,
                derived_sha: r.get(3)?,
                ordinal: r.get::<_, i64>(4)? as usize,
                heading: r.get(5)?,
                char_start: r.get::<_, i64>(6)? as usize,
                char_end: r.get::<_, i64>(7)? as usize,
                observed_at: r.get(8)?,
                tool: r.get(9)?,
                title: r.get(10)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Where each of several chunks sits — the batched form of [`Self::placements_of`].
    ///
    /// One `IN (…)` instead of one round trip per chunk. Both retrieval arms reach
    /// `ARM_DEPTH` deep, so the caller-per-hit version ran a hundred statements per query
    /// on the way to a result that keeps forty of them. A chunk with no placement the
    /// filter admits is simply absent from the map, which is the same answer an empty
    /// `Vec` gave.
    pub fn placements_ofs(
        &self,
        hashes: &[String],
        filter: &Filter<'_>,
    ) -> anyhow::Result<HashMap<String, Vec<Placement>>> {
        if hashes.is_empty() {
            return Ok(HashMap::new());
        }
        let holes = std::iter::repeat_n("?", hashes.len())
            .collect::<Vec<_>>()
            .join(",");
        let mut values: Vec<rusqlite::types::Value> =
            hashes.iter().map(|h| h.clone().into()).collect();
        let admits = admits(filter, &mut values);
        let sql = format!(
            "SELECT chunk_hash, source, resource, blob_sha, derived_sha, ordinal, heading,
                    char_start, char_end, observed_at, tool, title
             FROM placement p WHERE chunk_hash IN ({holes}){admits}
             ORDER BY source, resource"
        );

        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |r| {
            Ok((
                r.get::<_, String>(0)?,
                Placement {
                    source: r.get(1)?,
                    resource: r.get(2)?,
                    blob_sha: r.get(3)?,
                    derived_sha: r.get(4)?,
                    ordinal: r.get::<_, i64>(5)? as usize,
                    heading: r.get(6)?,
                    char_start: r.get::<_, i64>(7)? as usize,
                    char_end: r.get::<_, i64>(8)? as usize,
                    observed_at: r.get(9)?,
                    tool: r.get(10)?,
                    title: r.get(11)?,
                },
            ))
        })?;

        let mut out: HashMap<String, Vec<Placement>> = HashMap::new();
        for row in rows {
            let (hash, placement) = row?;
            out.entry(hash).or_default().push(placement);
        }
        Ok(out)
    }

    /// Every figure about the index, including the expensive one.
    ///
    /// For `index`, which reports on the store it just built. Summing `chars` reads every
    /// row — 6.0 s cold on a 397,830-chunk corpus holding 330 MB of text — so nothing
    /// that answers a query asks for this. Not even the count alone: a `COUNT(*)` over
    /// the chunks measured 99 s cold at 21.7 million, which is why `search` no longer
    /// reports the corpus size and `embed --dry-run` is where coverage is read.
    pub fn stats(&self) -> anyhow::Result<IndexStats> {
        let (chunks, chars): (i64, i64) = self.conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(chars), 0) FROM chunk",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let placements: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM placement", [], |r| r.get(0))?;
        let sources: i64 =
            self.conn
                .query_row("SELECT COUNT(DISTINCT source) FROM placement", [], |r| {
                    r.get(0)
                })?;
        Ok(IndexStats {
            chunks: chunks as usize,
            placements: placements as usize,
            sources: sources as usize,
            chars: chars as usize,
        })
    }

    /// Drops everything. The index is derived, so this costs a rebuild and nothing else.
    pub fn clear(&mut self) -> anyhow::Result<()> {
        self.conn
            .execute_batch("DELETE FROM placement; DELETE FROM chunk;")?;
        Ok(())
    }

    /// Drops one Source's placements, and any chunk left with none.
    ///
    /// Exists because `--rebuild --source tampa` clearing the *whole* index is a
    /// surprise: a flag scoped by `--source` must not delete beyond it. Rebuilding the
    /// others costs only time, but silently making a caller re-index a corpus they did
    /// not name is the kind of thing that is noticed much later.
    ///
    /// Chunks are shared across placements — that is §6's boilerplate-collapsing property
    /// — so a chunk is removed only once nothing points at it any more.
    pub fn clear_source(&mut self, source: &str) -> anyhow::Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM placement WHERE source = ?1", [source])?;
        tx.execute(
            "DELETE FROM chunk WHERE chunk_hash NOT IN (SELECT chunk_hash FROM placement)",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }
}

/// [`Index::has_placement`], on whichever handle is asking: the index, or a batch that has
/// rows of its own not yet committed.
fn has_placement(
    conn: &Connection,
    source: &str,
    resource: &str,
    derived_sha: &str,
) -> anyhow::Result<bool> {
    // `prepare_cached`, because this runs once per (derivation × address) on the
    // indexing path — the same reason `Batch::insert` is cached. `query_row` compiles
    // its SQL afresh every call, and this is the hottest statement `index` issues.
    let mut stmt = conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM placement
                       WHERE source = ?1 AND resource = ?2 AND derived_sha = ?3)",
    )?;
    let n: i64 = stmt.query_row(params![source, resource, derived_sha], |r| r.get(0))?;
    Ok(n != 0)
}

/// Rows on their way into the index, under one transaction. Dropped without
/// [`Self::commit`], it rolls back — which is `rusqlite`'s default and the one we want.
pub struct Batch<'a> {
    tx: rusqlite::Transaction<'a>,
}

impl Batch<'_> {
    /// [`Index::has_placement`], counting the rows this batch has added and not yet
    /// committed. A batch spanning several documents asks here, so the second document to
    /// place a text at an address sees the first.
    pub fn has_placement(
        &self,
        source: &str,
        resource: &str,
        derived_sha: &str,
    ) -> anyhow::Result<bool> {
        has_placement(&self.tx, source, resource, derived_sha)
    }

    /// Adds a chunk and one placement. Answers whether the chunk *body* was new.
    ///
    /// The body is written once; a repeat of the same text from another page adds only a
    /// placement row. The return value is what `ON CONFLICT DO NOTHING` already knows —
    /// one row changed means the body had not been seen before. Reporting it is not a
    /// convenience: the caller's alternative is counting the table before and after, and
    /// [`Index::stats`] is three full scans, which per chunk makes indexing quadratic in
    /// the size of the corpus.
    ///
    /// `prepare_cached` because these two statements are the hottest SQL in the codebase
    /// and `Connection::execute` re-parses its SQL on every call. The cache lives on the
    /// connection, so it outlives any one batch.
    pub fn insert(&mut self, chunk: &Chunk, placement: &Placement) -> anyhow::Result<bool> {
        let body_is_new = self
            .tx
            .prepare_cached(
                "INSERT INTO chunk (chunk_hash, text, chars) VALUES (?1, ?2, ?3)
                 ON CONFLICT(chunk_hash) DO NOTHING",
            )?
            .execute(params![
                chunk.chunk_hash,
                chunk.text,
                chunk.text.chars().count() as i64
            ])?
            == 1;

        self.tx
            .prepare_cached(
                "INSERT INTO placement
                   (chunk_hash, source, resource, blob_sha, derived_sha, ordinal,
                    heading, char_start, char_end, observed_at, tool, title)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
                 ON CONFLICT(chunk_hash, source, resource, derived_sha, ordinal) DO NOTHING",
            )?
            .execute(params![
                chunk.chunk_hash,
                placement.source,
                placement.resource,
                placement.blob_sha,
                placement.derived_sha,
                chunk.ordinal as i64,
                chunk.heading,
                chunk.char_start as i64,
                chunk.char_end as i64,
                placement.observed_at,
                placement.tool,
                placement.title,
            ])?;

        Ok(body_is_new)
    }

    pub fn commit(self) -> anyhow::Result<()> {
        self.tx.commit()?;
        Ok(())
    }
}

/// Turns user input into a safe FTS5 MATCH expression.
///
/// Every term is double-quoted. FTS5's query language treats `-`, `*`, `:`, `^`, `(`,
/// `)` and `NEAR` as syntax, so a user searching `budget-2026` or `AT&T` would otherwise
/// get a parse error rather than results. Quoting makes each term a literal phrase.
pub fn to_fts_query(input: &str) -> String {
    input
        .split_whitespace()
        // Quotes are the escape mechanism, so they cannot survive inside a term.
        .map(|t| t.replace('"', " "))
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\""))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chunk::{ChunkConfig, chunk_markdown};

    fn placement(source: &str, resource: &str, derived: &str) -> Placement {
        Placement {
            source: source.into(),
            resource: resource.into(),
            blob_sha: "aa".repeat(32),
            derived_sha: derived.into(),
            ordinal: 0,
            heading: String::new(),
            char_start: 0,
            char_end: 0,
            observed_at: "2026-08-03T00:00:00Z".into(),
            tool: "dom_smoothie+htmd".into(),
            title: Some("A page".into()),
        }
    }

    fn indexed(docs: &[(&str, &str)]) -> Index {
        let mut idx = Index::in_memory().unwrap();
        for (i, (url, md)) in docs.iter().enumerate() {
            let derived = format!("{:064x}", i);
            for c in chunk_markdown(md, &ChunkConfig::default()) {
                idx.insert(&c, &placement("tampa", url, &derived)).unwrap();
            }
        }
        idx
    }

    /// Where a name appears at all: as a phrase, in every source, each address once — and
    /// not a page that has both words apart, which is the match `search` would make.
    #[test]
    fn a_name_is_found_as_a_phrase_in_every_source_that_holds_it() {
        let mut idx = indexed(&[
            (
                "https://www.tampa.gov/minutes",
                "Council Member Luis Viera moved to approve.",
            ),
            (
                "https://www.tampa.gov/agenda",
                "Luis Viera, District 7. Seconded by Luis Viera.",
            ),
            (
                "https://www.tampa.gov/other",
                "Luis spoke. Later, Viera abstained.",
            ),
        ]);
        for c in chunk_markdown(
            "Viera, Luis — interview transcript.",
            &ChunkConfig::default(),
        ) {
            idx.insert(
                &c,
                &placement("cttv", "https://youtube.com/watch?v=1", &"7".repeat(64)),
            )
            .unwrap();
        }

        let names = ["Luis Viera".to_string(), "Viera, Luis".to_string()];
        let found = idx.sources_naming(&names, &[]).unwrap();
        assert_eq!(
            found,
            BTreeMap::from([("cttv".to_string(), 1), ("tampa".to_string(), 2)])
        );
        // Narrowed to one source in the query, not filtered after it.
        assert_eq!(
            idx.sources_naming(&names, &["cttv".to_string()]).unwrap(),
            BTreeMap::from([("cttv".to_string(), 1)])
        );
        assert!(idx.sources_naming(&[" ".into()], &[]).unwrap().is_empty());
    }

    /// The work-list order `embed` batches by, a slice of the hash space at a time: texts
    /// of one length ride together, the long tail comes last, a chunk's placements sit
    /// together, a chunk at two ordinals of one document is one placement, and the
    /// slices between them hold every other placement exactly once.
    #[test]
    fn placements_by_length_run_shortest_first_with_a_chunks_documents_together() {
        // More passages than slices, so some slice holds several and its order is tested.
        let docs: Vec<(String, String)> = (0..40)
            .map(|i| {
                (
                    format!("https://example.gov/{i}"),
                    format!("Passage {i}. {}", "word ".repeat((i * 7) % 40)),
                )
            })
            .collect();
        let refs: Vec<(&str, &str)> = docs.iter().map(|(u, m)| (u.as_str(), m.as_str())).collect();
        let mut idx = indexed(&refs);
        // One short passage under two addresses, and twice in the second: one chunk,
        // three rows, two placements.
        let tiny = chunk_markdown("Tiny.", &ChunkConfig::default()).remove(0);
        let derived = "9".repeat(64);
        for resource in ["https://example.gov/short", "https://example.gov/short-too"] {
            idx.insert(&tiny, &placement("tampa", resource, &derived))
                .unwrap();
        }
        // The ordinal a row is stored at is the chunk's, not the placement's.
        idx.insert(
            &Chunk {
                ordinal: 1,
                ..tiny.clone()
            },
            &placement("tampa", "https://example.gov/short-too", &derived),
        )
        .unwrap();
        assert_eq!(
            idx.stats().unwrap().placements,
            43,
            "three rows for the short passage"
        );

        let mut placed = 0;
        let mut ordered = 0;
        for slice in HashSlice::all() {
            let placements = idx.placements_by_length(slice, None).unwrap();
            placed += placements.pairs.len();
            let hashes: Vec<String> = placements.pairs.iter().map(|(h, _)| h.clone()).collect();
            // `chunk_texts` takes each chunk once, as `embed` asks; a chunk's placements
            // are adjacent, so dropping the repeats keeps the order being checked.
            let mut chunks = hashes.clone();
            chunks.dedup();
            let lengths: Vec<usize> = idx
                .chunk_texts(&chunks)
                .unwrap()
                .iter()
                .map(String::len)
                .collect();
            assert!(
                lengths.is_sorted(),
                "slice {slice} is not shortest-first: {lengths:?}"
            );
            ordered += usize::from(chunks.len() > 1);

            let Some(at) = hashes.iter().position(|h| *h == tiny.chunk_hash) else {
                continue;
            };
            assert_eq!(
                hashes[at..]
                    .iter()
                    .take_while(|h| **h == tiny.chunk_hash)
                    .count(),
                2,
                "the shared chunk's placements are adjacent, one per document"
            );
            assert_ne!(placements.pairs[at].1, placements.pairs[at + 1].1);
            let short = &placements.documents[placements.pairs[at].1 as usize];
            assert_eq!(
                idx.chunk_hashes_of(short).unwrap(),
                std::slice::from_ref(&tiny.chunk_hash),
                "one chunk in the short document"
            );
        }
        assert!(ordered > 0, "no slice held two chunks to order");
        assert_eq!(
            placed,
            idx.stats().unwrap().placements - 1,
            "every placement once, the repeated ordinal folded into its first"
        );
    }

    #[test]
    fn finds_a_passage_and_returns_its_provenance() {
        let idx = indexed(&[(
            "https://www.tampa.gov/lobbyist",
            "# Lobbyist Registration\n\nAll lobbyists must register with the city clerk \
             before contacting any council member about pending legislation.",
        )]);

        let hits = idx
            .search("lobbyist register", 10, &Filter::default())
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].text.contains("lobbyists must register"));

        let p = &hits[0].placements[0];
        assert_eq!(p.source, "tampa");
        assert_eq!(p.resource, "https://www.tampa.gov/lobbyist");
        assert_eq!(p.tool, "dom_smoothie+htmd");
        assert_eq!(p.title.as_deref(), Some("A page"));
    }

    fn in_source(source: &str) -> Filter<'_> {
        Filter {
            source: Some(source),
            ..Default::default()
        }
    }

    /// The keyword arm's filter, and the placements a hit cites under it: a tag narrows
    /// the hits, and a shared passage names only the documents the filter admits.
    #[test]
    fn a_tag_filter_narrows_the_hits_and_the_placements_they_cite() {
        let mut idx = Index::in_memory().unwrap();
        let docs = [
            (
                "https://x/minutes",
                "the stormwater fee was adopted by the board",
                "aa",
            ),
            (
                "https://x/agenda",
                "the stormwater fee is on the agenda for tuesday",
                "bb",
            ),
        ];
        for (url, text, derived) in docs {
            let chunk = Chunk::new(text.into(), 0, String::new(), 0);
            idx.insert(&chunk, &placement("tampa", url, &derived.repeat(32)))
                .unwrap();
        }
        // The same notice under both documents: one chunk, two placements.
        let notice = Chunk::new(
            "public comment is taken at every meeting".into(),
            1,
            String::new(),
            0,
        );
        for (url, derived) in [("https://x/minutes", "aa"), ("https://x/agenda", "bb")] {
            idx.insert(&notice, &placement("tampa", url, &derived.repeat(32)))
                .unwrap();
        }
        for (url, derived, tag) in [
            ("https://x/minutes", "aa", "record_type:minutes"),
            ("https://x/minutes", "aa", "budget"),
            ("https://x/agenda", "bb", "record_type:agenda"),
            ("https://x/agenda", "bb", "budget"),
        ] {
            idx.conn
                .execute(
                    "INSERT INTO ws.tag(source,resource,derived_sha,tag,by) VALUES ('tampa',?1,?2,?3,'model')",
                    params![url, derived.repeat(32), tag],
                )
                .unwrap();
        }

        let minutes = vec!["record_type:minutes".to_string()];
        let budget = vec!["budget".to_string()];
        let both = vec!["record_type:minutes".to_string(), "budget".to_string()];
        let only = |filter: &Filter<'_>| -> Vec<String> {
            idx.search("stormwater fee", 10, filter)
                .unwrap()
                .into_iter()
                .map(|h| h.placements[0].resource.clone())
                .collect()
        };

        let tagged = Filter {
            tags: &minutes,
            ..Default::default()
        };
        assert_eq!(only(&tagged), ["https://x/minutes"]);

        let shared = Filter {
            tags: &budget,
            ..Default::default()
        };
        assert_eq!(only(&shared).len(), 2, "both documents carry `budget`");
        let anded = Filter {
            tags: &both,
            ..Default::default()
        };
        assert_eq!(only(&anded), ["https://x/minutes"], "repeated tags are AND");

        let without = Filter {
            not_tags: &minutes,
            ..Default::default()
        };
        assert_eq!(only(&without), ["https://x/agenda"]);

        let elsewhere = Filter {
            source: Some("pinellas"),
            tags: &budget,
            not_tags: &[],
        };
        assert!(only(&elsewhere).is_empty(), "source and tags combine");

        // The shared notice is found under the minutes tag, and cites the minutes alone:
        // the agenda carries the same words, but the filter left it out.
        let hits = idx.search("public comment", 10, &tagged).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(
            hits[0]
                .placements
                .iter()
                .map(|p| p.resource.as_str())
                .collect::<Vec<_>>(),
            ["https://x/minutes"]
        );
        assert_eq!(
            idx.placements_of(&notice.chunk_hash, &Filter::default())
                .unwrap()
                .len(),
            2,
            "unfiltered, both documents cite it"
        );

        assert_eq!(
            idx.document_tags("tampa", "https://x/minutes", &"aa".repeat(32))
                .unwrap(),
            ["budget", "record_type:minutes"]
        );
        assert!(
            idx.document_tags("tampa", "https://x/none", "cc")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn stemming_matches_word_forms() {
        let idx = indexed(&[(
            "u",
            "# T\n\nThe commission is reviewing several rezoning applications this quarter.",
        )]);
        // `porter` stemming: review → reviewing, application → applications.
        assert_eq!(
            idx.search("review application", 10, &Filter::default())
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn ranking_puts_the_better_match_first() {
        let idx = indexed(&[
            (
                "a",
                "# A\n\nThe budget mentions stormwater once among many other topics here.",
            ),
            (
                "b",
                "# B\n\nStormwater stormwater stormwater drainage and stormwater management plans.",
            ),
        ]);
        let hits = idx.search("stormwater", 10, &Filter::default()).unwrap();
        assert!(hits.len() >= 2);
        assert!(
            hits[0].score >= hits[1].score,
            "scores must rank descending"
        );
        assert!(hits[0].placements[0].resource == "b");
    }

    /// The de-duplication property: shared text is one chunk with many placements.
    #[test]
    fn identical_text_across_pages_is_one_chunk_with_many_placements() {
        let boiler = "# Notice\n\nThis document is provided under the Florida public \
                      records law and may be reproduced without charge by any person.";
        let idx = indexed(&[("page-one", boiler), ("page-two", boiler)]);

        let stats = idx.stats().unwrap();
        assert_eq!(stats.chunks, 1, "boilerplate must not duplicate");
        assert_eq!(stats.placements, 2);

        let hits = idx
            .search("public records law", 10, &Filter::default())
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].placements.len(), 2, "both pages must be citable");
    }

    /// The signal the report's `chunks written` / `chunks deduplicated` split is built on.
    ///
    /// Asserted on `insert`'s own answer rather than through the report, because the
    /// alternative way to learn this — counting the table before and after — is what made
    /// indexing quadratic, and a test that goes through `stats` would keep passing if the
    /// return value were wired up wrongly.
    #[test]
    fn insert_says_whether_the_chunk_body_was_new() {
        let mut idx = Index::in_memory().unwrap();
        let chunks = chunk_markdown(
            "# Notice\n\nReproduced without charge under the public records law.",
            &ChunkConfig::default(),
        );
        let c = &chunks[0];

        assert!(
            idx.insert(c, &placement("tampa", "page-one", &"1".repeat(64)))
                .unwrap(),
            "the first sight of a body is new"
        );
        assert!(
            !idx.insert(c, &placement("tampa", "page-two", &"2".repeat(64)))
                .unwrap(),
            "the same text under a second address adds a placement, not a body"
        );
        assert!(
            !idx.insert(c, &placement("tampa", "page-one", &"1".repeat(64)))
                .unwrap(),
            "and re-inserting the very same placement adds nothing at all"
        );

        let stats = idx.stats().unwrap();
        assert_eq!(stats.chunks, 1);
        assert_eq!(stats.placements, 2, "the repeat placement was ignored");
    }

    /// The batch boundary is only safe if an abandoned batch leaves *nothing* behind: a
    /// half-written document that the resume predicate then called done would be a page
    /// collected, extracted, and absent from every search.
    #[test]
    fn a_batch_dropped_without_committing_writes_nothing() {
        let mut idx = Index::in_memory().unwrap();
        let chunks = chunk_markdown(
            "# Minutes\n\nThe board approved the stormwater assessment.",
            &ChunkConfig::default(),
        );

        {
            let mut batch = idx.batch().unwrap();
            for c in &chunks {
                batch
                    .insert(c, &placement("tampa", "abandoned", &"1".repeat(64)))
                    .unwrap();
            }
            // No `commit`, so the guard rolls back as it goes out of scope.
        }

        let stats = idx.stats().unwrap();
        assert_eq!(stats.chunks, 0, "no body survived");
        assert_eq!(stats.placements, 0, "and no placement claims it is indexed");
        assert!(
            !idx.has_placement("tampa", "abandoned", &"1".repeat(64))
                .unwrap(),
            "so the next run still counts the document as outstanding"
        );

        // And the same batch's work, committed, does land — the rollback above is the
        // guard doing its job, not the inserts silently failing.
        let mut batch = idx.batch().unwrap();
        for c in &chunks {
            batch
                .insert(c, &placement("tampa", "kept", &"1".repeat(64)))
                .unwrap();
        }
        batch.commit().unwrap();
        assert!(
            idx.has_placement("tampa", "kept", &"1".repeat(64)).unwrap(),
            "a committed batch is durable"
        );
    }

    #[test]
    fn source_filter_scopes_results() {
        let mut idx = Index::in_memory().unwrap();
        for c in chunk_markdown(
            "# T\n\nCouncil approved the drainage project budget.",
            &ChunkConfig::default(),
        ) {
            idx.insert(&c, &placement("tampa", "t", &"1".repeat(64)))
                .unwrap();
            idx.insert(&c, &placement("hillsborough", "h", &"2".repeat(64)))
                .unwrap();
        }
        assert_eq!(
            idx.search("drainage", 10, &in_source("tampa"))
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            idx.search("drainage", 10, &in_source("nowhere"))
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn reindexing_the_same_document_is_idempotent() {
        let doc = (
            "u",
            "# T\n\nThe council chamber will be closed for renovation work.",
        );
        let mut idx = indexed(&[doc]);
        let before = idx.stats().unwrap();

        for c in chunk_markdown(doc.1, &ChunkConfig::default()) {
            idx.insert(&c, &placement("tampa", "u", &format!("{:064x}", 0)))
                .unwrap();
        }
        assert_eq!(idx.stats().unwrap().chunks, before.chunks);
        assert_eq!(idx.stats().unwrap().placements, before.placements);
    }

    /// Punctuation in a query is FTS5 syntax. Unquoted, these are parse errors.
    #[test]
    fn punctuation_in_queries_does_not_blow_up() {
        let idx = indexed(&[(
            "u",
            "# T\n\nThe budget-2026 hearing covers AT&T franchise fees.",
        )]);
        for q in [
            "budget-2026",
            "AT&T",
            "fees:",
            "* wildcard",
            "NEAR(a b)",
            "\"unbalanced",
        ] {
            assert!(
                idx.search(q, 5, &Filter::default()).is_ok(),
                "query {q:?} errored"
            );
        }
        assert_eq!(
            idx.search("budget-2026", 5, &Filter::default())
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn empty_query_returns_nothing_rather_than_everything() {
        let idx = indexed(&[(
            "u",
            "# T\n\nSome indexed content that is long enough to keep.",
        )]);
        assert!(idx.search("", 10, &Filter::default()).unwrap().is_empty());
        assert!(
            idx.search("   ", 10, &Filter::default())
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn has_placement_tracks_what_is_already_indexed() {
        let idx = indexed(&[(
            "u",
            "# T\n\nSome indexed content that is long enough to keep.",
        )]);
        let derived = format!("{:064x}", 0);
        assert!(idx.has_placement("tampa", "u", &derived).unwrap());
        assert!(!idx.has_placement("tampa", "u", &"ff".repeat(32)).unwrap());
    }

    /// The defect that made 285 of one corpus's 1005 pages unsearchable. Two addresses
    /// whose pages extract to identical text share a derived blob, and the resume
    /// predicate must still call the second one outstanding.
    #[test]
    fn a_second_address_sharing_a_derived_blob_is_not_already_indexed() {
        let mut idx = Index::in_memory().unwrap();
        let shared = "# Proclamation\n\nIssued on Tuesday, March 1, 2022 by the mayor.";
        let derived = "dd".repeat(32);

        for c in chunk_markdown(shared, &ChunkConfig::default()) {
            idx.insert(
                &c,
                &placement("tampa", "https://tampa.gov/red-cross", &derived),
            )
            .unwrap();
        }

        assert!(
            !idx.has_placement("tampa", "https://tampa.gov/irish-heritage", &derived)
                .unwrap(),
            "a different address has not been placed just because the text was"
        );
        assert!(
            !idx.has_placement("pinellas", "https://tampa.gov/red-cross", &derived)
                .unwrap(),
            "an address is a source and a natural key, not a natural key alone"
        );
    }

    /// Both addresses survive the insert. Under the version-1 key the second one collided
    /// with the first and was silently dropped.
    #[test]
    fn two_addresses_sharing_a_derived_blob_both_get_placements() {
        let mut idx = Index::in_memory().unwrap();
        let shared = "# Proclamation\n\nIssued on Tuesday, March 1, 2022 by the mayor.";
        let derived = "dd".repeat(32);

        for url in [
            "https://tampa.gov/red-cross",
            "https://tampa.gov/irish-heritage",
        ] {
            for c in chunk_markdown(shared, &ChunkConfig::default()) {
                idx.insert(&c, &placement("tampa", url, &derived)).unwrap();
            }
        }

        let hits = idx.search("proclamation", 10, &Filter::default()).unwrap();
        assert_eq!(hits.len(), 1, "one chunk, because the text is identical");
        let cited: Vec<_> = hits[0].placements.iter().map(|p| &p.resource).collect();
        assert_eq!(cited.len(), 2, "both addresses are citable: {cited:?}");
        assert_eq!(
            idx.stats().unwrap().chunks,
            1,
            "the text is still stored once"
        );
    }

    #[test]
    fn excluding_one_placement_keeps_shared_text_searchable() {
        let mut idx = Index::in_memory().unwrap();
        let chunks = chunk_markdown(
            "# Hearing\n\nResidents may speak about the budget.",
            &ChunkConfig::default(),
        );
        let derived = "dd".repeat(32);
        for resource in ["https://example.gov/a", "https://example.gov/b"] {
            for chunk in &chunks {
                idx.insert(chunk, &placement("tampa", resource, &derived))
                    .unwrap();
            }
        }
        idx.conn
            .execute(
                "INSERT INTO ws.excluded(source,resource,derived_sha,by,reason) VALUES (?1,?2,?3,'model','page_kind')",
                params!["tampa", "https://example.gov/a", derived],
            )
            .unwrap();

        let hits = idx.search("budget", 10, &Filter::default()).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].placements.len(), 1);
        assert_eq!(hits[0].placements[0].resource, "https://example.gov/b");

        idx.conn
            .execute(
                "INSERT INTO ws.excluded(source,resource,derived_sha,by,reason) VALUES (?1,?2,?3,'model','page_kind')",
                params!["tampa", "https://example.gov/b", derived],
            )
            .unwrap();
        assert!(
            idx.search("budget", 10, &Filter::default())
                .unwrap()
                .is_empty()
        );
    }

    /// The version-1 table, written by a build that keyed placements on the derived blob.
    fn v1_index_at(path: &std::path::Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE chunk (
                id INTEGER PRIMARY KEY, chunk_hash TEXT NOT NULL UNIQUE,
                text TEXT NOT NULL, chars INTEGER NOT NULL
            );
            CREATE TABLE placement (
                chunk_hash TEXT NOT NULL, source TEXT NOT NULL, resource TEXT NOT NULL,
                blob_sha TEXT NOT NULL, derived_sha TEXT NOT NULL, ordinal INTEGER NOT NULL,
                heading TEXT NOT NULL, char_start INTEGER NOT NULL, char_end INTEGER NOT NULL,
                observed_at TEXT NOT NULL, tool TEXT NOT NULL, title TEXT,
                PRIMARY KEY (chunk_hash, derived_sha, ordinal)
            );
            INSERT INTO chunk (chunk_hash, text, chars) VALUES ('c1', 'a shared notice', 15);
            INSERT INTO placement VALUES
                ('c1','tampa','https://tampa.gov/red-cross','aa','dd',0,'',0,15,'t','htmd','T');
            "#,
        )
        .unwrap();
    }

    /// An older index keeps its rows. Re-deriving instead would leave every read path
    /// answering from an empty index until the next `centinel index` finished.
    #[test]
    fn migrating_from_version_one_keeps_the_placements_it_had() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("centinel.db");
        v1_index_at(&path);

        let idx = Index::open(&path).unwrap();
        assert_eq!(idx.stats().unwrap().placements, 1, "the row survived");
        assert!(
            idx.has_placement("tampa", "https://tampa.gov/red-cross", "dd")
                .unwrap()
        );
    }

    /// And the address it never recorded is reported as outstanding, so the next index
    /// run writes it. Under version 1 this answered `true` and the page stayed invisible.
    #[test]
    fn migrating_from_version_one_reopens_the_addresses_it_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("centinel.db");
        v1_index_at(&path);

        let idx = Index::open(&path).unwrap();
        assert!(
            !idx.has_placement("tampa", "https://tampa.gov/irish-heritage", "dd")
                .unwrap(),
            "the second address is outstanding, not done"
        );
    }

    /// Migrating twice is not a second migration.
    #[test]
    fn reopening_a_migrated_index_leaves_it_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("centinel.db");
        v1_index_at(&path);

        Index::open(&path).unwrap();
        let idx = Index::open(&path).unwrap();
        assert_eq!(idx.stats().unwrap().placements, 1);
    }

    #[test]
    fn clearing_empties_the_index_and_its_fts_shadow() {
        let mut idx = indexed(&[(
            "u",
            "# T\n\nSome indexed content that is long enough to keep.",
        )]);
        idx.clear().unwrap();
        assert_eq!(idx.stats().unwrap().chunks, 0);
        assert!(
            idx.search("indexed", 10, &Filter::default())
                .unwrap()
                .is_empty()
        );
    }

    /// `--rebuild --source tampa` must not take the other sources with it. The index is
    /// derived so nothing is lost, but silently making someone re-index a corpus they
    /// did not name is discovered long after the fact.
    #[test]
    fn clearing_one_source_leaves_the_others_indexed() {
        let mut idx = Index::in_memory().unwrap();
        let doc = |heading: &str| {
            format!("# {heading}\n\nA passage about stormwater that is long enough to keep.")
        };
        for (source, url, md) in [
            ("tampa", "https://tampa.gov/a", doc("Tampa")),
            ("hillsborough", "https://hcfl.gov/b", doc("Hillsborough")),
        ] {
            for c in chunk_markdown(&md, &ChunkConfig::default()) {
                idx.insert(&c, &placement(source, url, &"cc".repeat(32)))
                    .unwrap();
            }
        }
        assert_eq!(
            idx.search("stormwater", 10, &Filter::default())
                .unwrap()
                .len(),
            2
        );

        idx.clear_source("tampa").unwrap();

        let hits = idx.search("stormwater", 10, &Filter::default()).unwrap();
        assert_eq!(hits.len(), 1, "only tampa should have gone");
        assert!(
            hits[0]
                .placements
                .iter()
                .all(|p| p.source == "hillsborough")
        );
    }

    /// Chunks are shared across placements — §6's boilerplate-collapsing property — so
    /// clearing one source must not delete text another source still points at.
    #[test]
    fn a_shared_chunk_survives_clearing_one_of_its_sources() {
        let mut idx = Index::in_memory().unwrap();
        let shared = "# Notice\n\nThis identical footer appears on every page of both sites.";
        // Distinct `derived_sha` per source, because that is what sharing looks like:
        // one chunk of text reached from two different documents. Reusing one would
        // collide on the placement primary key and store a single row.
        for (source, derived) in [("tampa", "dd"), ("hillsborough", "ee")] {
            for c in chunk_markdown(shared, &ChunkConfig::default()) {
                idx.insert(&c, &placement(source, "https://x/1", &derived.repeat(32)))
                    .unwrap();
            }
        }
        assert_eq!(idx.stats().unwrap().placements, 2);

        idx.clear_source("tampa").unwrap();

        let hits = idx
            .search("identical footer", 10, &Filter::default())
            .unwrap();
        assert_eq!(hits.len(), 1, "the shared text is still hillsborough's");
        assert!(idx.stats().unwrap().chunks > 0, "the chunk row must remain");
    }
}
