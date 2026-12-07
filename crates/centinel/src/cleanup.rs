//! The cleanup loop: `centinel cleanup` on the cron `[cleanup]` names, while `serve` runs.
//!
//! Beside the scheduler rather than inside it, because it depends on nothing a run does.
//! A collection from the web or `centinel collect` adds names with no `run` at all, and a
//! run that fails in `index` or `embed` has still added them; either way the next pass
//! finds them, because a pass asks about whatever has no verdict yet. It takes no lane
//! either: it reads the derived Rolodex and appends verdicts, and a collection holding
//! the lane for hours must not hold it up.
//!
//! Off unless `centinel.toml` has a `[cleanup]` block: a pass sends text to Jev, and only
//! the operator's file says that may happen with nobody watching.

use std::sync::Arc;

use anyhow::Result;
use centinel_core::config::Config;
use centinel_core::op::{Cancel, Ctx, Progress};
use centinel_core::ops::{self, CleanupArgs};
use jiff::Timestamp;
use jiff::tz::TimeZone;

/// Starts the loop when the config asks for one. A `[cleanup]` block whose cron does not
/// parse refuses to serve, as a broken schedule does: found now, not weeks later.
pub fn spawn(ctx: Arc<Ctx>, config: Option<&str>) -> Result<Option<tokio::task::JoinHandle<()>>> {
    let loaded = match config {
        Some(path) => Config::from_file(std::path::Path::new(path))?,
        None => Config::load()?,
    };
    let Some(block) = loaded.cleanup else {
        tracing::info!("no [cleanup] block — Rolodex names are cleaned only by `centinel cleanup`");
        return Ok(None);
    };
    let cron = block.cron()?;
    let zone = TimeZone::system();
    let config = config.map(str::to_owned);
    tracing::info!(cron = cron.as_str(), model = %block.model, "cleanup armed");
    Ok(Some(tokio::spawn(async move {
        loop {
            let Some(next) = cron.next_after(Timestamp::now(), &zone) else {
                tracing::warn!(cron = cron.as_str(), "the [cleanup] cron never fires");
                return;
            };
            let wait = next.duration_since(Timestamp::now());
            tokio::time::sleep(wait.try_into().unwrap_or_default()).await;
            let args = CleanupArgs {
                model: None,
                config: config.clone(),
            };
            match ops::cleanup(&ctx, args, &Progress::logged(), &Cancel::none()).await {
                Ok(report) => tracing::info!(
                    asked = report.names.asked,
                    removed = report.names.removed,
                    kept = report.names.kept,
                    failed = report.names.failed,
                    stopped = report.names.stopped.as_deref().unwrap_or("-"),
                    "cleanup done"
                ),
                Err(e) => tracing::warn!(error = %format!("{e:#}"), "cleanup failed"),
            }
        }
    })))
}
