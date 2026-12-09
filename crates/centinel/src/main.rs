//! The `centinel` binary.
//!
//! Three surfaces, one registry. The CLI's subcommands, the MCP tool list and the HTTP
//! routes are all built by iterating [`centinel_core::op::all`], so adding an op in the
//! library makes it appear in all three without touching this file, which is the property
//! ticket #9 was about. Where this crate does name an op, it is to wrap or reuse one — the
//! lane around `run` ([`lane`]), the wizard ([`wizard`]), the offer after an
//! investigation ([`promote`]), the workspace's stage actions — never to build a surface.

mod access;
#[cfg(unix)]
mod allocator;
mod bundle;
mod cleanup;
mod gateway;
mod http;
mod identity;
mod lane;
mod logging;
mod mcp;
mod promote;
mod schedule;
mod schedule_control;
mod service;
mod tailscale;
mod web;
mod wizard;

use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use centinel_core::config::{self, Config};
use centinel_core::op::{self, Ctx, Group};
use centinel_core::render::{DEFAULT_WIDTH, Painter};
use centinel_core::store::Store;
use clap::{Arg, ArgAction, Command};

/// Commands that are not ops, listed under their own heading.
///
/// They take no [`op::OpDef`] because they are not one definition serving three surfaces
/// — they *are* two of the surfaces.
const SERVER_COMMANDS: [(&str, &str); 2] = [
    (
        "serve",
        "Run the HTTP server (ops as routes, plus MCP over HTTP); `serve start` runs it as a service",
    ),
    ("mcp", "Run an MCP server over stdio"),
];

