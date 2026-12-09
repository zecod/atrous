//! Talking to the core from a short-lived process: connect, autostart, one call.

use crate::paths::Paths;
use crate::platform::{self, Stream};
use crate::rpc::RpcError;
use serde_json::{Value, json};
use std::io::{self, BufRead, BufReader, Write};
use std::process::Command;
use std::time::{Duration, Instant};

static EXE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Remembers our binary's path at startup. After an update swaps the file,
/// asking the OS again would name the deleted old binary.
pub fn remember_exe() {
    if let Ok(exe) = std::env::current_exe() {
        let _ = EXE.set(exe);
    }
    build_id();
}

/// The binary this atc runs from, as it was at startup.
pub fn exe() -> Option<std::path::PathBuf> {
    EXE.get().cloned().or_else(|| std::env::current_exe().ok())
}

/// The folder this atc runs from (Atrous ships it beside the app).
pub fn exe_dir() -> Option<std::path::PathBuf> {
    exe()?.parent().map(std::path::Path::to_path_buf)
}

/// Atrous ships this core: beside its `atrous` binary (Windows, Linux), or
/// as the helper bundle inside Atrous.app (`Contents/Helpers/Atrous
/// Core.app/Contents/MacOS/atrous-core`). It updates with Atrous, never alone.
pub(crate) fn shipped_with_atrous(exe: &std::path::Path) -> bool {
    let Some(dir) = exe.parent() else { return false };
    // A real file: ~/.local/bin holds only a link to the app, beside a separately installed core.
    let app = dir.join(format!("atrous{}", std::env::consts::EXE_SUFFIX));
    app.symlink_metadata().is_ok_and(|m| m.is_file())
        || dir.ancestors().nth(3).is_some_and(|helpers| helpers.file_name() == Some("Helpers".as_ref()))
            && dir.ancestors().nth(2).is_some_and(|core| core.file_name() == Some("Atrous Core.app".as_ref()))
}

/// The package manager this atc came from, or "system package manager" as a
/// compatibility marker when its folder isn't writable. None for a replaceable install.
pub fn installed_by() -> Option<&'static str> {
    let exe = EXE.get().cloned().or_else(|| std::env::current_exe().ok())?;
    installed_by_path(&exe)
}

pub(crate) fn installed_by_path(exe: &std::path::Path) -> Option<&'static str> {
    let path = exe.canonicalize().unwrap_or_else(|_| exe.to_path_buf());
    if shipped_with_atrous(exe) || shipped_with_atrous(&path) {
        return Some("atrous");
    }
    manager_of(&path.to_string_lossy()).or_else(|| (!platform::can_replace(&path)).then_some("system package manager"))
}

#[cfg(test)]
#[test]
fn a_core_beside_the_atrous_binary_or_in_its_helper_bundle_ships_with_atrous() {
    let root = std::env::temp_dir().join(format!("atc-shipped-{}", platform::random_hex()));
    let exe = std::env::consts::EXE_SUFFIX;
    let core = root.join(format!("atrous-core{exe}"));
    std::fs::create_dir_all(&root).unwrap();
    assert!(!shipped_with_atrous(&core), "alone: a separate install");
    std::fs::write(root.join(format!("atrous{exe}")), "").unwrap();
    assert!(shipped_with_atrous(&core));
    assert_eq!(installed_by_path(&core), Some("atrous"));
    let helper =
        std::path::Path::new("/Applications/Atrous.app/Contents/Helpers/Atrous Core.app/Contents/MacOS/atrous-core");
    assert!(shipped_with_atrous(helper));
    assert!(!shipped_with_atrous(std::path::Path::new(
        "/Users/me/.local/share/atrous-core/active/Atrous Core.app/Contents/MacOS/atrous-core"
    )));
    std::fs::remove_dir_all(root).unwrap();
}

fn manager_of(path: &str) -> Option<&'static str> {
    [("/Cellar/", "homebrew"), ("/nix/store/", "nix"), ("/mise/installs/", "mise")]
        .into_iter()
        .find(|(mark, _)| path.contains(mark))
        .map(|(_, manager)| manager)
}

