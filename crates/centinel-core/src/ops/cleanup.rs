//! `cleanup` — take out of the corpus's derived lists what a model can tell is wrong.
//!
//! ```text
//! centinel cleanup                    every pass, over what no earlier pass has judged
//! centinel cleanup --model jev-1.13.0
//! ```
//!
//! One pass today: the Rolodex entries that are not a person's name
//! ([`crate::rolodex::cleanup`]). A pass judges only what no earlier pass judged, so
//! running this often costs nothing when nothing new was collected, and running it
//! after any collection — `run`, `collect`, the web — catches what that collection added.
//!
//! ## Nothing leaves the machine unasked
//!
//! A pass sends text to Jev. A person running this command asks for that; `centinel
//! serve` runs it on its own only when `centinel.toml` has a `[cleanup]` block, which
//! only the operator writes.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::jev::Jev;
use crate::prelude::*;
use crate::rolodex::cleanup::Cleaned;

#[derive(Clone, Debug, Default, clap::Args, Serialize, Deserialize, JsonSchema)]
pub struct CleanupArgs {
    /// The Jev model asked. Defaults to `[cleanup]`'s `model` in centinel.toml.
    #[arg(long)]
    #[serde(default)]
    pub model: Option<String>,

    /// Config file `[cleanup]` is read from.
    #[arg(long)]
    #[serde(default)]
    pub config: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct CleanupReport {
    pub model: String,
    /// Rolodex entries asked whether they are a person's name.
    pub names: Cleaned,
}

/// Leave out Rolodex entries Jev says are not names, asking only about ones not yet judged.
#[op(long_running, reach = "operator", group = "corpus")]
pub async fn cleanup(
    ctx: &Ctx,
    args: CleanupArgs,
    progress: &Progress,
    cancel: &Cancel,
) -> anyhow::Result<CleanupReport> {
    let model = match args.model {
        Some(model) => model,
        None => {
            let (config, _) = super::load_config(args.config.as_deref())?;
            config.cleanup.map(|c| c.model).ok_or_else(|| {
                anyhow::anyhow!(
                    "no cleanup model: pass --model, or add `[cleanup]` with `model = \
                     \"jev-1.13.0\"` to centinel.toml"
                )
            })?
        }
    };
    let jev = Jev::from_env(ctx.store.root(), None)?.ok_or_else(|| {
        anyhow::anyhow!(
            "TYPESAFE_API_KEY is required to clean up; set it in the environment, in .env in \
             the working directory, or in {}",
            ctx.store.root().join(".env").display()
        )
    })?;
    let names = crate::rolodex::cleanup::clean(&ctx.store, &jev, &model, progress, cancel).await?;
    Ok(CleanupReport { model, names })
}

impl Render for CleanupReport {
    fn render(&self, p: &mut Painter<'_>) -> std::io::Result<()> {
        let names = &self.names;
        p.title("cleanup", &self.model)?;
        p.nest(|p| {
            if names.asked == 0 {
                return p.marked(Mark::Ok, "names  every Rolodex entry already has a verdict");
            }
            p.marked(
                Mark::from_ok(names.failed == 0),
                format!(
                    "names  {} asked · {} not a name, left out · {} kept{}",
                    names.asked,
                    names.removed,
                    names.kept,
                    match names.failed {
                        0 => String::new(),
                        n => format!(" · {n} failed, asked again next time"),
                    }
                ),
            )?;
            p.nest(|p| {
                for error in &names.errors {
                    p.line(p.paint(error, Ink::Dim))?;
                }
                match &names.stopped {
                    Some(why) => p.marked(Mark::Warn, format!("stopped: {why}")),
                    None => Ok(()),
                }
            })
        })
    }
}
