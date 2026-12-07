//! Taking out what is not a name.
//!
//! [`super::name_of`] is generous on purpose: two to four capitalised words with a given
//! name in them. That finds the people, and it also finds `Media Kit`, `Job
//! Opportunities` and `Sunrise St. Pete`, because `Kit`, `Job` and `Pete` are somebody's
//! first name. A word list cannot tell them apart without growing by one city's menu at a
//! time. Jev can, so each entry is asked once: *is this a person's name?*
//!
//! ## A verdict, not a deletion
//!
//! Mentions are derived from the page, so deleting one lasts until the next `crumbs
//! --rescan`. What is kept is the answer, in `rolodex/verdicts.jsonl`, and the Rolodex
//! leaves out every entry Jev said is not a name. A wrong answer is a line to edit, not a
//! page to collect again.
//!
//! ## Only what has not been asked
//!
//! An entry with a verdict under the current [`QUESTION_VERSION`] is not asked again. The
//! first pass asks every entry; every pass after it asks only the names collected since,
//! whatever collected them. A pass that stops part way has written the verdicts it got.

use std::collections::{BTreeMap, HashSet};

use futures::StreamExt;
use jiff::Timestamp;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::AsyncWriteExt;

use super::{Person, Rolodex};
use crate::jev::{Jev, Refusal};
use crate::op::{Cancel, Progress};
use crate::spend::{Ledger, Spend, Stage};
use crate::store::Store;

/// Bumped when [`QUESTION`] changes meaning, so every entry is asked again.
pub const QUESTION_VERSION: u32 = 1;

/// What Jev is asked about each entry.
const QUESTION: &str = "`text` is one link from a local government website: the words of \
     the link, and where it points. Is the link's text the name of one specific person — \
     an official, a staff member, a resident — rather than a page, a program, a department, \
     a place, a business, an event, a document or a menu item? A person's name with a word \
     in front of it, such as \"Meet Jane Doe\", is a person's name. A place or program named \
     after a person, such as \"Jane Doe Park\", is not.";

/// Below this probability of being a person's name, an entry is left out.
const THRESHOLD: f64 = 0.5;

/// Requests to Jev in flight at once.
const CONCURRENCY: usize = 8;

/// Link targets sent beside the name: enough to see what kind of page it points at.
const TARGETS: usize = 3;

/// One entry's answer.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Verdict {
    /// [`super::key_of`] the name.
    key: String,
    version: u32,
    /// Jev's probability that the entry is a person's name.
    person: f64,
    model: String,
    at: Timestamp,
}

/// What every pass so far decided, under the current question.
#[derive(Debug, Default)]
pub struct Verdicts {
    judged: HashSet<String>,
    not_names: HashSet<String>,
}

impl Verdicts {
    /// Every verdict in `rolodex/verdicts.jsonl` under [`QUESTION_VERSION`], the last
    /// line for a key winning. An absent file is nobody asked yet.
    pub fn read(store: &Store) -> anyhow::Result<Self> {
        let path = store.rolodex_verdicts_path();
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e.into()),
        };
        let mut latest: BTreeMap<String, f64> = BTreeMap::new();
        for (n, line) in text.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Verdict>(line) {
                Ok(v) if v.version == QUESTION_VERSION => {
                    latest.insert(v.key, v.person);
                }
                Ok(_) => {}
                Err(e) => tracing::warn!(
                    file = %path.display(),
                    line = n + 1,
                    error = %e,
                    "skipping an unreadable verdict"
                ),
            }
        }
        Ok(Self {
            not_names: latest
                .iter()
                .filter(|(_, p)| **p < THRESHOLD)
                .map(|(k, _)| k.clone())
                .collect(),
            judged: latest.into_keys().collect(),
        })
    }

    /// Whether Jev said this key is not a person's name.
    pub fn is_not_a_name(&self, key: &str) -> bool {
        self.not_names.contains(key)
    }

    fn judged(&self, key: &str) -> bool {
        self.judged.contains(key)
    }
}

