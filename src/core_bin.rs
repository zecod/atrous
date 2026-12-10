//! Finding atrous-core (`atc`). Atrous ships its core inside: beside
//! `atrous.exe` on Windows and Linux (`atrous-core`, `atc`), and on macOS as a
//! helper bundle, `Atrous.app/Contents/Helpers/Atrous Core.app`. The core runs
//! as a background process of its own, so terminals outlive the window.
//!
//! Where it looks, in order: `ATROUS_CORE_DIRS` (tests: only there);
//! `core` in settings.json; the bundled core; then, for builds without one,
//! this process's PATH, the person's login shell's PATH (an app opened from
//! the Dock or a launcher doesn't get it) and the usual install places. A
//! candidate counts only if `--version` says `atc …`: another core never
//! counts, so Atrous and the app it forks run side by side without seeing
//! each other.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

#[cfg(any(target_os = "macos", all(test, unix)))]
mod cli_link;

static BIN: Mutex<Option<PathBuf>> = Mutex::new(None);

#[cfg(target_os = "macos")]
pub fn install_cli_link() {
    if let Err(e) = std::thread::Builder::new().name("cli-link".into()).spawn(|| {
        let result = std::env::current_exe().and_then(|exe| cli_link::ensure(&crate::mods::home(), &exe));
        if let Err(e) = result {
            tracing::warn!("cannot install atrous CLI link: {e}");
        }
    }) {
        tracing::warn!("cannot start atrous CLI setup: {e}");
    }
}

/// The core the app runs (`atc` until one is found).
pub fn path() -> PathBuf {
    BIN.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone().unwrap_or_else(|| PathBuf::from(crate::brand::CORE_CLI))
}

/// A command that runs the active atrous-core (on the host or inside WSL).
pub fn command() -> Command {
    command_for(&path())
}

/// A command that runs this core: inside WSL when WSL is active.
fn command_for(bin: &Path) -> Command {
    if crate::wsl::active().is_some() {
        crate::wsl::command(bin, None)
    } else {
        crate::spawn::command(bin)
    }
}

/// Uses this core from now on, and puts its folder on PATH ahead of any
/// other `atc`, so mods' `core()` and anything the app runs find the same one.
pub fn use_core(bin: PathBuf) {
    if crate::wsl::active().is_some() {
        if let Some(dir) = bin.parent() {
            crate::wsl::prepend_path(dir);
        }
    } else {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if let Some(joined) = path_for_core(&path, &bin, &atc_names()) {
            // SAFETY: set once at start, before other threads read the environment.
            unsafe { std::env::set_var("PATH", joined) };
        }
    }
    *BIN.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(bin);
}

/// PATH where `atc` finds `bin`, or None if it already does. The folder goes
/// just before the first entry that may hold another `atc`, so NixOS keeps
/// /run/wrappers/bin ahead of it.
fn path_for_core(path: &std::ffi::OsStr, bin: &Path, atc_names: &[String]) -> Option<std::ffi::OsString> {
    let dir = bin.parent()?;
    let dirs: Vec<PathBuf> = if path.is_empty() { Vec::new() } else { std::env::split_paths(path).collect() };
    // Relative entries (``, `.`) are another folder in each pane: assume an `atc` there.
    // Shells pick different names, so another folder is ours only if every `atc` in it is the core.
    let atcs_in = |d: &Path| atc_names.iter().map(|name| d.join(name)).filter(|atc| atc.is_file()).collect::<Vec<_>>();
    let stop = dirs.iter().position(|d| d.is_relative() || !atcs_in(d).is_empty());
    if let Some(d) = stop.map(|i| &dirs[i])
        && d.is_absolute()
        && (d == dir || bin.canonicalize().is_ok_and(|core| atcs_in(d).iter().all(|atc| atc.canonicalize().is_ok_and(|atc| atc == core))))
    {
        return None;
    }
    let (before, after) = dirs.split_at(stop.unwrap_or(0));
    let others = |d: &&PathBuf| *d != dir;
    let dirs = before.iter().filter(others).map(PathBuf::as_path).chain([dir]).chain(after.iter().filter(others).map(PathBuf::as_path));
    std::env::join_paths(dirs).ok()
}

