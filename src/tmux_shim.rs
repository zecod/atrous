//! `tmux` for Claude Code's agent teams: their teammates open as Atrous panes beside the lead
//! (`accounts/tmux.mjs` says how). The account launcher puts `<home>/bin` first on the PATH of
//! a Claude Code it starts, when `tmux` is there; this module keeps it there.
//!
//! Windows: `bin/tmux.exe` is a hard link to this app (a `.cmd` would let cmd.exe rewrite the
//! arguments: `%VAR%`, `^`), and `main` hands a call by that name to `run`. Elsewhere it's a
//! two-line sh script. `bin/tmux.json` says where atrous and its core are, for `tmux.mjs`.

use std::path::Path;

/// Started as `<home>/bin/tmux.exe` (Windows; elsewhere the script runs node itself).
pub fn called_as_tmux() -> bool {
    cfg!(windows)
        && std::env::current_exe().ok().and_then(|e| e.file_stem().map(|s| s.eq_ignore_ascii_case("tmux"))).unwrap_or(false)
}

/// `node <home>/accounts/tmux.mjs <args>` (home: the folder above this `bin`), with this
/// process's input and output. Its exit code.
pub fn run(args: &[String]) -> i32 {
    let Some(home) = std::env::current_exe().ok().and_then(|e| Some(e.parent()?.parent()?.to_path_buf())) else {
        return 1;
    };
    // The launcher's own node, else the PATH's.
    let node = std::env::var_os("ATROUS_NODE").filter(|n| !n.is_empty()).unwrap_or_else(|| "node".into());
    let mut cmd = std::process::Command::new(node);
    cmd.arg(home.join("accounts").join("tmux.mjs")).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: this window app has no console to share, and node would open one.
        cmd.creation_flags(0x0800_0000);
    }
    match cmd.status() {
        Ok(s) => s.code().unwrap_or(1),
        Err(e) => {
            eprintln!("tmux (Atrous): cannot run node: {e}");
            127
        }
    }
}

/// Puts `tmux` and `tmux.json` in `<home>/bin` for this app. Failing leaves agent teams as
/// Claude Code's own in-process teammates.
pub fn install() {
    let bin = crate::mods::app_dir().join("bin");
    if let Err(e) = std::env::current_exe().and_then(|exe| install_in(&bin, &exe, &crate::core_bin::path())) {
        tracing::warn!("no tmux for agent teams in {}: {e}", bin.display());
    }
}

fn install_in(bin: &Path, exe: &Path, core: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(bin)?;
    let info = serde_json::json!({ "atrous": exe, "atc": core.is_absolute().then_some(core) });
    let info = serde_json::to_string_pretty(&info).unwrap_or_default();
    let file = bin.join("tmux.json");
    if std::fs::read_to_string(&file).ok().as_deref() != Some(info.as_str()) {
        std::fs::write(&file, info)?;
    }
    shim(bin, exe)
}

/// A hard link to this app (same volume), else a symbolic one (Developer Mode). Kept when it
/// already is this app: same size and time, which links share.
#[cfg(windows)]
fn shim(bin: &Path, exe: &Path) -> std::io::Result<()> {
    let link = bin.join("tmux.exe");
    let same = |a: &std::fs::Metadata, b: &std::fs::Metadata| a.len() == b.len() && a.modified().ok() == b.modified().ok();
    let me = std::fs::metadata(exe)?;
    if std::fs::metadata(&link).is_ok_and(|m| same(&m, &me)) {
        return Ok(());
    }
    // A teammate starting right now holds the old one; the next start replaces it.
    if link.symlink_metadata().is_ok() {
        std::fs::remove_file(&link)?;
    }
    std::fs::hard_link(exe, &link).or_else(|_| std::os::windows::fs::symlink_file(exe, &link))
}

#[cfg(unix)]
fn shim(bin: &Path, _exe: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let script = "#!/bin/sh\n# Atrous: Claude Code agent teams' teammates as Atrous panes (accounts/tmux.mjs).\n\
                  exec \"${ATROUS_NODE:-node}\" \"$(dirname \"$0\")/../accounts/tmux.mjs\" \"$@\"\n";
    let file = bin.join("tmux");
    if std::fs::read_to_string(&file).ok().as_deref() != Some(script) {
        std::fs::write(&file, script)?;
    }
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tmux_goes_in_bin_with_where_atrous_is() {
        let dir = std::env::temp_dir().join(format!("atrous-tmux-shim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join(if cfg!(windows) { "atrous.exe" } else { "atrous" });
        std::fs::write(&exe, b"app").unwrap();
        let bin = dir.join("home").join("bin");
        install_in(&bin, &exe, Path::new("atc")).unwrap();
        let info: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(bin.join("tmux.json")).unwrap()).unwrap();
        assert_eq!(info["atrous"], serde_json::json!(exe));
        assert_eq!(info["atc"], serde_json::Value::Null, "a core found by name only: tmux.mjs uses the PATH's");
        let shim = bin.join(if cfg!(windows) { "tmux.exe" } else { "tmux" });
        if cfg!(windows) {
            assert_eq!(std::fs::read(&shim).unwrap(), b"app", "the app itself, by another name");
        } else {
            assert!(std::fs::read_to_string(&shim).unwrap().contains("accounts/tmux.mjs"));
        }
        // Again: kept as it is; a new app replaces it.
        install_in(&bin, &exe, Path::new("atc")).unwrap();
        std::fs::remove_file(&exe).unwrap();
        std::fs::write(&exe, b"newer app").unwrap();
        install_in(&bin, &exe, Path::new("atc")).unwrap();
        if cfg!(windows) {
            assert_eq!(std::fs::read(&shim).unwrap(), b"newer app");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
