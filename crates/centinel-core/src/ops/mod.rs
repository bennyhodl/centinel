//! The verbs.
//!
//! Each op is an ordinary async function wearing `#[op]`. Adding one here makes it
//! appear on the CLI, in `tools/list` over MCP, and at `POST /ops/<name>` — with no
//! edit to any central list. That absence is the whole point of the mechanism (#9).
//!
//! Ops are deliberately thin: argument validation, a call into [`crate::store`] or
//! [`crate::acquire`] against a [`crate::domain::Source`], and a serializable result.
//! Behaviour that deserves tests belongs in the library, not in an op body.
//!
//! ## No op knows a site from a channel
//!
//! `discover` and `collect` name what happens, not how. For a website they are a sitemap
//! walk and HTTP GETs; for a channel a playlist listing and `yt-dlp`. Which one you get is
//! decided once, by [`crate::sources::from_config`], from the source's definition — so
//! there is no `youtube` verb, and adding a third Source kind adds no verb either.

mod build_index;
mod check;
mod classify;
mod cleanup;
mod collect;
mod crumbs;
mod discover;
mod doctor;
mod download;
mod embed;
mod evaluate;
mod extract;
mod ingest;
mod investigate;
mod list;
mod open;
mod probe;
mod questions;
mod read;
mod rolodex;
mod run;
mod schedule;
mod schedules;
mod search;
mod source;
mod status;
pub(crate) mod target;
mod transcribe;
mod update;
mod vector_index;
mod verify;

pub use check::{CheckArgs, CheckReport, Checked, Enumerated, check};
pub use open::{OpenArgs, OpenReport, open, system_opener};
pub use probe::NetArgs;
pub use questions::{QuestionSummary, QuestionsArgs, QuestionsReport, questions};
pub use read::{ReadArgs, ReadReport, read};
pub use rolodex::{Listed, PersonArgs, RolodexAction, RolodexArgs, RolodexReport, rolodex};

pub use build_index::{IndexArgs, IndexReport, index};
pub use classify::{ClassifyArgs, ClassifyFailure, ClassifyReport, classify};
pub use cleanup::{CleanupArgs, CleanupReport, cleanup};
pub use collect::{CollectArgs, CollectFailure, CollectReport, collect};
pub use crumbs::{CrumbsAction, CrumbsArgs, CrumbsReport, RuleArgs, ShowArgs, crumbs};
pub use discover::{DiscoverArgs, DiscoverReport, discover};
pub use doctor::{Binary, DoctorArgs, DoctorReport, Gate, GateStatus, Service, doctor};
pub use download::{DownloadArgs, DownloadReport, Original, download, original};
pub use embed::{ADOPT_MIN_COSINE, Adoption, EmbedArgs, EmbedReport, Skipped, embed};
pub use evaluate::{EvaluateArgs, evaluate};
pub use extract::{ExtractArgs, ExtractReport, ExtractSample, Unreadable, extract};
pub use ingest::{IngestArgs, IngestOutcome, IngestReport, ingest};
pub use investigate::{
    InvestigateArgs, InvestigateReport, Lead, Probe, Promote, Recognised, SeedSummary, investigate,
};
pub use list::{Discovered, ListArgs, ListReport, Problem, SourceSummary, list};
pub use run::{RunArgs, RunReport, SourceRun, Stage, StageRun, StageStatus, run};
pub use schedule::{RmArgs, ScheduleAction, ScheduleArgs, ScheduleReport, SetArgs, schedule};
pub use schedules::{
    HistoryArgs, HistoryReport, ScheduleStatus, SchedulesArgs, SchedulesReport, history, schedules,
    schedules_for,
};
pub use search::{AlsoAt, SearchArgs, SearchReport, SearchResult, search};
pub use source::{
    AddArgs, IdArgs, ListedSource, SourceAction, SourceArgs, SourceReport, SourceUpdateArgs,
    listed, source,
};
pub use status::{SourceCount, StatusArgs, StatusReport, status};
pub use transcribe::{
    TranscribeArgs, TranscribeFailure, TranscribeReport, TranscribedItem, transcribe,
};
pub use update::{
    Applied, InstalledFrom, Provenance, ReleaseCheck, RepoCheck, UpdateArgs, UpdateReport, update,
};
pub use vector_index::{VectorIndexArgs, VectorIndexReport, vector_index};
pub use verify::{VerifyReport, VerifyTableArgs, repair_verified, verify};

// ── shared plumbing ───────────────────────────────────────────────────────────

use std::path::PathBuf;

use crate::config::Config;
use crate::domain::{Source, SourceId};
use crate::op::Ctx;
use crate::sources::{self, Overrides};

/// The config in effect, and the file it came from.
pub(crate) fn load_config(explicit: Option<&str>) -> anyhow::Result<(Config, Option<PathBuf>)> {
    match explicit {
        Some(p) => {
            let path = PathBuf::from(p);
            Ok((Config::from_file(&path)?, Some(path)))
        }
        None => Ok((Config::load()?, Config::locate())),
    }
}

/// The Source a `--source` argument names.
///
/// Three answers in order, and the order is the point:
///
/// 1. an explicit `--site`/`--channel` — someone typing an address is an instruction;
/// 2. the store's definition, `log/<id>/source.toml` — see [`crate::catalog`];
/// 3. whatever the log remembers — evidence, for something collected before definitions.
///
/// Nothing in this function knows what a site or a channel *is*; it decides which
/// description to hand [`sources::from_config`] and stops there.
pub(crate) async fn resolve_source(
    ctx: &Ctx,
    config: &Config,
    id: &str,
    site: Option<&str>,
    channel: Option<&str>,
    over: &Overrides,
) -> anyhow::Result<Box<dyn Source>> {
    let source_id = SourceId::new(id.to_string())?;

    if let (Some(_), Some(_)) = (site, channel) {
        anyhow::bail!("give --site or --channel, not both; a source is one or the other");
    }

    // 1. An address typed on the command line, merged onto the block's other settings so
    //    `--site` retypes the address and not the crawl rate.
    let defined = crate::catalog::Sources::new(&ctx.store).get(id).await?;
    if site.is_some() || channel.is_some() {
        let mut cfg = defined.unwrap_or_default();
        cfg.id = id.to_string();
        cfg.site = site.map(str::to_string);
        cfg.channel = channel.map(str::to_string);
        return sources::from_config(&cfg, &config.defaults, over);
    }

    // 2. The store's definition.
    if let Some(cfg) = defined {
        return sources::from_config(&cfg, &config.defaults, over);
    }

    // 3. The store.
    sources::from_store(&ctx.store, &source_id, &config.defaults, over).await
}