/// The file names a shell runs for `atc`.
fn atc_names() -> Vec<String> {
    if cfg!(windows) { pathext_names(&std::env::var("PATHEXT").unwrap_or_default()) } else { vec![crate::brand::CORE_CLI.into()] }
}

/// Windows shells try each PATHEXT extension, and PowerShell also runs
/// `.ps1` scripts, so an earlier `atc.cmd` or `atc.ps1` wins over our `atc.exe`.
fn pathext_names(pathext: &str) -> Vec<String> {
    let pathext = if pathext.trim().is_empty() { ".COM;.EXE;.BAT;.CMD" } else { pathext };
    let exts = pathext.split(';').map(str::trim).filter(|ext| !ext.is_empty());
    exts.chain([".ps1"]).map(|ext| format!("{}{}", crate::brand::CORE_CLI, ext.to_ascii_lowercase())).collect()
}

/// Finder and Dock launches don't inherit the person's shell PATH.
#[cfg(target_os = "macos")]
pub fn fill_path() {
    if std::os::unix::process::parent_id() != 1 {
        return;
    }
    let home = crate::mods::home();
    let current = std::env::var_os("PATH").unwrap_or_default();
    if let Some(path) = merged_path(login_shell_path().as_deref(), &usual_dirs(&home)[..3], &current) {
        // SAFETY: called at startup, before other threads read the environment.
        unsafe { std::env::set_var("PATH", path) };
    }
}

#[cfg(any(target_os = "macos", test))]
fn merged_path(login: Option<&std::ffi::OsStr>, usual: &[PathBuf], current: &std::ffi::OsStr) -> Option<std::ffi::OsString> {
    let mut dirs: Vec<PathBuf> = login.map(|path| dirs_on(path).collect()).unwrap_or_default();
    dirs.extend_from_slice(usual);
    dirs.extend(dirs_on(current));
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|dir| seen.insert(dir.clone()));
    std::env::join_paths(dirs).ok()
}

/// `atc X.Y.Z` if this binary is atrous-core and runs.
pub fn version(bin: &Path) -> Option<String> {
    if crate::wsl::active().is_some() {
        return crate::wsl::version(bin).ok().flatten();
    }
    let out = crate::spawn::command(bin).arg("--version").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (out.status.success() && text.starts_with("atc ")).then_some(text)
}

/// The version number in `atc X.Y.Z`.
pub fn number(version: &str) -> &str {
    version.trim().trim_start_matches("atc ")
}

/// The core shipped with this app, if it has one: beside the executable
/// (Windows, Linux, a build staged by `scripts/build`), or the macOS helper
/// bundle inside Atrous.app.
pub fn bundled() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    bundled_beside(&exe).into_iter().find(|c| c.is_file())
}

fn bundled_beside(exe: &Path) -> Vec<PathBuf> {
    let Some(dir) = exe.parent() else { return Vec::new() };
    let mut found = Vec::new();
    // Atrous.app/Contents/MacOS/Atrous -> Atrous.app/Contents/Helpers/Atrous Core.app/Contents/MacOS/atrous-core
    if cfg!(target_os = "macos")
        && let Some(contents) = dir.parent()
    {
        found.push(contents.join("Helpers/Atrous Core.app/Contents/MacOS/atrous-core"));
    }
    found.push(dir.join(format!("atrous-core{}", std::env::consts::EXE_SUFFIX)));
    found
}

