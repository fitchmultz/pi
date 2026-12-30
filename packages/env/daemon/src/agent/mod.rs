//! `pi-env agent` and its setup commands (docs/agent.md): a machine enrolled with Radius that serves pi-env sessions
//! and port forwards to its owner through the relay, kept running by a user service.
//!
//! - `install`: copy this binary into the data directory, enroll, and install and start the service.
//! - `enroll`: enrollment only, by code or through the device flow.
//! - `agent`: the relay host itself, what the service runs.
//! - `status`, `uninstall`, `paths`.

mod channel;
mod forwards;
mod http;
mod log;
#[cfg(unix)]
mod login_env;
mod net;
mod oauth;
mod origin;
mod proxy;
mod relay;
mod service;
mod state;
mod visitors;
mod ws;

pub use forwards::Forwards;

/// `duration` scaled by `PI_ENV_AGENT_TIME_SCALE` (a factor, default 1), read once: the agent's tests set it below 1
/// so the waits they exercise (reconnect retries, the heartbeat's tick, the local connect timeout, a close's wait) take
/// a fraction of their real time. What the waits do is unchanged.
fn scaled(duration: std::time::Duration) -> std::time::Duration {
    static SCALE: std::sync::OnceLock<f64> = std::sync::OnceLock::new();
    let scale = *SCALE.get_or_init(|| {
        std::env::var("PI_ENV_AGENT_TIME_SCALE")
            .ok()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| *value > 0.0)
            .unwrap_or(1.0)
    });
    duration.mul_f64(scale)
}

use net::Origin;
use relay::{Agent, Tokens};
use serde_json::{Value, json};
use state::{AgentConfig, Credentials, State};
use std::io::Read;
use std::sync::{Arc, Mutex};

const DEFAULT_GATEWAY: &str = "https://radius.pi.dev";

/// The setup commands and their options; installers look for an option here to learn whether this pi-env has it.
pub const USAGE: &str = "usage:
  pi-env install [--gateway URL] [--code CODE | --code-stdin] [--name NAME] [--state DIR] [--no-service]
                 [--service-name NAME] [--managed-by NAME] [--force]
  pi-env enroll [--gateway URL] [--code CODE | --code-stdin] [--name NAME] [--state DIR]
  pi-env agent [--state DIR]
  pi-env status [--state DIR]
  pi-env uninstall [--state DIR] [--keep-state] [--keep-registration] [--force]
  pi-env paths [--state DIR] [--json]";

/// Run `pi-env <command> <args>`; returns the exit code.
pub fn main(command: &str, args: &[String]) -> i32 {
    let options = match Options::parse(command, args) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("pi-env {command}: {error}\n{USAGE}");
            return 2;
        }
    };
    // The agent logs them instead: a service's stderr goes nowhere one looks.
    if command != "agent" {
        for warning in ignored_variables(&options.state) {
            eprintln!("pi-env: warning: {warning}");
        }
    }
    let result = match command {
        "agent" => run_agent(&options),
        "install" => install(&options),
        "enroll" => enroll_command(&options),
        "status" => {
            println!("{}", status(&options.state));
            Ok(())
        }
        "paths" => {
            paths(&options);
            Ok(())
        }
        _ => uninstall(&options),
    };
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("pi-env {command}: {error}");
            1
        }
    }
}

struct Options {
    state: State,
    gateway: Option<String>,
    code: Option<String>,
    name: Option<String>,
    no_service: bool,
    keep_state: bool,
    service_name: Option<String>,
    json: bool,
    managed_by: Option<String>,
    /// `install`: replace the installed binary even with an older or the same version. `uninstall`: go on when the
    /// gateway cannot unregister the machine.
    force: bool,
    keep_registration: bool,
}

impl Options {
    fn parse(command: &str, args: &[String]) -> Result<Options, String> {
        let allowed: &[&str] = match command {
            "install" => &[
                "--gateway",
                "--code",
                "--code-stdin",
                "--name",
                "--state",
                "--no-service",
                "--service-name",
                "--managed-by",
                "--force",
            ],
            "enroll" => &["--gateway", "--code", "--code-stdin", "--name", "--state"],
            "uninstall" => &["--state", "--keep-state", "--keep-registration", "--force"],
            "paths" => &["--state", "--json"],
            _ => &["--state"],
        };
        let mut state = None;
        let mut options = Options {
            state: State::new(None),
            gateway: None,
            code: None,
            name: None,
            no_service: false,
            keep_state: false,
            service_name: None,
            json: false,
            managed_by: None,
            force: false,
            keep_registration: false,
        };
        let mut code_stdin = false;
        let mut rest = args.iter();
        while let Some(arg) = rest.next() {
            if !allowed.contains(&arg.as_str()) {
                return Err(format!("unknown option {arg}"));
            }
            let mut value = || {
                rest.next()
                    .cloned()
                    .ok_or_else(|| format!("{arg} needs a value"))
            };
            match arg.as_str() {
                "--state" => state = Some(value()?),
                "--gateway" => options.gateway = Some(value()?),
                "--code" => options.code = Some(value()?),
                "--name" => options.name = Some(value()?).filter(|name| !name.trim().is_empty()),
                "--service-name" => options.service_name = Some(value()?),
                "--managed-by" => {
                    options.managed_by = Some(value()?).filter(|name| !name.trim().is_empty())
                }
                "--code-stdin" => code_stdin = true,
                "--no-service" => options.no_service = true,
                "--json" => options.json = true,
                "--force" => options.force = true,
                "--keep-registration" => options.keep_registration = true,
                _ => options.keep_state = true,
            }
        }
        if code_stdin {
            if options.code.is_some() {
                return Err("--code and --code-stdin exclude each other".into());
            }
            let mut code = String::new();
            std::io::stdin()
                .read_to_string(&mut code)
                .map_err(|error| format!("reading the code from stdin: {error}"))?;
            options.code = Some(code.trim().to_string()).filter(|code| !code.is_empty());
        }
        options.state = State::new(state.as_deref());
        Ok(options)
    }
}