fn build_cli() -> Command {
    let mut cmd = Command::new("centinel")
        .version(env!("CARGO_PKG_VERSION"))
        .about("Data collection for .gov web surfaces and YouTube channels")
        .long_about(
            "Collects, versions and (eventually) searches government web content.\n\
             Files on disk are the source of truth; every index is derived and rebuildable.",
        )
        .arg(
            // No `default_value`: absent has to be distinguishable from typed, because
            // the config file answers in between. See [`resolve_root`].
            Arg::new("root")
                .long("root")
                .global(true)
                .env("CENTINEL_ROOT")
                .value_name("DIR")
                .help("Store root [default: `root` in centinel.toml, else ~/.centinel]"),
        )
        .arg(
            // Parsed here, so a size that is not one is clap's error before anything runs.
            // Read once, before the store opens: see [`install_budget`].
            Arg::new("memory")
                .long("memory")
                .global(true)
                .value_name("SIZE")
                .value_parser(centinel_core::memory::parse_size)
                .help(
                    "Memory this run may hold, e.g. 1.5GiB [default: [resources] memory in \
                     centinel.toml, else three quarters of the machine or its cgroup]",
                ),
        )
        .arg(
            Arg::new("verbose")
                .long("verbose")
                .short('v')
                .global(true)
                .action(ArgAction::SetTrue)
                .conflicts_with("quiet")
                .help("Log the internals too: calls made, sizes, timings, devices (RUST_LOG overrides)"),
        )
        .arg(
            Arg::new("quiet")
                .long("quiet")
                .short('q')
                .global(true)
                .action(ArgAction::SetTrue)
                .help("Log only warnings and errors"),
        )
        .arg(
            Arg::new("json")
                .long("json")
                .global(true)
                .action(ArgAction::SetTrue)
                .conflicts_with("pretty")
                .help("Emit the raw report as JSON (the default when stdout is not a terminal)"),
        )
        .arg(
            Arg::new("pretty")
                .long("pretty")
                .global(true)
                .action(ArgAction::SetTrue)
                .help("Render the report for a human (the default when stdout is a terminal)"),
        )
        .arg(
            // The answer to a question, not an instruction to an op: nothing downstream of
            // here sees it, and every prompt it answers is drawn by this crate. See
            // [`promote`] and [`wizard`], which is where the rule that ops never ask lives.
            Arg::new("yes")
                .long("yes")
                .short('y')
                .global(true)
                .action(ArgAction::SetTrue)
                .help("Answer yes to any confirmation instead of asking (e.g. `investigate` offering to add a source)"),
        )
        .arg(
            Arg::new("color")
                .long("color")
                .global(true)
                .value_name("WHEN")
                .value_parser(["auto", "always", "never"])
                .default_value("auto")
                .help("When to colourise: auto, always, never"),
        )
        .arg(
            // Honoured for its presence, per the no-color.org convention: any non-empty
            // value means no colour. Kept as a separate hidden arg rather than as `--color`'s
            // env source, because an env var must not beat an explicit `--color always`.
            Arg::new("no-color-env")
                .long("no-color")
                .global(true)
                .env("NO_COLOR")
                .action(ArgAction::SetTrue)
                .hide(true)
                .help("Render without colour"),
        )
        .subcommand_required(true)
        .arg_required_else_help(true)
        // Subcommands are hidden from clap's own flat list and re-listed by
        // [`command_overview`] under headings. `hide` affects only *this* command's
        // help: `centinel run --help` is unchanged, and so is parsing.
        //
        // Two consequences have to be undone by hand. clap drops `<COMMAND>` from the
        // usage line when every subcommand is hidden, which would tell a new reader the
        // binary takes no command at all; and the default template puts `{after-help}`
        // below the options, burying the command list under six flags nobody needs
        // before they have chosen one.
        .override_usage("centinel [OPTIONS] <COMMAND>")
        // `{usage}` brings its own blank line after it, so the command list follows it
        // directly. This template applies to the root only — clap does not propagate it,
        // so `centinel run --help` keeps the standard layout.
        .help_template(
            "{about-with-newline}\n{usage-heading} {usage}{after-help}\nOptions:\n{options}",
        )
        .after_help(command_overview());

    // Every registered op becomes a subcommand. No list to maintain.
    for def in op::all() {
        let sub = Command::new(def.name).about(def.about).hide(true);
        cmd = cmd.subcommand((def.augment_clap)(sub));
    }

    cmd.subcommand(
        Command::new("serve")
            .about(SERVER_COMMANDS[0].1)
            .hide(true)
            .args(serve_args())
            // `serve --tailscale` runs here; `serve start --tailscale` runs it as a service.
            .args_conflicts_with_subcommands(true)
            .subcommand(
                Command::new("start")
                    .about(
                        "Run `serve` as a service of your login, with these flags; replaces one \
                         already installed, and prints where it answers",
                    )
                    .args(serve_args()),
            )
            .subcommand(
                Command::new("stop").about("Stop the service; it no longer starts at login"),
            )
            .subcommand(
                Command::new("restart").about("Restart the service with the flags it was started with"),
            )
            .subcommand(Command::new("status").about("Whether the service is running, and where")),
    )
    .subcommand(Command::new("mcp").about(SERVER_COMMANDS[1].1).hide(true))
    .subcommand(
        Command::new("web")
            .about("Open the corpus workspace in a browser")
            .arg(
                Arg::new("bind")
                    .long("bind")
                    .default_value("127.0.0.1:8787")
                    .value_name("ADDR"),
            )
            .arg(
                Arg::new("server")
                    .long("server")
                    .value_name("URL")
                    .help(
                        "Open the workspace against the centinel serving at URL, e.g. \
                         https://box.tailnet.ts.net, instead of this machine's store",
                    ),
            )
            .arg(
                Arg::new("rebuild")
                    .long("rebuild")
                    .action(ArgAction::SetTrue)
                    .help(
                        "Rebuild the web page with TanStack Start from this source checkout and serve \
                         it, instead of the page embedded at compile time. Source builds only",
                    ),
            ),
    )
}

/// What `serve` and `serve start` both take: `start` hands them to the service.
fn serve_args() -> [Arg; 5] {
    [
        Arg::new("bind")
            .long("bind")
            .default_value("127.0.0.1:8787")
            .value_name("ADDR"),
        // For a machine that serves a corpus somebody else collects.
        Arg::new("no-schedule")
            .long("no-schedule")
            .action(ArgAction::SetTrue)
            .help("Serve the read API without firing any [[schedule]]"),
        Arg::new("config")
            .long("config")
            .value_name("FILE")
            .help("Config file the schedules are read from"),
        Arg::new("tailscale")
            .long("tailscale")
            .action(ArgAction::SetTrue)
            .help("Also serve /web and /mcp on this machine's tailnet over HTTPS (port 443, else 8787)"),
        Arg::new("tailscale-port")
            .long("tailscale-port")
            .value_name("PORT")
            .value_parser(clap::value_parser!(u16))
            .requires("tailscale")
            .help("Publish on this tailnet port only"),
    ]
}

