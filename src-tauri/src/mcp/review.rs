//! 「本轮改动」审查：云端经 MCP 改的本机文件相对 git HEAD 的 diff，对应云主机那边的 preview::diffs

use anyhow::Result;
use serde_json::Value;
use std::path::{Path, PathBuf};

use super::gateway::Relay;
use super::guard::Guard;
use crate::preview::{FileDiff, clip_diff};

/// 云端写法的路径（带目录别名、身份记号）→ 真实路径，须在允许的目录内
pub fn resolve(guard: &Guard, path: &str) -> Result<PathBuf> {
    let mut v = Value::String(path.to_string());
    Relay::with_guard(guard).inbound(&mut v);
    guard.check(v.as_str().unwrap_or_default())
}

/// 退出码不看（diff --no-index 有差异时返回 1）；git 没装或启动不了返回 None
fn git(dir: &Path, args: &[&str], file: Option<&Path>) -> Option<std::process::Output> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(dir).args(args);
    if let Some(f) = file {
        cmd.arg(f);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(super::tasks::CREATE_NO_WINDOW);
    }
    cmd.output().ok()
}

/// 状态、diff、是否只留了开头
fn diff(path: &Path) -> (&'static str, String, bool) {
    let gone = (if path.exists() { "none" } else { "missing" }, String::new(), false);
    let Some(dir) = path.parent().filter(|_| !path.is_dir()) else {
        return gone;
    };
    let ok = |args: &[&str], file| git(dir, args, file).is_some_and(|o| o.status.success());
    if !ok(&["rev-parse", "--is-inside-work-tree"], None) {
        return gone;
    }
    let (status, args): (_, &[&str]) = if ok(&["ls-files", "--error-unmatch", "--"], Some(path)) {
        ("git", &["diff", "--no-color", "--no-ext-diff", "HEAD", "--"])
    } else if path.exists() {
        ("untracked", &["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null"])
    } else {
        return gone;
    };
    let out = git(dir, args, Some(path)).map(|o| o.stdout).unwrap_or_default();
    let (head, truncated) = clip_diff(&out);
    (status, super::tasks::decode_console(head).replace("\r\n", "\n"), truncated)
}

/// diff 按隐私设置脱敏：用户写审查意见时会引用里面的行，随消息发给云端
pub fn diffs(guard: &Guard, paths: &[String]) -> Vec<FileDiff> {
    let mut relay = Relay::with_guard(guard);
    let one = |p: &String| {
        let (status, text, truncated) = resolve(guard, p).map_or(("none", String::new(), false), |real| diff(&real));
        let mut v = Value::String(text);
        relay.outbound(&mut v);
        FileDiff { path: p.clone(), status, diff: v.as_str().unwrap_or_default().to_string(), truncated }
    };
    paths.iter().take(200).map(one).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_states() {
        let dir = std::env::temp_dir().join(format!("ccws-review-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| assert!(git(&dir, args, None).unwrap().status.success());
        let (a, b) = (dir.join("a.txt"), dir.join("b.txt"));
        std::fs::write(&a, "one\ntwo\n").unwrap();
        assert_eq!(diff(&a).0, "none");
        run(&["init", "-q"]);
        run(&["add", "a.txt"]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
        std::fs::write(&a, "one\n中文\n").unwrap();
        std::fs::write(&b, "new\n").unwrap();
        let (st, text, cut) = diff(&a);
        assert_eq!((st, cut), ("git", false));
        assert!(text.contains("-two\n+中文\n"), "{text}");
        let (st, text, _) = diff(&b);
        assert_eq!(st, "untracked");
        assert!(text.contains("+new\n"), "{text}");
        std::fs::write(&b, "中文行\n".repeat(40_000)).unwrap();
        let (_, text, cut) = diff(&b);
        assert!(cut && text.ends_with("+中文行\n"));
        std::fs::remove_file(&a).unwrap();
        let (st, text, _) = diff(&a);
        assert_eq!(st, "git");
        assert!(text.contains("-one\n"), "{text}");
        std::fs::remove_file(&b).unwrap();
        assert_eq!(diff(&b).0, "missing");
        std::fs::remove_dir_all(&dir).ok();
    }
}