/// Enroll unless already enrolled with this gateway. A code always enrolls anew (see `redeem`); the device flow enrolls
/// a new machine.
fn enroll(options: &Options) -> Result<AgentConfig, String> {
    let state = &options.state;
    let existing = state.agent()?;
    let origin = Origin::parse(&gateway(options, existing.as_ref()))?;
    let gateway = origin.text();
    if let Some(mut config) = kept(options)? {
        if options.name.is_some() && options.name != config.name {
            config.name = options.name.clone();
            state.write_agent(&config)?;
        }
        return Ok(config);
    }
    let name = options
        .name
        .clone()
        .or_else(|| existing.as_ref().and_then(|config| config.name.clone()));
    let known = existing
        .as_ref()
        .filter(|config| config.gateway == gateway)
        .map(|config| config.server_id.clone());
    let (server_id, grant) = match &options.code {
        Some(code) => redeem(&origin, code, known, name.as_deref())?,
        None => {
            let server_id = new_server_id();
            let grant = oauth::device_flow(&origin, &server_id, |url, code| {
                eprintln!(
                    "To register this machine with Radius, open {url} and confirm the code {code}"
                );
            })
            .map_err(|error| format!("enrollment: {error}"))?;
            (server_id, grant)
        }
    };
    let (Some(organization_id), Some(principal_id), Some(refresh_token)) = (
        grant.organization_id.clone(),
        grant.principal_id.clone(),
        grant.refresh_token.clone(),
    ) else {
        return Err("enrollment: the token response lacks the owner or a refresh token".into());
    };
    state.create()?;
    state.write_credentials(&Credentials {
        access_token: grant.access_token.clone(),
        refresh_token,
        expires_at: grant.expires_at(log::now_ms()),
    })?;
    let config = AgentConfig {
        gateway,
        server_id: grant.server_id.clone().unwrap_or(server_id),
        organization_id,
        principal_id,
        public_origin: grant.public_origin.clone(),
        name,
        // The binary and who installed the agent stay what they were.
        service: existing.as_ref().and_then(|config| config.service.clone()),
        managed_by: existing
            .as_ref()
            .and_then(|config| config.managed_by.clone()),
        version: existing.and_then(|config| config.version),
    };
    state.write_agent(&config)?;
    Ok(config)
}

/// Redeem an enrollment code: with the machine's `known` server ID if it has one, else a new one. A re-enroll code is
/// bound to one machine and names it when the ID differs (`server_id_mismatch`): redeem again with that ID. An
/// ordinary code enrolls new machines only and refuses a known ID (`server_id_claimed`): redeem again with a new one,
/// which makes this a new machine.
fn redeem(
    origin: &Origin,
    code: &str,
    known: Option<String>,
    name: Option<&str>,
) -> Result<(String, oauth::Grant), String> {
    let mut fresh = known.is_none();
    let mut server_id = known.unwrap_or_else(new_server_id);
    // Each answer leads to at most one other ID: a mismatch names the bound one, a claim asks for a new one.
    for _ in 0..3 {
        match oauth::redeem_code(origin, code, &server_id, name) {
            Ok(grant) => return Ok((server_id, grant)),
            Err(oauth::TokenError::Claimed) if !fresh => {
                let new = new_server_id();
                eprintln!(
                    "The code enrolls a new machine: the server ID changes from {server_id} to {new}"
                );
                server_id = new;
                fresh = true;
            }
            Err(oauth::TokenError::Mismatch(bound)) if bound != server_id => server_id = bound,
            Err(error) => return Err(format!("enrollment: {error}")),
        }
    }
    Err("enrollment: the gateway kept refusing the server ID".into())
}

/// The gateway to enroll with: `--gateway`, else the enrolled one, else Radius' own.
fn gateway(options: &Options, existing: Option<&AgentConfig>) -> String {
    options
        .gateway
        .clone()
        .or_else(|| existing.map(|config| config.gateway.clone()))
        .unwrap_or_else(|| DEFAULT_GATEWAY.into())
}