/// The flags `serve start` hands the service, as `serve` will parse them there.
///
/// The service runs in the store root, not where `start` was typed, so the config is
/// pinned to the absolute path this invocation would have read — a `./centinel.toml`
/// beside the person typing would otherwise be one the service never finds.
fn serve_argv(m: &clap::ArgMatches) -> Result<Vec<String>> {
    let bind = m.get_one::<String>("bind").expect("bind has a default");
    let mut argv = vec!["--bind".to_string(), bind.clone()];
    if m.get_flag("no-schedule") {
        argv.push("--no-schedule".into());
    }
    let config = match m.get_one::<String>("config") {
        Some(typed) => Some(config::expand_tilde(typed)),
        None => Config::locate(),
    };
    if let Some(config) = config {
        argv.push("--config".into());
        argv.push(std::path::absolute(&config)?.display().to_string());
    }
    if m.get_flag("tailscale") {
        argv.push("--tailscale".into());
    }
    if let Some(port) = m.get_one::<u16>("tailscale-port") {
        argv.extend(["--tailscale-port".to_string(), port.to_string()]);
    }
    // The service is the process the budget is for: a server's schedules run inside it.
    if let Some(bytes) = m.get_one::<u64>("memory") {
        argv.extend(["--memory".to_string(), bytes.to_string()]);
    }
    if m.get_flag("verbose") {
        argv.push("-v".into());
    }
    if m.get_flag("quiet") {
        argv.push("-q".into());
    }
    Ok(argv)
}

/// The command list, grouped by [`Group`].
///
/// Sixteen verbs in one alphabetical column make `collect`, `embed` and `doctor` look
/// like peer choices, when the first two are stages of what `run` does for you and the
/// third is a health check. The headings say which is which; the opening two lines say
/// what to type when none of it means anything yet.
///
/// Built by iterating the registry, so a new op appears here for the same reason it
/// appears in `tools/list` — because it exists, not because someone remembered.
fn command_overview() -> String {
    let mut out = String::from(
        "Getting started:\n  \
         centinel source add tampa --site https://www.tampa.gov\n  \
         centinel run\n",
    );

    // One column width across every group, so the descriptions line up down the whole
    // list rather than stepping in and out per section.
    let width = op::all()
        .iter()
        .map(|d| d.name.len())
        .chain(SERVER_COMMANDS.iter().map(|(n, _)| n.len()))
        .max()
        .unwrap_or(8)
        .max(8);

    for group in Group::ORDER {
        let ops = op::in_group(group);
        if ops.is_empty() {
            continue;
        }
        out.push_str(&format!("\n{}:\n", group.heading()));
        for def in ops {
            out.push_str(&format!("  {:width$}  {}\n", def.name, def.about));
        }
    }

    out.push_str("\nServer:\n");
    for (name, about) in SERVER_COMMANDS {
        out.push_str(&format!("  {name:width$}  {about}\n"));
    }
    out.push_str(&format!(
        "  {:width$}  Open the corpus workspace in a browser\n",
        "web",
        width = width
    ));
    out
}

fn main() -> Result<()> {
    // A reader started by extract in a child of this program, so its deadline can stop it.
    // Before the command line, the runtime and the store: the child does the read and
    // nothing else. See `centinel_core::extract`'s `contained` module.
    if let Some(code) = centinel_core::extract::serve_contained_read() {
        std::process::exit(code);
    }
    run()
}

#[tokio::main]
async fn run() -> Result<()> {
    let matches = build_cli().get_matches();

    let (name, sub) = matches
        .subcommand()
        .expect("subcommand_required guarantees one");

    // Installed before the store opens, so that opening it is inside the log rather than
    // the first thing missing from it. Which levels reach stderr is [`logging`]'s
    // decision.
    logging::install(
        matches.get_flag("verbose"),
        matches.get_flag("quiet"),
        matches.get_flag("no-color-env"),
    );

    // Neither of these opens a store here: the service commands manage a process that
    // opens its own, and `web --server` reads another machine's.
    if name == "serve"
        && let Some((action, args)) = sub.subcommand()
    {
        return match action {
            "start" => service::start(&resolve_root(&matches)?, serve_argv(args)?).await,
            "stop" => service::stop().await,
            "restart" => service::restart().await,
            "status" => service::status().await,
            other => unreachable!("clap defines no `serve {other}`"),
        };
    }
    if name == "web"
        && let Some(server) = sub.get_one::<String>("server")
    {
        if sub.get_flag("rebuild") {
            crate::web::rebuild_bundle()?;
        }
        let bind = sub.get_one::<String>("bind").expect("bind has a default");
        return crate::web::open_remote(server, bind).await;
    }

    let root = resolve_root(&matches)?;
    let (config, config_path) = config_in_effect(&matches)?;
    install_budget(&matches, &config)?;
    let store = Store::open(&root)
        .await
        .with_context(|| format!("opening store at {}", root.display()))?;
    tracing::debug!(root = %root.display(), "store open");
    import_sources(&store, &config, config_path).await?;
    let ctx = Arc::new(Ctx::new(store));

    let result = match name {
        "serve" => {
            let bind = sub
                .get_one::<String>("bind")
                .expect("bind has a default")
                .clone();
            serve(ctx, &bind, sub).await
        }
        "web" => {
            let bind = sub
                .get_one::<String>("bind")
                .expect("bind has a default")
                .clone();
            let rebuilt = sub.get_flag("rebuild");
            if rebuilt {
                crate::web::rebuild_bundle()?;
            }
            crate::web::open(
                ctx,
                &bind,
                rebuilt,
                explicit_config(&matches).map(String::as_str),
            )
            .await
        }
        "mcp" => mcp::serve(ctx).await,
        op_name => run_op(ctx, op_name, sub, Output::detect(sub)).await,
    };
    // Stopped as asked is not a failure: no `Error:`, and the shell's code for ctrl-C.
    if let Err(e) = &result
        && op::is_cancelled(e)
    {
        eprintln!("{e}");
        std::process::exit(STOPPED);
    }
    result
}