#[cfg(test)]
#[test]
fn the_package_manager_is_read_from_the_path() {
    assert_eq!(manager_of("/opt/homebrew/Cellar/atrous-core/0.2.0/bin/atrous-core"), Some("homebrew"));
    assert_eq!(manager_of("/nix/store/abc-atrous-core/bin/atrous-core"), Some("nix"));
    assert_eq!(manager_of("/home/me/.local/share/mise/installs/atrous-core/0.2.0/atrous-core"), Some("mise"));
    assert_eq!(manager_of("/home/me/.local/bin/atrous-core"), None);
}

/// Which build this process runs: the linker's build id, so a copy of the same
/// bytes is the same build (a lazy filesystem swaps in such a copy under a
/// running core). Elsewhere, or without one: same file, same build. Taken at
/// startup, so an update that swaps the file later doesn't change it.
pub fn build_id() -> String {
    static BUILD: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BUILD
        .get_or_init(|| {
            #[cfg(target_os = "linux")]
            if let Some(id) = running_build_id() {
                return format!("elf:{id}");
            }
            let exe = EXE.get().cloned().or_else(|| std::env::current_exe().ok());
            exe.and_then(|e| std::fs::metadata(e).ok()).map(|m| platform::file_identity(&m)).unwrap_or_default()
        })
        .clone()
}

fn unavailable(message: String) -> RpcError {
    RpcError::new("unavailable", message, "check the core log in the state directory")
}

pub fn connect_existing(paths: &Paths) -> Option<Stream> {
    platform::connect(&paths.socket).ok()
}

/// Connects to this session's core, starting it if nobody is listening.
pub fn connect_or_start(paths: &Paths) -> Result<Stream, RpcError> {
    connect_starting(paths, false)
}

pub fn connect_or_start_explicit(paths: &Paths) -> Result<Stream, RpcError> {
    connect_starting(paths, true)
}

fn connect_starting(paths: &Paths, explicit: bool) -> Result<Stream, RpcError> {
    match platform::connect(&paths.socket) {
        Ok(stream) => return Ok(stream),
        Err(e) => {
            if let Some(error) = platform::connect_error(&e, false) {
                return Err(error);
            }
        }
    }
    if let Some(err) = listening_elsewhere(paths) {
        return Err(err);
    }
    platform::may_autostart(explicit)?;
    spawn_core(paths, explicit)
}