/// The enrollment that stays as it is: enrolled with this gateway, with credentials, and no code given.
fn kept(options: &Options) -> Result<Option<AgentConfig>, String> {
    let state = &options.state;
    let Some(config) = state.agent()? else {
        return Ok(None);
    };
    let gateway = Origin::parse(&gateway(options, Some(&config)))?.text();
    let keep =
        options.code.is_none() && config.gateway == gateway && state.credentials()?.is_some();
    Ok(keep.then_some(config))
}

/// `enroll`: refused while an agent runs on this state, which would later write its old grant over the new one.
fn enroll_command(options: &Options) -> Result<(), String> {
    if kept(options)?.is_none()
        && let Some(pid) = service::running_agent(&options.state)
    {
        return Err(format!(
            "an agent runs with this state (pid {pid}): stop it first, or use pi-env install, which restarts it"
        ));
    }
    let config = enroll(options)?;
    println!("{}", enrollment_json(&config, None));
    Ok(())
}

/// `install`: enroll, put the binary in place and (re)start the service; nothing at all when the installed agent
/// already is what it would make (`unchanged`).
fn install(options: &Options) -> Result<(), String> {
    // TODO: take a file lock in the data directory around `install` and `uninstall`: two Pis on one computer (the Mac
    // app and a dev server, say) may both run `install` at their start, and nothing keeps them apart yet.
    let state = &options.state;
    if let Some(config) = unchanged(options)? {
        return install_nothing(options, config);
    }
    let previous = state.agent()?.and_then(|config| config.service);
    // Stopped before enrolling, so it cannot write its old grant over the new one, and before the binary is replaced
    // (on Windows a running binary cannot be).
    let stopped = service::stop_agent(state, previous.as_ref());
    let snapshot = match EnrollmentSnapshot::capture(state) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            if let Some(record) = previous
                .as_ref()
                .filter(|record| record.kind != service::NONE)
                && let Err(rollback_error) = restart_managed_service(state, &record.name)
            {
                return Err(format!("{error}; rollback failed: {rollback_error}"));
            }
            return Err(error);
        }
    };
    let (mut config, binary, installed) = install_steps(
        state,
        &snapshot,
        previous.as_ref(),
        || enroll(options),
        |config| copy_binary(state, config.version.as_deref(), options.force),
        || {
            if options.no_service {
                Ok(None)
            } else {
                service::install(state, options.service_name.as_deref()).map(Some)
            }
        },
        |name| restart_managed_service(state, name),
    )?;
    // A kept binary without a recorded version is this one, run from its installed place.
    if binary == Binary::Replaced || config.version.is_none() {
        config.version = Some(crate::VERSION.into());
    }
    if options.managed_by.is_some() {
        config.managed_by = options.managed_by.clone();
    }
    let mut installed = installed.unwrap_or_else(|| service::Installed {
        record: state::ServiceRecord {
            kind: service::NONE.into(),
            name: "pi-env".into(),
        },
        notes: service::skipped_notes(state),
        linger: None,
    });
    if let (Some(pid), service::NONE) = (stopped, installed.record.kind.as_str()) {
        installed.notes.insert(
            0,
            format!("Stopped the running agent (pid {pid}); it was not started again."),
        );
    }
    for note in &installed.notes {
        eprintln!("{note}");
    }
    config.service = Some(installed.record.clone());
    state.write_agent(&config)?;
    let mut line = enrollment_json(&config, Some(&installed.record.kind));
    line["notes"] = json!(installed.notes);
    line["linger"] = json!(installed.linger);
    line["changed"] = json!(true);
    line["binary"] = json!(binary.text());
    println!("{line}");
    Ok(())
}

/// Snapshot of `agent.json` and `credentials.json` before `install` mutates them, so a failed install restores the
/// exact previous identity (or removes newly created files) before restarting the previous managed service.
struct EnrollmentSnapshot {
    agent: Option<Vec<u8>>,
    credentials: Option<Vec<u8>>,
}

impl EnrollmentSnapshot {
    fn capture(state: &State) -> Result<EnrollmentSnapshot, String> {
        Ok(EnrollmentSnapshot {
            agent: read_optional(&state.path("agent.json"))?,
            credentials: read_optional(&state.path("credentials.json"))?,
        })
    }

    fn restore(&self, state: &State) -> Result<(), String> {
        restore_file(&state.path("agent.json"), self.agent.as_deref(), false)?;
        restore_file(
            &state.path("credentials.json"),
            self.credentials.as_deref(),
            true,
        )
    }
}

fn read_optional(path: &std::path::Path) -> Result<Option<Vec<u8>>, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn restore_file(path: &std::path::Path, bytes: Option<&[u8]>, private: bool) -> Result<(), String> {
    match bytes {
        Some(bytes) => state::write_atomic(path, bytes, private)
            .map_err(|error| format!("{}: {error}", path.display())),
        None => match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("{}: {error}", path.display())),
        },
    }
}

/// Restart a previously managed service during rollback; a manual-install fallback (`kind == NONE`, as on Linux when
/// user systemd is unavailable) leaves the agent stopped, so treat it as a rollback failure carrying its manual notes.
fn restart_managed_service(state: &State, name: &str) -> Result<(), String> {
    verify_managed_restart(service::install(state, Some(name)))
}