/// Serves the read API, and — unless told not to — fires the configured schedules.
///
/// Public ops remain read-only for collection. Browser-session administrators manage
/// schedules through the workspace, sharing the active config with the scheduler.
/// Collection still enters through the store's one lane.
///
/// **A broken schedule refuses to start the whole command.** A server that came up happily
/// and collected nothing would say so nowhere, and the operator would find out weeks later
/// from an empty search result. This is loud at the one moment it is cheap.
///
/// `--tailscale` publishes the bound port on the tailnet before the first request, and
/// takes it down again once the socket closes. Either way, once the server is reachable
/// it writes [`service::Running`] into the store, which is how `serve start` learns where
/// it answers.
async fn serve(ctx: Arc<Ctx>, bind: &str, matches: &clap::ArgMatches) -> Result<()> {
    // Validated and running before anything is bound or published: a schedule that does
    // not parse refuses the command, and nothing that can still fail comes after the
    // tailnet mapping except the publishing itself.
    let config = matches.get_one::<String>("config").map(String::as_str);
    let (armed, schedules) = if matches.get_flag("no-schedule") {
        tracing::info!("scheduler disabled by --no-schedule");
        (
            None,
            schedule_control::ScheduleControl::load(config, "disabled by --no-schedule")?,
        )
    } else {
        let scheduler = schedule::Scheduler::new(Arc::clone(&ctx), config).await?;
        let count = scheduler.schedules().len();
        let schedules = scheduler.control();
        let (reload_tx, reload_rx) = schedule::ReloadSignal::channel();
        let armed = schedule::spawn(scheduler, reload_rx)?;
        match count {
            0 => tracing::info!("no schedules configured — `centinel schedule set` adds one"),
            n => tracing::info!(
                schedules = n,
                "scheduler armed — `centinel schedules` lists them"
            ),
        }
        install_reload_handler(reload_tx);
        (Some(armed), schedules)
    };
    // Not `--no-schedule`'s: that stops the server collecting from the world, and a
    // cleanup pass never touches a city's site.
    let cleaning = cleanup::spawn(Arc::clone(&ctx), config)?;

    let listener = http::listen(bind).await?;
    let local = listener.local_addr()?;
    let tailnet = if matches.get_flag("tailscale") {
        let pinned = matches.get_one::<u16>("tailscale-port").copied();
        let published = tailscale::publish(local, pinned).await?;
        http::publish_at(published.origin.clone());
        Some(published)
    } else {
        None
    };
    let store = ctx.store.clone();
    let served = http::serve_until_with_schedules(ctx, listener, schedules, terminate()).await;

    // Off the tailnet first: it is quick, and a manager stopping this process kills it if
    // the scheduler below takes longer than it allows.
    if let Some(published) = &tailnet {
        tailscale::unpublish(published).await;
    }
    service::Running::clear(&store);

    // The socket is closed, so the in-flight run is asked to stop at its next item
    // boundary and the scheduler is given time to write its `interrupted` record. Nothing
    // is lost by stopping there: every stage computes its work list as a subtraction, so
    // the next fire resumes from what the log says.
    if let Some(task) = cleaning {
        task.abort();
    }
    if let Some((canceller, thread)) = armed {
        tracing::info!("stopping the scheduler");
        canceller.cancel();
        if let Err(e) = thread.join() {
            tracing::warn!("the scheduler thread panicked: {e:?}");
        }
    }
    served
}

