use crate::queue::JobQueue;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

pub(crate) const ROLES: &[&str] = &["speech", "music", "sfx"];

pub(crate) fn runtime_dir(cache: &Path) -> PathBuf {
    cache.join("models").join("bandit-v2")
}

fn python(runtime: &Path) -> PathBuf {
    if cfg!(windows) {
        runtime.join("venv/Scripts/python.exe")
    } else {
        runtime.join("venv/bin/python")
    }
}

pub(crate) fn ready(runtime: &Path) -> bool {
    python(runtime).is_file()
        && runtime.join(".ready").is_file()
        && runtime
            .join("upstream/src/models/bandit/bandit.py")
            .is_file()
        && runtime.join("checkpoint-multi.ckpt").is_file()
}

pub(crate) async fn separate(
    cache: &Path,
    staging: &Path,
    output: &Path,
    queue: &JobQueue,
) -> Result<(), String> {
    let runtime = runtime_dir(cache);
    if !ready(&runtime) {
        return Err("BANDIT_RUNTIME_MISSING".into());
    }
    let driver = staging.join("bandit_inference.py");
    fs::write(&driver, include_str!("bandit_inference.py")).map_err(|error| error.to_string())?;
    let log_path = staging.join("bandit.log");
    let log = File::create(&log_path).map_err(|error| error.to_string())?;
    let mut command = Command::new(python(&runtime));
    command
        .arg(&driver)
        .arg(&runtime)
        .arg(output.join("original.wav"))
        .arg(output)
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::null())
        .stderr(log);
    crate::process_utils::configure_no_window(&mut command);
    let mut child = tokio::process::Command::from(command)
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("Bandit v2: {error}"))?;
    let status = loop {
        if queue.cancel_requested() {
            let _ = child.kill().await;
            return Err("cancelled".into());
        }
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    };
    if status.success() {
        return Ok(());
    }
    let log = fs::read_to_string(log_path).unwrap_or_default();
    let tail: Vec<_> = log.lines().rev().take(6).collect();
    let details = tail.into_iter().rev().collect::<Vec<_>>().join("\n");
    Err(format!("Bandit v2 ({status})\n{details}"))
}