/// `atc` beside the bundled core, if an unpacked release or an older install
/// lacks it: a hard link on Windows (the same file, as installers make it), a
/// symlink on Linux. macOS's is inside the signed helper bundle already.
pub fn ensure_atc() {
    if cfg!(target_os = "macos") {
        return;
    }
    let Some(core) = bundled() else { return };
    let atc = core.with_file_name(format!("{}{}", crate::brand::CORE_CLI, std::env::consts::EXE_SUFFIX));
    if atc.symlink_metadata().is_ok() {
        return;
    }
    #[cfg(windows)]
    let made = std::fs::hard_link(&core, &atc).or_else(|_| std::fs::copy(&core, &atc).map(|_| ()));
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink("atrous-core", &atc);
    if let Err(e) = made {
        tracing::warn!("cannot add {}: {e}", atc.display());
    }
}

/// The first atrous-core found, or None; WSL reachability failures remain errors.
pub fn find(configured: Option<&str>) -> Result<Option<PathBuf>, String> {
    if crate::wsl::active().is_some() {
        return crate::wsl::find_core(configured);
    }
    Ok(find_host(configured))
}

fn find_host(configured: Option<&str>) -> Option<PathBuf> {
    let home = crate::mods::home();
    let pick = |candidates: Vec<PathBuf>| candidates.into_iter().filter(|c| c.is_file()).find(|c| version(c).is_some());
    // Tests: ATROUS_CORE_DIRS replaces every place Atrous would look.
    if let Some(dirs) = std::env::var_os("ATROUS_CORE_DIRS") {
        return pick(std::env::split_paths(&dirs).flat_map(|d| names(&d)).collect());
    }
    if let Some(found) = pick(configured.map(|c| vec![expand(c, &home)]).unwrap_or_default()) {
        return Some(found);
    }
    // The one Atrous ships with.
    if let Some(found) = pick(std::env::current_exe().map(|e| bundled_beside(&e)).unwrap_or_default()) {
        return Some(found);
    }
    // The quick places first; the login shell (slow) only if they have none.
    let path = std::env::var_os("PATH").unwrap_or_default();
    let quick: Vec<PathBuf> = dirs_on(&path).chain(usual_dirs(&home)).flat_map(|d| names(&d)).collect();
    pick(quick).or_else(|| pick(dirs_on(&login_shell_path()?).flat_map(|d| names(&d)).collect()))
}

fn expand(p: &str, home: &Path) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(p),
    }
}

fn names(dir: &Path) -> [PathBuf; 2] {
    let exe = std::env::consts::EXE_SUFFIX;
    [dir.join(format!("atrous-core{exe}")), dir.join(format!("atc{exe}"))]
}

fn dirs_on(path: &std::ffi::OsStr) -> impl Iterator<Item = PathBuf> + '_ {
    std::env::split_paths(path)
}

/// Where a separate atrous-core was installed before Atrous shipped its own:
/// its old installer (~/.local/bin on Linux and macOS,
/// `%LOCALAPPDATA%\Programs\atrous-core` on Windows), Homebrew, mise, Nix, cargo.
fn usual_dirs(home: &Path) -> Vec<PathBuf> {
    if cfg!(windows) {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Local"));
        return vec![local.join("Programs/atrous-core"), home.join(".cargo/bin")];
    }
    let mut dirs = vec![
        home.join(".local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/share/mise/shims"),
        home.join(".nix-profile/bin"),
        PathBuf::from("/run/current-system/sw/bin"),
        home.join(".cargo/bin"),
    ];
    if cfg!(target_os = "macos") {
        // atrous-core's bundle: `current` selects the newest; `active` is its fixed path.
        dirs.push(home.join(".local/share/atrous-core/current/Contents/MacOS"));
        dirs.push(home.join(".local/share/atrous-core/active/Atrous Core.app/Contents/MacOS"));
    }
    dirs
}