/// Resolves on `SIGTERM` or `SIGINT`.
///
/// Both, because they arrive from different places and mean the same thing here: a
/// container stopping and somebody pressing ctrl-C both want the run journal to end with a
/// record rather than with a stale lock.
///
/// The handlers are installed when this is called, not when the future is first polled: a
/// signal that lands in between must be caught, not given its default action of killing
/// the process.
#[cfg(unix)]
fn terminate() -> impl std::future::Future<Output = ()> {
    use tokio::signal::unix::{SignalKind, signal};
    let handlers = signal(SignalKind::terminate())
        .and_then(|term| signal(SignalKind::interrupt()).map(|int| (term, int)));
    async move {
        let (mut term, mut int) = match handlers {
            Ok(handlers) => handlers,
            Err(e) => {
                tracing::warn!(error = %e, "no signal handler; shutdown will not be graceful");
                return std::future::pending().await;
            }
        };
        tokio::select! {
            _ = term.recv() => tracing::info!("SIGTERM"),
            _ = int.recv() => tracing::info!("interrupted"),
        }
    }
}

#[cfg(not(unix))]
async fn terminate() {
    let _ = tokio::signal::ctrl_c().await;
}

/// A token tripped by the first [`terminate`] signal, for a run typed at a terminal.
///
/// The first ctrl-C (or `SIGTERM`) asks the run to stop at its next item boundary, so the
/// journal gets an `interrupted` record and the lane is released. A second one quits on
/// the spot, for the stage that is a long way from its next boundary; the lock it leaves
/// names a dead pid, which the next run reclaims. Either way the exit code is 130, what a
/// shell reads as stopped by ctrl-C ([`main`]).
fn interrupt() -> op::Cancel {
    let (canceller, cancel) = op::Cancel::channel();
    // Listening before the lane is taken. The second listener is made only once the
    // first has fired: every listener hears every signal, so one made now would hear the
    // first ctrl-C too and quit on it.
    let first = terminate();
    tokio::spawn(async move {
        first.await;
        tracing::info!("stopping at the next item boundary; interrupt again to quit now");
        canceller.cancel();
        terminate().await;
        std::process::exit(STOPPED);
    });
    cancel
}

/// The exit code of a command stopped as asked: the one a shell gives a process ctrl-C
/// ended.
const STOPPED: i32 = 130;

/// Re-reads the config on `SIGHUP`, so `schedule set` against a live server is not a
/// restart.
///
/// A reload that does not validate keeps the running schedule (see `Scheduler::reload`): a
/// restart is always correct and always sufficient, and a typo must not disarm a server
/// that was collecting correctly.
#[cfg(unix)]
fn install_reload_handler(tx: tokio::sync::mpsc::Sender<()>) {
    tokio::spawn(async move {
        let mut hup = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(error = %e, "SIGHUP reload unavailable; restart to pick up edits");
                return;
            }
        };
        while hup.recv().await.is_some() {
            tracing::info!("SIGHUP: re-reading the config");
            // A full queue means a reload is already pending, which is the same outcome.
            let _ = tx.try_send(());
        }
    });
}

#[cfg(not(unix))]
fn install_reload_handler(_tx: tokio::sync::mpsc::Sender<()>) {}

/// The store root in effect, nearest answer first.
///
/// 1. `--root`, or `$CENTINEL_ROOT` — clap reads the variable into the same argument, so
///    both arrive here as a path somebody typed;
/// 2. `root` in the config file — the standing preference;
/// 3. `~/.centinel` — see [`config::default_root`].
///
/// The config consulted is whichever one this invocation named, so `--config other.toml`
/// reads that file's root.
///
/// A config that does not parse is an error here rather than a fall back to the default:
/// the alternative is collecting into the wrong store and saying nothing about why.
fn resolve_root(matches: &clap::ArgMatches) -> Result<PathBuf> {
    if let Some(typed) = matches.get_one::<String>("root") {
        return Ok(config::expand_tilde(typed));
    }
    Ok(config_in_effect(matches)?.0.store_root())
}

/// The config this invocation reads, and its path: the file `--config` names, else the
/// nearest one found, else defaults and no path.
fn config_in_effect(matches: &clap::ArgMatches) -> Result<(Config, Option<PathBuf>)> {
    Ok(match explicit_config(matches) {
        Some(path) => (
            Config::from_file(Path::new(path))?,
            Some(PathBuf::from(path)),
        ),
        None => (Config::load()?, Config::locate()),
    })
}

/// Puts this process's memory budget in place: `--memory`, else `[resources] memory`, else
/// a share of the machine. Before the store opens, so nothing has reserved against another.
/// See [`centinel_core::memory`].
fn install_budget(matches: &clap::ArgMatches, config: &Config) -> Result<()> {
    let flag = matches.get_one::<u64>("memory").copied();
    centinel_core::memory::install(centinel_core::memory::Budget::resolve(
        flag,
        &config.resources,
    )?)?;
    Ok(())
}