/// Serialize client and holder starts so login hooks run once per core.
pub(crate) fn spawn_core(paths: &Paths, explicit: bool) -> Result<Stream, RpcError> {
    paths.create_dirs().map_err(|e| unavailable(format!("cannot start core: {e}")))?;
    let start_lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(paths.state.join("start.lock"))
        .map_err(|e| unavailable(format!("cannot open core start lock: {e}")))?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(paths.state.join("core.lock"))
        .map_err(|e| unavailable(format!("cannot open core lock: {e}")))?;
    let start = Instant::now();
    let mut starting = false;
    loop {
        if let Ok(stream) = platform::connect(&paths.socket) {
            return Ok(stream);
        }
        if !starting {
            starting = platform::try_lock(&start_lock);
            if !starting && platform::capturing_login() {
                return Err(unavailable("cannot start core from its login environment capture".into()));
            }
        }
        // A closing connection does not mean serve has released its lock yet.
        // Starting its replacement early would make that process exit immediately.
        if starting && platform::try_lock(&lock) {
            break;
        }
        if start.elapsed() > START_WAIT {
            return Err(unavailable(format!("core did not stop or start within {} s", START_WAIT.as_secs())));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    drop(lock);
    spawn_with_environment(paths, &["serve"], "core.log", explicit)
        .map_err(|e| unavailable(format!("cannot start core: {e}")))?;
    wait_for_socket(&paths.socket, "core").map_err(unavailable)
}

pub fn require_existing(paths: &Paths) -> Result<Stream, RpcError> {
    platform::connect(&paths.socket).map_err(existing_connect_error)
}

pub(crate) fn connect_if_listening(paths: &Paths) -> Result<Option<Stream>, RpcError> {
    match platform::connect(&paths.socket) {
        Ok(stream) => Ok(Some(stream)),
        Err(err) if matches!(err.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => {
            listening_elsewhere(paths).map_or(Ok(None), Err)
        }
        Err(err) => Err(existing_connect_error(err)),
    }
}

fn existing_connect_error(err: io::Error) -> RpcError {
    platform::connect_error(&err, true).unwrap_or_else(|| unavailable(err.to_string()))
}

/// This session's core runs, but on a socket this env doesn't point at.
fn listening_elsewhere(paths: &Paths) -> Option<RpcError> {
    let actual = std::path::PathBuf::from(std::fs::read_to_string(paths.state.join("core.lock")).ok()?);
    if actual == paths.socket || platform::connect(&actual).is_err() {
        return None;
    }
    Some(RpcError::new(
        "unavailable",
        format!("the core listens at {}, but this shell looks at {}", actual.display(), paths.socket.display()),
        "XDG_RUNTIME_DIR or ATC_SOCKET differs from where the core started; set ATC_SOCKET to the first path",
    ))
}

#[cfg(target_os = "linux")]
fn running_build_id() -> Option<String> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open("/proc/self/exe").ok()?.take(64 << 10).read_to_end(&mut head).ok()?;
    elf_build_id(&head)
}

/// The GNU build-id note of a 64-bit little-endian ELF, from its first bytes.
#[cfg(target_os = "linux")]
fn elf_build_id(elf: &[u8]) -> Option<String> {
    let int = |at: usize, len: usize| {
        let bytes = elf.get(at..at.checked_add(len)?)?;
        Some(bytes.iter().rev().fold(0usize, |n, &b| n << 8 | b as usize))
    };
    if elf.get(..6)? != b"\x7fELF\x02\x01" {
        return None;
    }
    let (table, size) = (int(0x20, 8)?, int(0x36, 2)?);
    (0..int(0x38, 2)?).find_map(|i| {
        let header = table.checked_add(i.checked_mul(size)?)?;
        if int(header, 4)? != 4 {
            return None; // not PT_NOTE
        }
        let mut at = int(header + 8, 8)?;
        let end = at.checked_add(int(header + 0x20, 8)?)?;
        while at.checked_add(12)? <= end {
            let (name, desc, kind) = (int(at, 4)?, int(at + 4, 4)?, int(at + 8, 4)?);
            let desc_at = (at + 12).checked_add(name.next_multiple_of(4))?;
            if kind == 3 && elf.get(at + 12..at + 12 + name)? == b"GNU\0" {
                let id = elf.get(desc_at..desc_at.checked_add(desc)?)?;
                return Some(id.iter().map(|b| format!("{b:02x}")).collect());
            }
            at = desc_at.checked_add(desc.next_multiple_of(4))?;
        }
        None
    })
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn the_build_is_named_by_the_linkers_build_id() {
    let elf = std::fs::read("/proc/self/exe").unwrap();
    let id = elf_build_id(&elf).expect("the linker stamps a build id");
    assert_eq!(build_id(), format!("elf:{id}"));
    let note = elf.windows(16).position(|w| w[12..] == *b"GNU\0" && w[8..12] == [3, 0, 0, 0]).unwrap() + 16;
    assert_eq!(id.len() / 2, elf[note - 12] as usize);
    assert_eq!(&id[..2], format!("{:02x}", elf[note]));
    assert_eq!(elf_build_id(b"#!/bin/sh\n"), None);
}

/// Starts a holder with the core's environment.
pub fn spawn_detached(paths: &Paths, args: &[&str], log: &str) -> std::io::Result<()> {
    spawn_with_environment(paths, args, log, false)
}

fn spawn_with_environment(paths: &Paths, args: &[&str], log: &str, explicit: bool) -> std::io::Result<()> {
    paths.create_dirs()?;
    let log = paths.state.join(log);
    let exe = EXE.get().cloned().map_or_else(std::env::current_exe, Ok)?;
    let core = args.first() == Some(&"serve");
    let exe = if core { platform::core_executable(&exe) } else { exe };
    let mut cmd = Command::new(exe);
    // Serve validates the handoff again under core.lock. Applying it before spawn keeps
    // the replacement process's initial environment free of caller/agent variables.
    let clean = core
        && (crate::restart::apply_handoff(paths, &mut cmd)
            || platform::core_environment(&mut cmd, &paths.state, !explicit));
    cmd.args(args);
    spawn_service(cmd, &log, clean)
}

pub(crate) fn spawn_service(mut cmd: Command, log: &std::path::Path, clean: bool) -> std::io::Result<()> {
    // Services started from a terminal must outlive that terminal.
    cmd.env_remove(crate::sweep::VAR)
        .env_remove(crate::resume::TOKEN)
        .env_remove(platform::LOGIN_CAPTURE)
        .env(crate::sweep::RUNTIME, "1");
    // Nor is it part of an upstream core's terminal it was started from.
    for var in crate::sweep::UPSTREAM {
        cmd.env_remove(var);
    }
    #[cfg(target_os = "linux")]
    if let Some(started) = platform::systemd::spawn(&cmd, log, clean) {
        return started;
    }
    if platform::spawn_core_job(&mut cmd, log, clean) {
        return Ok(());
    }
    let log = std::fs::OpenOptions::new().create(true).append(true).open(log)?;
    platform::spawn_detached(cmd, log, clean)
}

/// How long a starting core or holder may take to answer. A busy machine (or
/// one right after an update) can need well over 5 s; giving up early reports
/// a failure while the program is still coming up.
const START_WAIT: Duration = Duration::from_secs(15);

pub fn wait_for_socket(path: &std::path::Path, what: &str) -> Result<Stream, String> {
    wait_for_startup(path, what, || None)
}

pub(crate) fn wait_for_startup(
    path: &std::path::Path,
    what: &str,
    failure: impl Fn() -> Option<String>,
) -> Result<Stream, String> {
    let start = Instant::now();
    loop {
        if let Ok(stream) = platform::connect(path) {
            return Ok(stream);
        }
        if let Some(reason) = failure() {
            return Err(reason);
        }
        if start.elapsed() > START_WAIT {
            return Err(format!("{what} did not start within {} s", START_WAIT.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

const CLOSED: &str = "the core closed the connection";

/// A call the core cut off: if a core answers again soon it was a restart
/// (an update, usually) and the command can simply run again.
pub fn explain_closed(paths: &Paths, err: RpcError) -> RpcError {
    if err.message != CLOSED {
        return err;
    }
    // A loaded machine can take seconds to bring the new core up (seen on CI
    // at over 3 s); only a core that really stopped waits this out.
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        if connect_existing(paths).is_some() {
            return RpcError::new(
                "unavailable",
                "the core restarted while this ran (an update?)",
                "run the command again; terminals kept running",
            );
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    RpcError::new(
        "unavailable",
        "the core stopped while this ran",
        "run the command again to start it; see core.log in the state directory if it keeps stopping",
    )
}

/// One plain-mode call. Returns the result, the core's error, or `unavailable`.
pub fn call(stream: &Stream, method: &str, params: Value) -> Result<Value, RpcError> {
    let lost = |e: std::io::Error| unavailable(format!("lost the core: {e}"));
    let req = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    (&*stream).write_all(format!("{req}\n").as_bytes()).map_err(lost)?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).map_err(lost)?;
    if line.is_empty() {
        return Err(unavailable(CLOSED.into()));
    }
    let reply: Value = serde_json::from_str(&line).map_err(|e| unavailable(e.to_string()))?;
    match reply.get("error") {
        Some(err) => Err(RpcError::from_json(err)),
        None => Ok(reply["result"].clone()),
    }
}

/// The atc terminal we run in, if it belongs to the core we talk to: its id
/// means nothing to another session's core.
pub fn terminal_id() -> Option<String> {
    let own_core = std::env::var_os("ATC_TERMINAL_SOCKET")
        .is_none_or(|s| Paths::from_env().is_ok_and(|p| p.socket.as_os_str() == s));
    std::env::var("ATC_TERMINAL_ID").ok().filter(|_| own_core)
}