/// The PATH the person's login shell sets up, or None if it doesn't answer quickly.
fn login_shell_path() -> Option<std::ffi::OsString> {
    if cfg!(windows) {
        return None;
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let mut child = crate::spawn::detached_command(shell)
        .args(["-lc", "printf 'atrous-path[%s]atrous-path' \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // A slow or interactive shell profile must not hold up the app.
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        if child.try_wait().ok()?.is_some() {
            break;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let mut out = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
    login_path_answer(&out)
}

/// The PATH inside the probe's frame: a chatty profile prints around it, and a shell that
/// doesn't speak sh (nushell) answers an error, nothing, or `$PATH` literally.
fn login_path_answer(out: &str) -> Option<std::ffi::OsString> {
    let (_, rest) = out.split_once("atrous-path[")?;
    let (path, _) = rest.rsplit_once("]atrous-path")?;
    (!path.is_empty() && path != "$PATH").then(|| path.into())
}

/// Installs atrous-core inside the active WSL distribution: Atrous's Linux
/// release, with its own installer (the app and its core into
/// ~/.local/share/atrous, `atc` in ~/.local/bin). On the host there is
/// nothing to install: the core ships inside Atrous.
pub fn install_in_wsl() -> Result<PathBuf, String> {
    if crate::wsl::active().is_none() {
        return Err("atrous-core ships inside Atrous: reinstall Atrous to get it back".into());
    }
    crate::wsl::install_core(&crate::brand::app_latest("install.sh"))
}

/// The running core hands over to the bundled one when it is older, or as
/// new but installed separately (or too old to say where it runs). Never
/// back to an older core.
fn needs_handover(have: &str, ours: &str, exe: Option<&Path>) -> bool {
    if crate::update::newer(ours, have) {
        return true;
    }
    if crate::update::newer(have, ours) {
        return false;
    }
    !exe.is_some_and(shipped_with_atrous)
}

/// Whether the core file was written after the running core started: it runs
/// older code than the file holds. Its uptime is monotonic and can only make
/// the start look later, so a doubt never restarts a core needlessly. A
/// second of slack for the two clocks.
fn replaced_since_start(modified: Option<std::time::SystemTime>, uptime_ms: Option<u64>, now: std::time::SystemTime) -> bool {
    let (Some(modified), Some(uptime)) = (modified, uptime_ms) else { return false };
    let Some(started) = now.checked_sub(Duration::from_millis(uptime)) else { return false };
    modified > started + Duration::from_secs(1)
}

/// The same file name, as Windows compares them: any case, either slash.
fn same_path(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        let norm = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
        norm(a) == norm(b)
    } else {
        a == b
    }
}

/// A core Atrous ships: beside an `atrous` binary (a real file, not the link
/// in ~/.local/bin), or the helper bundle inside Atrous.app.
fn shipped_with_atrous(exe: &Path) -> bool {
    let Some(dir) = exe.parent() else { return false };
    let app = dir.join(format!("{}{}", crate::brand::BIN, std::env::consts::EXE_SUFFIX));
    app.symlink_metadata().is_ok_and(|m| m.is_file()) || exe.ends_with("Helpers/Atrous Core.app/Contents/MacOS/atrous-core")
}

/// What the running core says about itself (`atc server status`), without
/// starting one where status doesn't (Windows).
fn running(bin: &Path) -> Option<serde_json::Value> {
    let out = crate::spawn::command(bin).args(["server", "status", "--json"]).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    serde_json::from_slice(&out.stdout).ok()
}

/// At start, before connecting: a core already running from elsewhere (the
/// separately installed atrous-core, the folder an update moved aside) or an
/// older one served until now; it restarts into the core this app ships,
/// the planned way, so every terminal keeps running. Ok(Some): the version
/// it runs now; Ok(None): nothing to do (no bundled core, another one
/// chosen in settings, none running, or it already is ours).
pub fn handover() -> Result<Option<String>, String> {
    let Some(ours) = bundled() else { return Ok(None) };
    if path() != ours {
        return Ok(None);
    }
    let Some(status) = running(&ours) else { return Ok(None) };
    let have = status.get("version").and_then(|v| v.as_str()).unwrap_or("0.0.0").to_owned();
    let want = version(&ours).map(|v| number(&v).to_owned()).ok_or("the core Atrous ships doesn't run")?;
    let exe = status.get("exe").and_then(|v| v.as_str()).map(PathBuf::from);
    // Reinstalled at the same version (a build from source, a reinstall): the
    // core still runs the old code. On Windows it even reports the new path,
    // since a process keeps its path after its folder is moved aside.
    let replaced = exe.as_deref().is_some_and(|e| same_path(e, &ours))
        && replaced_since_start(
            std::fs::metadata(&ours).and_then(|m| m.modified()).ok(),
            status.get("uptime_ms").and_then(|v| v.as_u64()),
            std::time::SystemTime::now(),
        );
    if !needs_handover(&have, &want, exe.as_deref()) && !replaced {
        return Ok(None);
    }
    tracing::info!("atrous-core {have} ({}) hands over to the bundled {want}", exe.as_deref().map(|e| e.display().to_string()).unwrap_or_else(|| "where it runs is unknown".into()));
    restart_into(&ours).map(Some)
}

/// Restarts the running core into `bin` the planned way (`atc server
/// restart`): every terminal keeps running, and the core comes back from
/// this binary (inside WSL when WSL is active). Ok: the version it runs now.
pub fn restart_into(bin: &Path) -> Result<String, String> {
    let out = command_for(bin)
        .args(["server", "restart", "--json"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("cannot run {} server restart: {e}", bin.display()))?;
    let reply: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
    if out.status.success() {
        return Ok(reply.get("version").and_then(|v| v.as_str()).unwrap_or_default().to_owned());
    }
    let err: serde_json::Value = serde_json::from_slice(&out.stderr).unwrap_or_default();
    let message = err.pointer("/error/message").and_then(|v| v.as_str()).map(str::to_owned);
    let hint = err.pointer("/error/hint").and_then(|v| v.as_str()).map(|h| format!(" ({h})")).unwrap_or_default();
    Err(message.map(|m| m + &hint).unwrap_or_else(|| String::from_utf8_lossy(&out.stderr).trim().to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_login_shell_answer_is_the_path_inside_the_frame() {
        for path in ["/opt/homebrew/bin:/usr/bin::/bin", ".:/custom/agents/bin:/usr/bin", "~/bin:/opt/$x/bin:bin", ":/usr/bin:", ":"] {
            let framed = format!("Welcome!\natrous-path[{path}]atrous-path\nbye\n");
            assert_eq!(login_path_answer(&framed).as_deref(), Some(std::ffi::OsStr::new(path)), "{path:?}");
        }
        // What nushell answers, a shell that printed nothing, and an unexpanded PATH.
        for garbage in ["Error: nu::parser::missing_flag_param", "", "/usr/bin:/bin", "atrous-path[]atrous-path", "atrous-path[$PATH]atrous-path"] {
            assert_eq!(login_path_answer(garbage), None, "{garbage:?}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_independent_core_bundle_is_a_discovery_fallback() {
        let home = Path::new("/Users/test");
        let dir = home.join(".local/share/atrous-core/current/Contents/MacOS");
        let active = home.join(".local/share/atrous-core/active/Atrous Core.app/Contents/MacOS");
        let dirs = usual_dirs(home);
        assert_eq!(&dirs[dirs.len() - 2..], &[dir.clone(), active]);
        assert_eq!(names(&dir)[0], dir.join("atrous-core"));
    }

    #[test]
    fn a_separate_or_older_core_hands_over_never_a_newer_one() {
        let dir = std::env::temp_dir().join(format!("atrous-handover-{}", std::process::id()));
        let shipped = dir.join("atrous");
        let alone = dir.join("atrous-core-alone");
        std::fs::create_dir_all(&shipped).unwrap();
        std::fs::create_dir_all(&alone).unwrap();
        let exe = std::env::consts::EXE_SUFFIX;
        std::fs::write(shipped.join(format!("atrous{exe}")), "").unwrap();
        let ours = shipped.join(format!("atrous-core{exe}"));
        let theirs = alone.join(format!("atrous-core{exe}"));
        assert!(needs_handover("0.1.18", "0.2.0", Some(&theirs)), "older, separate");
        assert!(needs_handover("0.1.18", "0.2.0", Some(&ours)), "older, an earlier Atrous");
        assert!(needs_handover("0.2.0", "0.2.0", Some(&theirs)), "as new, but installed separately");
        assert!(needs_handover("0.2.0", "0.2.0", None), "too old to say where it runs");
        assert!(!needs_handover("0.2.0", "0.2.0", Some(&ours)));
        assert!(!needs_handover("0.3.0", "0.2.0", Some(&theirs)), "never back to an older core");
        assert!(shipped_with_atrous(Path::new("/Applications/Atrous.app/Contents/Helpers/Atrous Core.app/Contents/MacOS/atrous-core")));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_core_reinstalled_at_its_version_after_it_started_hands_over() {
        use std::time::{Duration, SystemTime};
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let hour = Duration::from_secs(3600);
        // Started a day ago, the file written an hour ago: old code runs.
        assert!(replaced_since_start(Some(now - hour), Some(24 * 3_600_000), now));
        // Started after the file was written: it runs that file.
        assert!(!replaced_since_start(Some(now - 2 * hour), Some(3_600_000), now));
        // Written as it started (the clocks a moment apart): no restart.
        assert!(!replaced_since_start(Some(now - hour + Duration::from_millis(500)), Some(3_600_000), now));
        // Nothing known: no restart.
        assert!(!replaced_since_start(None, Some(3_600_000), now));
        assert!(!replaced_since_start(Some(now), None, now));
        assert!(same_path(Path::new("/opt/atrous/atrous-core"), Path::new("/opt/atrous/atrous-core")));
        assert!(!same_path(Path::new("/opt/atrous/atrous-core"), Path::new("/opt/other/atrous-core")));
        if cfg!(windows) {
            assert!(same_path(Path::new(r"C:\Users\A\Programs\atrous\atrous-core.exe"), Path::new("c:/users/a/programs/atrous/atrous-core.exe")));
        }
    }

    #[test]
    fn the_core_and_the_app_share_one_version() {
        let core = include_str!("../core/crates/atrous-core/Cargo.toml");
        assert!(core.contains(&format!("\nversion = \"{}\"", env!("CARGO_PKG_VERSION"))), "core/crates/atrous-core/Cargo.toml must be {}", env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn the_bundled_core_sits_beside_the_app_or_in_its_helper_bundle() {
        let exe = Path::new("/apps/atrous/atrous");
        let found = bundled_beside(exe);
        assert_eq!(found.last().unwrap(), &Path::new("/apps/atrous").join(format!("atrous-core{}", std::env::consts::EXE_SUFFIX)));
        if cfg!(target_os = "macos") {
            let app = Path::new("/Applications/Atrous.app/Contents/MacOS/Atrous");
            assert_eq!(bundled_beside(app)[0], Path::new("/Applications/Atrous.app/Contents/Helpers/Atrous Core.app/Contents/MacOS/atrous-core"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn setup_can_replace_an_unusable_core_before_reconnecting() {
        const CHILD: &str = "ATROUS_TEST_RESELECT_CORE";
        if std::env::var_os(CHILD).is_none() {
            let output = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "core_bin::tests::setup_can_replace_an_unusable_core_before_reconnecting", "--nocapture"])
                .env(CHILD, "1").output().unwrap();
            assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            return;
        }
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("atrous-core-reselect-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let bad = root.join("bad-atc");
        std::fs::write(&bad, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo atc 0.1.18; exit; fi\nread hello\necho unusable >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(0o755)).unwrap();
        for replacement in ["chosen", "installed"] {
            use_core(find(Some(bad.to_str().unwrap())).unwrap().unwrap());
            assert!(crate::hc::Core::connect().is_err());
            let good = root.join(replacement);
            let hello = serde_json::json!({"result": {"selected": replacement}});
            std::fs::write(&good, format!("#!/bin/sh\nread hello\necho '{hello}'\n")).unwrap();
            std::fs::set_permissions(&good, std::fs::Permissions::from_mode(0o755)).unwrap();
            use_core(good.clone());
            let core = crate::hc::Core::connect().unwrap_or_else(|e| panic!("{replacement}: {e:#}"));
            assert_eq!(path(), good);
            assert_eq!(core.hello["selected"], replacement);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn startup_path_keeps_shell_order_and_falls_back_to_usual_dirs() {
        let usual = [PathBuf::from("/home/test/.local/bin"), PathBuf::from("/opt/homebrew/bin")];
        let current = std::env::join_paths(["/usr/bin", "/bin"]).unwrap();
        let login = std::env::join_paths(["/custom/bin", "/opt/homebrew/bin", "/usr/bin"]).unwrap();
        let merged = merged_path(Some(&login), &usual, &current).unwrap();
        assert_eq!(std::env::split_paths(&merged).collect::<Vec<_>>(), ["/custom/bin", "/opt/homebrew/bin", "/usr/bin", "/home/test/.local/bin", "/bin"].map(PathBuf::from));
        let fallback = merged_path(None, &usual, &current).unwrap();
        assert_eq!(std::env::split_paths(&fallback).collect::<Vec<_>>(), ["/home/test/.local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    }

    // Fakes the binary with a shell script.
    #[cfg(unix)]
    #[test]
    fn only_a_binary_that_says_atc_counts() {
        // Runtime writes can leave a writer fd in a parallel fork, causing ETXTBSY.
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/core-bin");
        // Another core (`hc 0.1.1`) is never Atrous's.
        assert_eq!(version(&dir.join("hc")), None);
        let real = dir.join("atrous-core");
        assert_eq!(version(&real).as_deref(), Some("atc 0.1.1"));
        assert_eq!(find(Some(real.to_str().unwrap())), Ok(Some(real)));
    }

    /// Folders under a fresh temp root, each holding the named (empty) programs.
    fn bin_dirs(test: &str, dirs: &[(&str, &[&str])]) -> PathBuf {
        let root = std::env::temp_dir().join(format!("atrous-core-path-{test}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (dir, programs) in dirs {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            for program in *programs {
                std::fs::write(root.join(dir).join(format!("{program}{}", std::env::consts::EXE_SUFFIX)), "").unwrap();
            }
        }
        root
    }

    fn path_of(root: &Path, dirs: &[&str]) -> std::ffi::OsString {
        std::env::join_paths(dirs.iter().map(|d| if d.is_empty() { PathBuf::new() } else { root.join(d) })).unwrap()
    }

    fn core_in(root: &Path, dir: &str) -> PathBuf {
        root.join(dir).join(format!("atrous-core{}", std::env::consts::EXE_SUFFIX))
    }

    #[test]
    fn path_stays_when_the_core_is_already_first() {
        let root = bin_dirs("first", &[("core", &["atrous-core", "atc"]), ("wrappers", &["sudo"])]);
        assert_eq!(path_for_core(&path_of(&root, &["core", "wrappers"]), &core_in(&root, "core"), &atc_names()), None);
    }

    #[test]
    fn path_keeps_nixos_wrappers_ahead_of_the_core() {
        let root = bin_dirs("nixos", &[("wrappers", &["sudo"]), ("sw", &["atrous-core", "atc", "sudo"])]);
        assert_eq!(path_for_core(&path_of(&root, &["wrappers", "sw"]), &core_in(&root, "sw"), &atc_names()), None);
    }

    #[test]
    fn path_moves_the_core_just_ahead_of_another_atc() {
        let root = bin_dirs("shadow", &[("wrappers", &["sudo"]), ("wm", &["atc"]), ("core", &["atrous-core", "atc"])]);
        let path = path_for_core(&path_of(&root, &["wrappers", "wm", "core"]), &core_in(&root, "core"), &atc_names());
        assert_eq!(path, Some(path_of(&root, &["wrappers", "core", "wm"])));
    }

    #[test]
    fn windows_counts_every_pathext_atc_and_powershell_scripts() {
        assert_eq!(pathext_names(".COM;.EXE;.BAT;.CMD;.PY"), ["atc.com", "atc.exe", "atc.bat", "atc.cmd", "atc.py", "atc.ps1"]);
        assert_eq!(pathext_names(""), ["atc.com", "atc.exe", "atc.bat", "atc.cmd", "atc.ps1"]);
    }

    #[test]
    fn path_moves_the_core_ahead_of_an_earlier_powershell_script() {
        let root = bin_dirs("ps1", &[("tools", &[]), ("core", &["atrous-core"])]);
        std::fs::write(root.join("tools/atc.ps1"), "").unwrap();
        std::fs::write(root.join("core/atc.exe"), "").unwrap();
        let path = path_for_core(&path_of(&root, &["tools", "core"]), &core_in(&root, "core"), &pathext_names(""));
        assert_eq!(path, Some(path_of(&root, &["core", "tools"])));
    }

    #[cfg(unix)]
    #[test]
    fn path_stays_when_an_earlier_atc_is_the_same_core() {
        let root = bin_dirs("link", &[("core", &["atrous-core"]), ("links", &[])]);
        std::os::unix::fs::symlink(core_in(&root, "core"), root.join("links/atc")).unwrap();
        assert_eq!(path_for_core(&path_of(&root, &["links", "core"]), &core_in(&root, "core"), &atc_names()), None);
    }

    /// cmd may run the linked `atc.exe` while PowerShell runs the other `atc.ps1`.
    #[cfg(unix)]
    #[test]
    fn path_moves_the_core_ahead_of_a_link_folder_with_another_atc() {
        let root = bin_dirs("mixed", &[("core", &["atrous-core"]), ("links", &[])]);
        std::os::unix::fs::symlink(core_in(&root, "core"), root.join("links/atc.exe")).unwrap();
        let path = path_of(&root, &["links", "core"]);
        assert_eq!(path_for_core(&path, &core_in(&root, "core"), &pathext_names("")), None);
        std::fs::write(root.join("links/atc.ps1"), "").unwrap();
        assert_eq!(path_for_core(&path, &core_in(&root, "core"), &pathext_names("")), Some(path_of(&root, &["core", "links"])));
    }

    /// `""` and `tools` are a different folder in each pane, so either may hold another `atc`.
    #[test]
    fn path_moves_the_core_ahead_of_relative_entries_and_keeps_them() {
        let root = bin_dirs("relative", &[("wrappers", &["sudo"]), ("core", &["atrous-core", "atc"])]);
        let path_with = |dirs: [&Path; 4]| std::env::join_paths(dirs).unwrap();
        let (wrappers, core) = (root.join("wrappers"), root.join("core"));
        let path = path_for_core(&path_with([&wrappers, "".as_ref(), "tools".as_ref(), &core]), &core_in(&root, "core"), &atc_names());
        assert_eq!(path, Some(path_with([&wrappers, &core, "".as_ref(), "tools".as_ref()])));
    }

    #[test]
    fn path_gets_a_missing_core_first() {
        let root = bin_dirs("missing", &[("wrappers", &["sudo"]), ("other", &[]), ("core", &["atrous-core", "atc"])]);
        let path = path_for_core(&path_of(&root, &["wrappers", "other"]), &core_in(&root, "core"), &atc_names());
        assert_eq!(path, Some(path_of(&root, &["core", "wrappers", "other"])));
    }

    #[test]
    fn path_is_just_the_core_when_empty() {
        let root = bin_dirs("empty", &[("core", &["atrous-core", "atc"])]);
        let path = path_for_core(std::ffi::OsStr::new(""), &core_in(&root, "core"), &atc_names());
        assert_eq!(path, Some(root.join("core").into_os_string()));
    }
}