fn verify_managed_restart(result: Result<service::Installed, String>) -> Result<(), String> {
    let installed = result?;
    if installed.record.kind == service::NONE {
        if installed.notes.is_empty() {
            return Err("service manager unavailable; agent was not restarted".into());
        }
        return Err(installed.notes.join("; "));
    }
    Ok(())
}

/// Run the post-stop install steps; if any step fails, restore the pre-install enrollment state before restarting the
/// previously managed service (skipping service restart if restoring state itself fails, and appending any rollback
/// error to the original error).
fn install_steps<C, B, I, R>(
    state: &State,
    snapshot: &EnrollmentSnapshot,
    previous: Option<&state::ServiceRecord>,
    enroll_step: impl FnOnce() -> Result<C, String>,
    copy_step: impl FnOnce(&C) -> Result<B, String>,
    install_step: impl FnOnce() -> Result<Option<I>, String>,
    mut restore: R,
) -> Result<(C, B, Option<I>), String>
where
    R: FnMut(&str) -> Result<(), String>,
{
    let fail = |error: String, restore: &mut R| -> String {
        let rollback = (|| -> Result<(), String> {
            snapshot.restore(state)?;
            if let Some(record) = previous.filter(|record| record.kind != service::NONE) {
                restore(&record.name)?;
            }
            Ok(())
        })();
        match rollback {
            Ok(()) => error,
            Err(rollback_error) => format!("{error}; rollback failed: {rollback_error}"),
        }
    };
    let config = match enroll_step() {
        Ok(config) => config,
        Err(error) => return Err(fail(error, &mut restore)),
    };
    let binary = match copy_step(&config) {
        Ok(binary) => binary,
        Err(error) => return Err(fail(error, &mut restore)),
    };
    let installed = match install_step() {
        Ok(installed) => installed,
        Err(error) => return Err(fail(error, &mut restore)),
    };
    Ok((config, binary, installed))
}

/// The installed agent when `install` would change nothing: no `--force`, the enrollment is kept (`kept`), the binary
/// too, the name is the same, and the service it would install (same kind and name) runs. Running an installer again
/// then leaves the agent and its sessions alone.
fn unchanged(options: &Options) -> Result<Option<AgentConfig>, String> {
    let state = &options.state;
    let Some(config) = kept(options)? else {
        return Ok(None);
    };
    let same_name = options.name.is_none() || options.name == config.name;
    let same_service = config.service.as_ref().is_some_and(|record| {
        let same = if options.no_service {
            record.kind == service::NONE
        } else {
            record.kind != service::NONE
                && record.name
                    == options
                        .service_name
                        .as_deref()
                        .unwrap_or(service::default_name())
        };
        same && service::status(state, record) == "running"
    });
    let same = !options.force
        && same_name
        && same_service
        && !replaces_binary(state, config.version.as_deref(), false);
    Ok(same.then_some(config))
}

/// `install` when nothing changes: only a new `--managed-by` is recorded, which needs no restart.
fn install_nothing(options: &Options, mut config: AgentConfig) -> Result<(), String> {
    if options.managed_by.is_some() && options.managed_by != config.managed_by {
        config.managed_by = options.managed_by.clone();
        options.state.write_agent(&config)?;
    }
    let kind = config.service.as_ref().map(|record| record.kind.as_str());
    let mut line = enrollment_json(&config, kind);
    line["notes"] = json!([]);
    line["linger"] = Value::Null;
    line["changed"] = json!(false);
    line["binary"] = json!(Binary::Kept.text());
    println!("{line}");
    Ok(())
}

/// What `install` did with the binary at `<data>/bin/pi-env`.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Binary {
    Replaced,
    Kept,
}

impl Binary {
    fn text(self) -> &'static str {
        match self {
            Binary::Replaced => "replaced",
            Binary::Kept => "kept",
        }
    }
}

/// Whether `install` replaces the installed binary, whose version is `installed`: when there is none or its version is
/// unknown, when this one is newer, or with `force`. Never with an older or the same version, so two pi-envs on one
/// machine (an app and a checkout, say) do not keep replacing each other's binary; and never by itself.
fn replaces_binary(state: &State, installed: Option<&str>, force: bool) -> bool {
    let target = state.binary();
    let source = match std::env::current_exe() {
        Ok(source) => source,
        // `copy_binary` reports it.
        Err(_) => return true,
    };
    if same_file(&source, &target) {
        return false;
    }
    match installed {
        _ if force || !target.exists() => true,
        Some(installed) => newer(crate::VERSION, installed),
        None => true,
    }
}