/// Carries a legacy config's `[[source]]` blocks into the store, and gives every log that
/// predates definitions one inferred from what it holds. See [`centinel_core::catalog`].
///
/// Runs before every command and writes only what is missing, so it costs a directory
/// listing once the store is up to date. Blocks left in the config are said out loud on
/// every run: the store owns the list now, and an edit to a block nothing reads would
/// otherwise be silently ignored.
async fn import_sources(store: &Store, config: &Config, path: Option<PathBuf>) -> Result<()> {
    let imported = centinel_core::catalog::Sources::new(store)
        .import(config)
        .await?;
    for id in &imported.from_config {
        tracing::info!(source = %id, "carried the config's [[source]] block into the store");
    }
    for id in &imported.from_log {
        tracing::info!(source = %id, "defined from what its log holds");
    }
    if !config.sources.is_empty() {
        tracing::warn!(
            blocks = config.sources.len(),
            config = %path.map(|p| p.display().to_string()).unwrap_or_default(),
            "this config's [[source]] blocks are no longer read — the store owns the list; \
             delete them, and change a source with `centinel source` or the web's Sources page"
        );
    }
    Ok(())
}

/// A `--config` typed anywhere in the subcommand chain.
///
/// Walked rather than read off one level, because `--config` is an op's own argument and
/// an op can nest: it sits on `run`, but on `schedule `**`set`** — one deeper. Reading only
/// the first level found it for `run` and silently missed it for every nested action,
/// which is the whole of the bug this walk exists for.
fn explicit_config(matches: &clap::ArgMatches) -> Option<&String> {
    let mut level = matches;
    loop {
        if let Ok(found @ Some(_)) = level.try_get_one::<String>("config") {
            return found;
        }
        level = level.subcommand()?.1;
    }
}

/// What stdout should receive.
///
/// The default is decided by the destination, not by a flag: a person gets prose, a pipe
/// gets JSON. That keeps `centinel list | jq` working exactly as it did — the guarantee
/// this binary has always made — while ending the practice of printing a serialization
/// format at a human who asked a question.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Output {
    json: bool,
    color: bool,
    width: usize,
}

impl Output {
    fn detect(matches: &clap::ArgMatches) -> Self {
        let tty = std::io::stdout().is_terminal();

        // Format and colour are decided separately, because `--pretty | less -R` is a
        // real thing to want and bundling them would make it unreachable.
        let json = match (matches.get_flag("json"), matches.get_flag("pretty")) {
            (true, _) => true,
            (_, true) => false,
            _ => !tty,
        };

        let color = match matches
            .get_one::<String>("color")
            .map(String::as_str)
            .unwrap_or("auto")
        {
            "always" => true,
            "never" => false,
            // `NO_COLOR` loses to an explicit `--color always` and wins over everything else.
            _ => tty && !matches.get_flag("no-color-env"),
        };

        Self {
            json,
            color,
            width: terminal_width(),
        }
    }
}

/// The usable width, or [`DEFAULT_WIDTH`] when there is no terminal to ask.
fn terminal_width() -> usize {
    console::Term::stdout()
        .size_checked()
        .map(|(_, cols)| cols as usize)
        .unwrap_or(DEFAULT_WIDTH as u16 as usize)
}