/// What one pass did.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct Cleaned {
    /// Entries asked about in this pass.
    pub asked: usize,
    /// Of those, the ones Jev said are not a person's name, now left out.
    pub removed: usize,
    /// The ones Jev said are.
    pub kept: usize,
    /// The ones with no answer; the next pass asks them again.
    pub failed: usize,
    /// Why the pass stopped before asking every entry: Jev refused the account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<String>,
    /// The first few failures, in Jev's words.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
}

/// Failures named in a [`Cleaned`] before the rest are only counted.
const ERRORS_SHOWN: usize = 5;

/// Asks Jev about every entry with no verdict, and writes each answer as it lands.
pub(crate) async fn clean(
    store: &Store,
    jev: &Jev,
    model: &str,
    progress: &Progress,
    cancel: &Cancel,
) -> anyhow::Result<Cleaned> {
    let verdicts = Verdicts::read(store)?;
    let rolodex = Rolodex::read(store, None).await?;
    let pending: Vec<Person> = rolodex
        .people
        .into_iter()
        .filter(|p| !verdicts.judged(&p.key))
        .collect();
    let total = pending.len() as u64;
    let mut out = Cleaned::default();
    if pending.is_empty() {
        progress.say("every name has a verdict");
        return Ok(out);
    }
    progress.say(format!("asking Jev about {total} names"));

    let spend = Ledger::new(store);
    // Owned entries, and the futures built up front: a closure over `&Person` is
    // higher-ranked over that lifetime, and an op's future must be provably `Send`.
    let jobs: Vec<_> = pending
        .into_iter()
        .map(|person| async move {
            let answer = ask(jev, model, &person).await;
            (person, answer)
        })
        .collect();
    let mut asked = futures::stream::iter(jobs).buffer_unordered(CONCURRENCY);
    while let Some((person, answer)) = asked.next().await {
        out.asked += 1;
        progress.step_on("asking", out.asked as u64, total, &person.name);
        match answer {
            Ok((probability, response)) => {
                let model = response.model.as_deref().unwrap_or(model);
                if let Some((input, output)) = response.tokens() {
                    spend.record(Spend::new(Stage::Cleanup, model, input, output));
                }
                append(
                    store,
                    &Verdict {
                        key: person.key.clone(),
                        version: QUESTION_VERSION,
                        person: probability,
                        model: model.to_string(),
                        at: Timestamp::now(),
                    },
                )
                .await?;
                match probability < THRESHOLD {
                    true => out.removed += 1,
                    false => out.kept += 1,
                }
            }
            Err(Refusal::Account(message)) => {
                out.failed += 1;
                out.stopped = Some(message);
                break;
            }
            Err(refusal) => {
                out.failed += 1;
                if out.errors.len() < ERRORS_SHOWN {
                    out.errors.push(format!("{}: {refusal}", person.name));
                }
            }
        }
        if cancel.check().is_err() {
            break;
        }
    }
    Ok(out)
}

/// One entry, as Jev is asked about it: the name, and where its links point.
fn state(person: &Person) -> String {
    let targets = person
        .links
        .keys()
        .chain(person.emails.keys())
        .chain(person.profiles.values().map(|p| &p.url))
        .take(TARGETS)
        .map(|t| format!("- {t}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!("Link text: {}\nIt links to:\n{targets}", person.name)
}

/// Jev's probability that the entry is a person's name.
async fn ask(
    jev: &Jev,
    model: &str,
    person: &Person,
) -> Result<(f64, crate::jev::Response), Refusal> {
    let payload = json!({
        "state": { "text": state(person) },
        "model": model,
        "questions": { "person": crate::jev::noul(QUESTION) },
    });
    let response = jev.ask(&payload, &mut 0, |_| {}).await?;
    let probability = response
        .answers
        .get("person")
        .and_then(|a| a.noul)
        .filter(|p| (0.0..=1.0).contains(p))
        .ok_or_else(|| Refusal::Failed("Jev's answer has no probability".into()))?;
    Ok((probability, response))
}

/// Appends one verdict, opened and flushed per line so a crash loses none.
async fn append(store: &Store, verdict: &Verdict) -> anyhow::Result<()> {
    let path = store.rolodex_verdicts_path();
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    let mut line = serde_json::to_vec(verdict)?;
    line.push(b'\n');
    let mut f = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .await?;
    f.write_all(&line).await?;
    f.flush().await?;
    Ok(())
}