fn same_file(a: &std::path::Path, b: &std::path::Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Whether version `a` is newer than `b`. The release (`1.10.0`) compares as dotted numbers, a part that is no number
/// counting as 0; of one release, a build of CI's (`1.10.0-build.202612181130`, build.rs), made from the commits after
/// it, is newer than the release, and of two builds the later one. Any other suffix (from a `-` or `+` on) is ignored.
fn newer(a: &str, b: &str) -> bool {
    let (a, b) = (ordered(a), ordered(b));
    for index in 0..a.0.len().max(b.0.len()) {
        let (x, y) = (
            a.0.get(index).copied().unwrap_or(0),
            b.0.get(index).copied().unwrap_or(0),
        );
        if x != y {
            return x > y;
        }
    }
    a.1 > b.1
}

/// A version as `newer` orders it: its release's numbers, then its build (`0` for the release itself).
fn ordered(version: &str) -> (Vec<u64>, u64) {
    let mut parts = version.splitn(2, ['-', '+']);
    let core = parts.next().unwrap_or_default();
    let build = parts
        .next()
        .and_then(|suffix| suffix.strip_prefix("build."))
        .and_then(|build| build.parse().ok())
        .unwrap_or(0);
    let numbers = core
        .split('.')
        .map(|part| part.trim().parse().unwrap_or(0))
        .collect();
    (numbers, build)
}

/// Copy the running binary to `<state>/bin/pi-env` when `replaces_binary` says so, through a new file: a running
/// binary is never written over.
fn copy_binary(state: &State, installed: Option<&str>, force: bool) -> Result<Binary, String> {
    if !replaces_binary(state, installed, force) {
        return Ok(Binary::Kept);
    }
    let source =
        std::env::current_exe().map_err(|error| format!("finding this binary: {error}"))?;
    let target = state.binary();
    let directory = target.parent().unwrap();
    std::fs::create_dir_all(directory)
        .map_err(|error| format!("{}: {error}", directory.display()))?;
    let temporary = target.with_extension("new");
    let copied = std::fs::copy(&source, &temporary).and_then(|_| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::rename(&temporary, &target)
    });
    copied.map_err(|error| {
        let _ = std::fs::remove_file(&temporary);
        format!("installing {}: {error}", target.display())
    })?;
    Ok(Binary::Replaced)
}

fn enrollment_json(config: &AgentConfig, service: Option<&str>) -> Value {
    let mut value = json!({
        "server_id": config.server_id,
        "organization_id": config.organization_id,
        "public_origin": config.public_origin,
    });
    if let Some(service) = service {
        value["service"] = json!(service);
    }
    value
}

fn status(state: &State) -> Value {
    let config = state.agent().ok().flatten();
    let enrolled = config.is_some() && state.credentials().ok().flatten().is_some();
    let service = config
        .as_ref()
        .and_then(|config| config.service.as_ref())
        .map(|record| {
            json!({
                "kind": record.kind,
                "name": record.name,
                "state": service::status(state, record),
            })
        });
    json!({
        "enrolled": enrolled,
        "dataDir": state.dir,
        "stateDir": state.state_dir,
        "serverId": config.as_ref().map(|config| &config.server_id),
        "organizationId": config.as_ref().map(|config| &config.organization_id),
        "principalId": config.as_ref().map(|config| &config.principal_id),
        "gateway": config.as_ref().map(|config| &config.gateway),
        "name": config.as_ref().and_then(|config| config.name.as_ref()),
        "publicOrigin": config.as_ref().and_then(|config| config.public_origin.as_ref()),
        "service": service,
        "relay": state.status(),
        "managedBy": config.as_ref().and_then(|config| config.managed_by.as_ref()),
        "version": config.as_ref().and_then(|config| config.version.as_ref()),
    })
}

/// `uninstall`: unregister the machine at Radius (unless `--keep-registration`), then stop and remove the service
/// and (unless `--keep-state`) the directories. When the gateway cannot unregister it, nothing is removed unless
/// `--force`.
fn uninstall(options: &Options) -> Result<(), String> {
    let state = &options.state;
    let config = state.agent()?;
    let record = config.as_ref().and_then(|config| config.service.clone());
    // Stopped first, so the agent cannot refresh the token while it is revoked.
    service::stop_agent(state, record.as_ref());
    let unregistered = match unregister(options, config.as_ref()) {
        Ok(unregistered) => unregistered,
        Err(error) if options.force => {
            eprintln!(
                "Could not unregister this machine ({error}); it stays listed at Radius: remove it in Radius's Machines view."
            );
            false
        }
        Err(error) => {
            // The machine keeps running as it was.
            if let Some(record) = record.filter(|record| record.kind != service::NONE) {
                let _ = service::install(state, Some(&record.name));
            }
            return Err(format!(
                "could not unregister this machine ({error}). Nothing was removed; \
                 pass --force to uninstall anyway (the machine then stays listed at Radius)"
            ));
        }
    };
    if let Some(record) = &record {
        service::uninstall(state, record)?;
    }
    if !options.keep_state {
        for dir in [&state.dir, &state.state_dir] {
            match std::fs::remove_dir_all(dir) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return Err(format!("removing {}: {error}", dir.display()));
                }
                _ => {}
            }
        }
    }
    println!(
        "{}",
        json!({
            "uninstalled": true,
            "stateRemoved": !options.keep_state,
            "unregistered": unregistered,
        })
    );
    Ok(())
}

/// Revoke the machine's grant, which removes its registration at Radius; whether it did (`false` with
/// `--keep-registration` or without an enrollment with credentials).
fn unregister(options: &Options, config: Option<&AgentConfig>) -> Result<bool, String> {
    let Some(config) = config.filter(|_| !options.keep_registration) else {
        return Ok(false);
    };
    let Some(credentials) = options.state.credentials()? else {
        return Ok(false);
    };
    oauth::revoke(&Origin::parse(&config.gateway)?, &credentials.refresh_token)?;
    Ok(true)
}