/// Runs one op from the CLI.
///
/// CLI arguments are converted to the same JSON the HTTP and MCP surfaces send, rather
/// than being passed as a struct. That keeps the three paths genuinely identical — a
/// divergence surfaces as a deserialize failure instead of as quietly different behaviour.
///
/// The *result* takes the same route: rendering reads the erased JSON value the other two
/// surfaces receive, so a terminal can never be shown a field HTTP would not return.
async fn run_op(
    ctx: Arc<Ctx>,
    name: &str,
    matches: &clap::ArgMatches,
    output: Output,
) -> Result<()> {
    let def = op::find(name).with_context(|| format!("unknown op `{name}`"))?;
    let mut args = (def.args_from_matches)(matches)?;
    let assume_yes = matches.get_flag("yes");

    // The interactive layer sits *above* the op and fills in what was not typed. The op
    // itself never prompts: one that did would block an MCP call until the client timed
    // out and hang a script forever. See [`wizard`].
    if wizard::should_prompt(name, &args) {
        args = wizard::schedule_set(&ctx, args, assume_yes).await?;
    }

    // Progress is the log, on stderr, so stdout stays a clean JSON stream for piping. No
    // sink is passed: [`logging::invoke`] hands the op one that writes each event as a
    // line, and the line is written before the op moves on, so nothing is left to drain
    // when the report arrives. A collection run goes through the lane like a run from
    // anywhere else, and its report reads back as the op's own value.
    let value = if lane::takes_the_lane(def) {
        let args = serde_json::from_value(args).context("reading the run's arguments")?;
        let report = lane::run_at_terminal(&ctx, args, interrupt()).await?;
        serde_json::to_value(report)?
    } else {
        logging::invoke("cli", def, Arc::clone(&ctx), args, None).await?
    };

    if output.json {
        println!("{}", serde_json::to_string_pretty(&value)?);
        return promote::offer(&ctx, name, &value, output, assume_yes).await;
    }

    // Rendered through a lock and flushed once: a report is one screen of output and
    // should not interleave with anything else writing to the terminal.
    let stdout = std::io::stdout();
    let mut handle = stdout.lock();
    writeln!(handle)?;
    {
        let mut painter = Painter::new(&mut handle, output.color, output.width);
        (def.render)(&value, &mut painter)?;
    }
    writeln!(handle)?;
    handle.flush()?;
    drop(handle);

    // After the evidence, not before it: the one question an investigation leaves you
    // with, asked here rather than printed as a line to retype. A no-op for every other
    // op, and for a terminal there is nobody sitting at. See [`promote`].
    promote::offer(&ctx, name, &value, output, assume_yes).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_builds_and_validates() {
        // clap panics on malformed definitions; this is how a bad `#[op]` argument
        // struct gets caught by `cargo test` rather than by a user.
        build_cli().debug_assert();
    }

    /// `--root` must stay *absent* when nobody typed it. A clap default would satisfy
    /// [`resolve_root`]'s first branch on every invocation, so `root` in the config file
    /// would be read, parsed, and never used.
    #[test]
    fn root_is_absent_unless_something_names_it() {
        // clap folds `$CENTINEL_ROOT` into this argument, so the variable being set in
        // the test environment is indistinguishable from `--root` and would fail here.
        if std::env::var_os("CENTINEL_ROOT").is_some() {
            return;
        }
        let m = build_cli()
            .try_get_matches_from(["centinel", "doctor"])
            .unwrap();
        assert_eq!(m.get_one::<String>("root"), None);

        let m = build_cli()
            .try_get_matches_from(["centinel", "doctor", "--root", "/srv/corpus"])
            .unwrap();
        assert_eq!(
            m.get_one::<String>("root").map(String::as_str),
            Some("/srv/corpus")
        );
    }

    /// The two verbosity flags are global, so they parse wherever a hand puts them, and
    /// they contradict each other, so clap refuses both at once rather than one winning
    /// silently.
    #[test]
    fn verbosity_flags_are_global_and_exclusive() {
        let parsed = |argv: &[&str]| build_cli().try_get_matches_from(argv);
        let m = parsed(&["centinel", "doctor", "-v"]).unwrap();
        assert!(m.get_flag("verbose") && !m.get_flag("quiet"));
        let m = parsed(&["centinel", "-q", "doctor"]).unwrap();
        assert!(m.get_flag("quiet") && !m.get_flag("verbose"));
        assert!(parsed(&["centinel", "doctor", "-v", "-q"]).is_err());
    }

    /// `-y` answers a prompt this crate draws *after* the op it belongs to, so it has to
    /// parse on the subcommand rather than only ahead of it — `centinel investigate <url>
    /// -y` is where a hand puts it.
    #[test]
    fn yes_is_global_and_arrives_with_the_subcommand() {
        let flag = |argv: &[&str]| {
            let m = build_cli().try_get_matches_from(argv).unwrap();
            m.subcommand().unwrap().1.get_flag("yes")
        };
        assert!(flag(&["centinel", "investigate", "https://x.gov/", "-y"]));
        assert!(flag(&[
            "centinel",
            "--yes",
            "investigate",
            "https://x.gov/"
        ]));
        assert!(!flag(&["centinel", "investigate", "https://x.gov/"]));
    }

    /// The nesting `--config` actually has: on `run` at one level, on `schedule set` at
    /// two. Reading a fixed level found one and silently missed the other, which put the
    /// store somewhere the named config never asked for.
    #[test]
    fn a_config_typed_at_any_depth_is_found() {
        let at = |argv: &[&str]| {
            let matches = build_cli().try_get_matches_from(argv).unwrap();
            explicit_config(&matches).cloned()
        };
        assert_eq!(
            at(&["centinel", "run", "--config", "a.toml"]).as_deref(),
            Some("a.toml")
        );
        assert_eq!(
            at(&["centinel", "schedule", "set", "--config", "b.toml"]).as_deref(),
            Some("b.toml")
        );
        assert_eq!(at(&["centinel", "doctor"]), None);
    }

    /// `serve start` writes its flags into a unit that runs `serve` somewhere else, later.
    /// What it writes has to parse back as the same server — and with the config pinned to
    /// an absolute path, because the service runs in the store root.
    #[test]
    fn serve_start_hands_the_service_the_serve_it_was_given() {
        let m = build_cli()
            .try_get_matches_from([
                "centinel",
                "serve",
                "start",
                "--bind",
                "127.0.0.1:9000",
                "--no-schedule",
                "--config",
                "here.toml",
                "--tailscale",
                "--tailscale-port",
                "8443",
                "--memory",
                "1.5GB",
            ])
            .unwrap();
        let (_, serve) = m.subcommand().unwrap();
        let (action, start) = serve.subcommand().unwrap();
        assert_eq!(action, "start");

        let argv = serve_argv(start).unwrap();
        let m = build_cli()
            .try_get_matches_from(
                ["centinel".to_string(), "serve".to_string()]
                    .into_iter()
                    .chain(argv),
            )
            .unwrap();
        let (_, serve) = m.subcommand().unwrap();
        assert!(
            serve.subcommand().is_none(),
            "the service runs `serve` itself"
        );
        assert_eq!(serve.get_one::<String>("bind").unwrap(), "127.0.0.1:9000");
        assert!(serve.get_flag("no-schedule"));
        assert!(serve.get_flag("tailscale"));
        assert_eq!(serve.get_one::<u16>("tailscale-port"), Some(&8443));
        assert_eq!(
            serve.get_one::<u64>("memory"),
            Some(&1_500_000_000),
            "the budget is the server's, where its schedules run"
        );
        let config = Path::new(serve.get_one::<String>("config").unwrap());
        assert!(
            config.is_absolute() && config.ends_with("here.toml"),
            "{config:?}"
        );
    }

    #[test]
    fn every_registered_op_is_a_subcommand() {
        let cli = build_cli();
        let names: Vec<_> = cli.get_subcommands().map(|s| s.get_name()).collect();
        for def in op::all() {
            assert!(
                names.contains(&def.name),
                "op `{}` is registered but missing from the CLI",
                def.name
            );
        }
        assert!(names.contains(&"serve"));
        assert!(names.contains(&"mcp"));
    }

    /// `run` and `source` are the two commands someone new should see first, so they
    /// have to actually be registered rather than merely written about in the docs.
    #[test]
    fn the_pipeline_group_holds_run_and_source() {
        let names: Vec<_> = op::in_group(Group::Pipeline)
            .iter()
            .map(|d| d.name)
            .collect();
        assert!(names.contains(&"run"), "{names:?}");
        assert!(names.contains(&"source"), "{names:?}");
    }

    /// Hiding the subcommands from clap's own list means this overview is now the only
    /// place they are named. An op missing from it would be invisible to anyone reading
    /// `--help`, while still parsing perfectly — the exact failure the registry exists
    /// to prevent, reintroduced one layer up.
    #[test]
    fn the_overview_lists_every_op_and_every_server_command() {
        let overview = command_overview();
        for def in op::all() {
            assert!(
                overview.contains(def.name),
                "op `{}` is registered but missing from --help",
                def.name
            );
        }
        for (name, _) in SERVER_COMMANDS {
            assert!(overview.contains(name), "`{name}` missing from --help");
        }
    }

    /// Headings are the whole point; a group that silently emptied would take its ops
    /// with it.
    #[test]
    fn every_group_with_ops_gets_a_heading() {
        let overview = command_overview();
        for group in Group::ORDER {
            if op::in_group(group).is_empty() {
                continue;
            }
            assert!(
                overview.contains(&format!("{}:", group.heading())),
                "group `{}` has ops but no heading",
                group.heading()
            );
        }
        // The two commands that make the flat list confusing must lead it.
        let pipeline = overview.find("Pipeline:").expect("pipeline heading");
        let stages = overview.find("Stages:").expect("stages heading");
        assert!(pipeline < stages, "run must be listed above its own stages");
    }

    #[test]
    fn ops_are_actually_registered() {
        // Guards against the failure mode where `inventory` collects nothing because
        // the ops module was optimised out — which would make every surface silently empty.
        let all = op::all();
        assert!(!all.is_empty(), "no ops registered");
        for expected in ["doctor", "ingest", "list"] {
            assert!(op::find(expected).is_some(), "missing op `{expected}`");
        }
    }
}