fn run_agent(options: &Options) -> Result<(), String> {
    let state = options.state.clone();
    // First, while no other thread runs: changing the environment is not thread-safe, and threads inherit the
    // signal mask the exit handler sets.
    #[cfg(unix)]
    let login = login_env::adopt();
    let config = state
        .agent()?
        .ok_or("not enrolled: run pi-env install or pi-env enroll first")?;
    let credentials = state
        .credentials()?
        .ok_or("no credentials.json: enroll again")?;
    let agent = Arc::new(Agent {
        gateway: Origin::parse(&config.gateway)?,
        tokens: Tokens::new(state.clone(), Origin::parse(&config.gateway)?, credentials),
        forwards: Arc::new(Forwards::open(
            state.path("forwards.json"),
            config.public_origin.clone(),
        )?),
        sessions: Mutex::new(Vec::new()),
        state: state.clone(),
        config,
    });
    {
        let agent = agent.clone();
        // Stopping the agent (the service manager's SIGTERM) leaves no command of any session running.
        crate::sys::on_exit_signal(move |signal| {
            relay::exit(&agent, &format!("signal {signal}"), 128 + signal)
        });
    }
    log::open(state.state_dir.join("agent.log"));
    log::line(&format!(
        "pi-env agent {} for server {} at {}",
        crate::VERSION,
        agent.config.server_id,
        agent.config.gateway
    ));
    for warning in ignored_variables(&state) {
        log::line(&format!("warning: {warning}"));
    }
    #[cfg(unix)]
    match login {
        Ok(count) => log::line(&format!(
            "adopted {count} variables of the login environment"
        )),
        Err(error) => log::line(&format!("keeping the service environment: {error}")),
    }
    relay::run(agent)
}

/// The warnings for `XDG_*` variables pi-env does not follow (`paths::ignored_variables`), when `state` is the
/// platform's directories: with `--state` or `~/.pi/env` no variable would have placed them.
fn ignored_variables(state: &State) -> Vec<String> {
    if state.one {
        Vec::new()
    } else {
        crate::paths::this_machine_warnings()
    }
}

/// `paths`: the agent's directories and this machine's Tools folder, as lines or (`--json`) one JSON object.
fn paths(options: &Options) {
    let state = &options.state;
    let tools = crate::paths::this_machine().tools;
    if options.json {
        println!(
            "{}",
            json!({ "data": state.dir, "state": state.state_dir, "tools": tools })
        );
        return;
    }
    println!("data   {}", state.dir.display());
    println!("state  {}", state.state_dir.display());
    println!("tools  {tools}");
}

/// A random UUIDv4 for a new server, lowercase.
fn new_server_id() -> String {
    let mut bytes = random_bytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// `count` bytes from the system's secure random source.
pub fn random_bytes(count: usize) -> Vec<u8> {
    use aws_lc_rs::rand::SecureRandom;
    let mut bytes = vec![0u8; count];
    aws_lc_rs::rand::SystemRandom::new()
        .fill(&mut bytes)
        .expect("the system random source works");
    bytes
}

/// This machine's host name, the name a machine without a configured one connects with.
pub fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];
        // SAFETY: gethostname writes at most `buffer.len()` bytes into the buffer.
        if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0 {
            let end = buffer
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(buffer.len());
            let name = String::from_utf8_lossy(&buffer[..end]).into_owned();
            if !name.is_empty() {
                return name;
            }
        }
    }
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "pi-env".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions_as_dotted_numbers() {
        assert!(newer("1.10.0", "1.9.9"));
        assert!(newer("2.0", "1.99.99"));
        assert!(newer("1.10.1", "1.10"));
        assert!(!newer("1.10.0", "1.10.0"));
        assert!(!newer("1.10", "1.10.0"));
        assert!(!newer("1.9.0", "1.10.0"));
        assert!(!newer("1.10.0-dev.3", "1.10.0"));
        assert!(!newer("1.10.0", "1.10.0+build.7"));
        assert!(newer("1.10.0", "garbage"));
    }

    #[test]
    fn orders_ci_builds_after_their_release_and_by_their_time() {
        assert!(newer("1.10.0-build.202612181130", "1.10.0"));
        assert!(!newer("1.10.0", "1.10.0-build.202612181130"));
        assert!(newer(
            "1.10.0-build.202612190800",
            "1.10.0-build.202612181130"
        ));
        assert!(!newer(
            "1.10.0-build.202612181130",
            "1.10.0-build.202612181130"
        ));
        assert!(newer("1.11.0", "1.10.0-build.202612181130"));
        assert!(!newer("1.10.0-build.202612181130", "1.11.0"));
    }

    #[test]
    fn install_steps_restores_previous_identity_before_restarting_managed_service() {
        use std::sync::atomic::{AtomicU64, Ordering};

        static SEQ: AtomicU64 = AtomicU64::new(0);
        let temp_state = || {
            let dir = std::env::temp_dir().join(format!(
                "pi-env-install-rollback-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let state = State::new(Some(dir.to_str().unwrap()));
            state.create().unwrap();
            (dir, state)
        };
        let managed = state::ServiceRecord {
            kind: "launchd".into(),
            name: "dev.pi.env.custom".into(),
        };
        let old_config = AgentConfig {
            gateway: "https://old.example".into(),
            server_id: "srv-old".into(),
            organization_id: "org-old".into(),
            principal_id: "usr-old".into(),
            public_origin: Some("https://old.rdtun.example".into()),
            name: Some("old-machine".into()),
            service: Some(managed.clone()),
            managed_by: Some("pi-roam".into()),
            version: Some("1.0.0".into()),
        };
        let old_creds = Credentials {
            access_token: "old-access".into(),
            refresh_token: "old-refresh".into(),
            expires_at: 111_000,
        };
        let new_config = AgentConfig {
            gateway: "https://new.example".into(),
            server_id: "srv-new".into(),
            organization_id: "org-new".into(),
            principal_id: "usr-new".into(),
            public_origin: Some("https://new.rdtun.example".into()),
            name: Some("new-machine".into()),
            service: Some(managed.clone()),
            managed_by: None,
            version: Some("1.0.0".into()),
        };
        let new_creds = Credentials {
            access_token: "new-access".into(),
            refresh_token: "new-refresh".into(),
            expires_at: 222_000,
        };

        // 1. Re-enrolling under a new owner and failing in `copy_binary` or `service::install` must restore the
        //    previous persisted config & credentials (with mode 0600 on Unix) BEFORE restarting the old service.
        for fail_in_copy in [true, false] {
            let (dir, state) = temp_state();
            state.write_agent(&old_config).unwrap();
            state.write_credentials(&old_creds).unwrap();
            let snapshot = EnrollmentSnapshot::capture(&state).unwrap();

            let mut restored = Vec::new();
            let err = install_steps::<_, (), (), _>(
                &state,
                &snapshot,
                Some(&managed),
                || {
                    state.write_credentials(&new_creds)?;
                    state.write_agent(&new_config)?;
                    Ok(new_config.clone())
                },
                |_| {
                    if fail_in_copy {
                        Err("copy failed".into())
                    } else {
                        Ok(())
                    }
                },
                || Err("service install failed".into()),
                |name| {
                    // Verify disk identity is already restored when the service restart runs.
                    assert_eq!(state.agent().unwrap(), Some(old_config.clone()));
                    assert_eq!(state.credentials().unwrap(), Some(old_creds.clone()));
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let mode = std::fs::metadata(state.path("credentials.json"))
                            .unwrap()
                            .permissions()
                            .mode();
                        assert_eq!(mode & 0o777, 0o600);
                    }
                    restored.push(name.to_string());
                    Ok(())
                },
            )
            .unwrap_err();
            assert_eq!(
                err,
                if fail_in_copy {
                    "copy failed"
                } else {
                    "service install failed"
                }
            );
            assert_eq!(restored, ["dev.pi.env.custom"]);
            assert_eq!(state.agent().unwrap(), Some(old_config.clone()));
            assert_eq!(state.credentials().unwrap(), Some(old_creds.clone()));
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 2. Fresh install failing after `enroll` removes newly created files and does not restart any service.
        let (dir, state) = temp_state();
        let snapshot = EnrollmentSnapshot::capture(&state).unwrap();
        let mut restored = Vec::new();
        let err = install_steps::<_, (), (), _>(
            &state,
            &snapshot,
            None,
            || {
                state.write_credentials(&new_creds)?;
                state.write_agent(&new_config)?;
                Ok(new_config.clone())
            },
            |_| Err("copy failed".into()),
            || Ok(None),
            |name| {
                restored.push(name.to_string());
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(err, "copy failed");
        assert!(restored.is_empty());
        assert_eq!(state.agent().unwrap(), None);
        assert_eq!(state.credentials().unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);

        // 3. If restoring the previous state fails, skip service restart and surface both the original and rollback errors.
        let (dir, state) = temp_state();
        state.write_agent(&old_config).unwrap();
        state.write_credentials(&old_creds).unwrap();
        let snapshot = EnrollmentSnapshot::capture(&state).unwrap();
        let mut restored = Vec::new();
        let err = install_steps::<_, (), (), _>(
            &state,
            &snapshot,
            Some(&managed),
            || {
                state.write_credentials(&new_creds)?;
                state.write_agent(&new_config)?;
                // Replace `credentials.json` with a non-empty directory so atomic rename rollback fails.
                let creds_path = state.path("credentials.json");
                std::fs::remove_file(&creds_path).unwrap();
                std::fs::create_dir(&creds_path).unwrap();
                std::fs::write(creds_path.join("blocker"), b"x").unwrap();
                Ok(new_config.clone())
            },
            |_| Err("copy failed".into()),
            || Ok(None),
            |name| {
                restored.push(name.to_string());
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.starts_with("copy failed; rollback failed: "), "{err}");
        assert!(err.contains("credentials.json"), "{err}");
        assert!(restored.is_empty());
        let _ = std::fs::remove_dir_all(&dir);

        // 4. If state rollback succeeds but restarting the previous managed service fails, surface both errors.
        let (dir, state) = temp_state();
        state.write_agent(&old_config).unwrap();
        state.write_credentials(&old_creds).unwrap();
        let snapshot = EnrollmentSnapshot::capture(&state).unwrap();
        let mut restored = Vec::new();
        let err = install_steps::<_, (), (), _>(
            &state,
            &snapshot,
            Some(&managed),
            || {
                state.write_credentials(&new_creds)?;
                state.write_agent(&new_config)?;
                Ok(new_config.clone())
            },
            |_| Err("copy failed".into()),
            || Ok(None),
            |name| {
                restored.push(name.to_string());
                Err("launchctl bootstrap failed".into())
            },
        )
        .unwrap_err();
        assert_eq!(
            err,
            "copy failed; rollback failed: launchctl bootstrap failed"
        );
        assert_eq!(restored, ["dev.pi.env.custom"]);
        assert_eq!(state.agent().unwrap(), Some(old_config.clone()));
        assert_eq!(state.credentials().unwrap(), Some(old_creds.clone()));
        let _ = std::fs::remove_dir_all(&dir);

        // 4b. A manual-install fallback (`kind == none`) during rollback leaves the managed agent stopped and must be
        //     reported as a rollback failure carrying its manual notes.
        let (dir, state) = temp_state();
        state.write_agent(&old_config).unwrap();
        state.write_credentials(&old_creds).unwrap();
        let snapshot = EnrollmentSnapshot::capture(&state).unwrap();
        let err = install_steps::<_, (), (), _>(
            &state,
            &snapshot,
            Some(&managed),
            || {
                state.write_credentials(&new_creds)?;
                state.write_agent(&new_config)?;
                Ok(new_config.clone())
            },
            |_| Err("copy failed".into()),
            || Ok(None),
            |name| {
                verify_managed_restart(Ok(service::Installed {
                    record: state::ServiceRecord {
                        kind: service::NONE.into(),
                        name: name.to_string(),
                    },
                    notes: vec![
                        "No user service manager found. Start the agent manually.".into(),
                        "Add to crontab.".into(),
                    ],
                    linger: None,
                }))
            },
        )
        .unwrap_err();
        assert_eq!(
            err,
            "copy failed; rollback failed: No user service manager found. Start the agent manually.; Add to crontab."
        );
        assert_eq!(state.agent().unwrap(), Some(old_config.clone()));
        assert_eq!(state.credentials().unwrap(), Some(old_creds.clone()));
        assert_eq!(
            verify_managed_restart(Ok(service::Installed {
                record: state::ServiceRecord {
                    kind: service::NONE.into(),
                    name: "pi-env".into(),
                },
                notes: Vec::new(),
                linger: None,
            }))
            .unwrap_err(),
            "service manager unavailable; agent was not restarted"
        );
        assert!(
            verify_managed_restart(Ok(service::Installed {
                record: managed.clone(),
                notes: Vec::new(),
                linger: None,
            }))
            .is_ok()
        );
        let _ = std::fs::remove_dir_all(&dir);

        // 5. Unmanaged (`kind == none`) restores state but does not invoke service restart.
        let (dir, state) = temp_state();
        let unmanaged = state::ServiceRecord {
            kind: service::NONE.into(),
            name: "pi-env".into(),
        };
        state.write_agent(&old_config).unwrap();
        state.write_credentials(&old_creds).unwrap();
        let snapshot = EnrollmentSnapshot::capture(&state).unwrap();
        let mut restored = Vec::new();
        let _ = install_steps::<_, (), (), _>(
            &state,
            &snapshot,
            Some(&unmanaged),
            || {
                state.write_credentials(&new_creds)?;
                state.write_agent(&new_config)?;
                Ok(new_config.clone())
            },
            |_| Err("copy failed".into()),
            || Ok(None),
            |name| {
                restored.push(name.to_string());
                Ok(())
            },
        );
        assert!(restored.is_empty());
        assert_eq!(state.agent().unwrap(), Some(old_config.clone()));
        assert_eq!(state.credentials().unwrap(), Some(old_creds.clone()));
        let _ = std::fs::remove_dir_all(&dir);

        // 6. Success keeps the new enrollment and never triggers rollback.
        let (dir, state) = temp_state();
        state.write_agent(&old_config).unwrap();
        state.write_credentials(&old_creds).unwrap();
        let snapshot = EnrollmentSnapshot::capture(&state).unwrap();
        let mut restored = Vec::new();
        let ok = install_steps(
            &state,
            &snapshot,
            Some(&managed),
            || {
                state.write_credentials(&new_creds)?;
                state.write_agent(&new_config)?;
                Ok(new_config.clone())
            },
            |_| Ok(2u8),
            || Ok(Some("new.label".to_string())),
            |name| {
                restored.push(name.to_string());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(ok.1, 2);
        assert_eq!(ok.2, Some("new.label".to_string()));
        assert!(restored.is_empty());
        assert_eq!(state.agent().unwrap(), Some(new_config));
        assert_eq!(state.credentials().unwrap(), Some(new_creds));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
