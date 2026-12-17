//! 身份替换：本机用户名、计算机名、域名、git 姓名/邮箱在云端显示为 [@user] 这类记号，云端传回来再换回。
//! 记号带 @，免得和代码里的 users[user] 撞上。值在第一次用到时取一次，改了 git 配置或授权目录要重启应用。
//! git 姓名/邮箱除了全局配置，还读授权目录本身和下一层仓库自己配的（.git/config 的 [user]）。

use regex::{Captures, Regex};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::OnceLock;

pub struct Identity {
    /// (记号, 真实值, 匹配真实值的正则)；长的在前，邮箱先于里面的用户名。记号和值一一对应，云端传回时按它换回
    pairs: Vec<(&'static str, String, Regex)>,
}

/// 太常见的名字不换，免得输出里的同名单词全被换掉
const GENERIC: &[&str] = &["admin", "administrator", "user", "root", "guest", "dev", "test", "owner"];

impl Identity {
    pub fn get(roots: &[PathBuf]) -> &'static Identity {
        static ID: OnceLock<Identity> = OnceLock::new();
        ID.get_or_init(|| Identity::new(detect(roots)))
    }

    /// 机器信息（machine.rs）也用这一套
    pub(super) fn new(found: Vec<(&'static str, String)>) -> Self {
        let mut pairs = Vec::<(&'static str, String, Regex)>::new();
        let mut kinds = std::collections::HashMap::<&'static str, usize>::new();
        for (t, v) in found {
            // 太短的不换：英文至少 3 个字符，中文名至少 2 个字；同一个值只认第一次（git 姓名和计算机名相同时算 [@pc]）
            if v.chars().count() < (if v.is_ascii() { 3 } else { 2 })
                || GENERIC.iter().any(|g| g.eq_ignore_ascii_case(&v))
                || pairs.iter().any(|(_, p, _)| p.eq_ignore_ascii_case(&v))
            {
                continue;
            }
            // 同类的第二个值起记号带序号（如 git 邮箱 -2、-3），全局配置先识别、用不带序号的；
            // 多个仓库各配了身份时，云端传回哪个记号就换回哪个值，不会换成别的仓库的身份。只在启动时算一次，leak 有限
            let n = kinds.entry(t).or_insert(0);
            *n += 1;
            let token: &'static str = if *n == 1 { t } else { Box::leak(format!("{}-{n}]", &t[..t.len() - 1]).into_boxed_str()) };
            let re = if t == "[@mac]" { mac_regex(&v) } else { value_regex(&v) };
            pairs.push((token, v, re));
        }
        pairs.sort_by_key(|(_, v, _)| std::cmp::Reverse(v.len()));
        Self { pairs }
    }

    /// 识别到的 (真实值, 记号)，给「隐私」页展示
    pub fn list(&self) -> Vec<(String, &'static str)> {
        self.pairs.iter().map(|(t, v, _)| (v.clone(), *t)).collect()
    }

    /// 发给云端前：真实值 → 记号，count 累加替换处数
    pub fn hide(&self, text: &str, count: &mut usize) -> String {
        let mut out = text.to_string();
        for (token, _, re) in &self.pairs {
            if re.is_match(&out) {
                out = re
                    .replace_all(&out, |_: &Captures| {
                        *count += 1;
                        *token
                    })
                    .into_owned();
            }
        }
        out
    }

    /// 云端传来的参数：记号 → 真实值
    pub fn reveal(&self, v: &mut Value) {
        super::strings_mut(v, &mut |s| {
            for (token, real, _) in &self.pairs {
                if s.contains(token) {
                    *s = s.replace(token, real);
                }
            }
        });
    }
}

/// 不区分大小写；两端是英文字母数字时要求词边界（zhangsan 不换 zhangsan2），中文名不要求
fn value_regex(v: &str) -> Regex {
    let edge = |c: Option<char>| if c.is_some_and(|c| c.is_ascii_alphanumeric()) { r"\b" } else { "" };
    Regex::new(&format!("(?i){}{}{}", edge(v.chars().next()), regex::escape(v), edge(v.chars().last()))).expect("转义过的正则")
}

/// MAC 地址不管写成 AA:BB:..、aa-bb-.. 还是连写都认
fn mac_regex(v: &str) -> Regex {
    let hex: Vec<String> = v.split([':', '-']).map(regex::escape).collect();
    Regex::new(&format!(r"(?i)\b{}\b", hex.join("[-:]?"))).expect("转义过的正则")
}

fn detect(roots: &[PathBuf]) -> Vec<(&'static str, String)> {
    let env = |k| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let mut found = vec![];
    #[cfg(windows)]
    {
        let pc = env("COMPUTERNAME");
        // 没加域的电脑 USERDOMAIN 就是计算机名
        found.extend(env("USERDOMAIN").filter(|d| pc.as_ref().is_none_or(|p| !p.eq_ignore_ascii_case(d))).map(|d| ("[@domain]", d)));
        found.extend(env("USERNAME").map(|u| ("[@user]", u)));
        found.extend(pc.map(|p| ("[@pc]", p)));
    }
    #[cfg(not(windows))]
    {
        found.extend(env("USER").map(|u| ("[@user]", u)));
        found.extend(output("hostname", &["-s"]).map(|p| ("[@pc]", p)));
    }
    found.extend(output("git", &["config", "--global", "user.name"]).map(|n| ("[@git-user]", n)));
    found.extend(output("git", &["config", "--global", "user.email"]).map(|e| ("[@git-email]", e)));
    // 授权目录本身和下一层的仓库：直接读 .git/config，不起 git 进程，仓库多也快
    let dirs = roots.iter().flat_map(|r| {
        let subs = std::fs::read_dir(r).into_iter().flatten().flatten().map(|e| e.path());
        std::iter::once(r.clone()).chain(subs)
    });
    for dir in dirs {
        if let Ok(text) = std::fs::read_to_string(dir.join(".git").join("config")) {
            found.extend(config_user(&text));
        }
    }
    found
}

/// git 配置文件里 [user] 段的 name / email
fn config_user(text: &str) -> Vec<(&'static str, String)> {
    let mut in_user = false;
    let mut found = vec![];
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            in_user = line.eq_ignore_ascii_case("[user]");
        } else if let (true, Some((k, v))) = (in_user, line.split_once('=')) {
            let v = v.trim().trim_matches('"').to_string();
            match k.trim().to_ascii_lowercase().as_str() {
                "name" => found.push(("[@git-user]", v)),
                "email" => found.push(("[@git-email]", v)),
                _ => {}
            }
        }
    }
    found
}

fn output(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(super::super::tasks::CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hide_and_reveal() {
        let id = Identity::new(vec![
            ("[@domain]", "ab".into()),
            ("[@user]", "zhangsan".into()),
            ("[@pc]", "DESKTOP-AB12".into()),
            ("[@git-user]", "张三".into()),
            ("[@git-email]", "zhangsan@corp.com".into()),
            ("[@git-user]", "desktop-ab12".into()),
            ("[@git-email]", "zs@home.com".into()),
        ]);
        let mut n = 0;
        let out = id.hide(r"desktop-ab12\ZhangSan; zhangsan2; 作者张三 <zhangsan@corp.com>; ab; zs@home.com", &mut n);
        assert_eq!(out, r"[@pc]\[@user]; zhangsan2; 作者[@git-user] <[@git-email]>; ab; [@git-email-2]");
        assert_eq!(n, 5);
        let mut args = json!({ "command": "git log --author=[@git-email]", "x": ["users[user]"] });
        id.reveal(&mut args);
        assert_eq!(args, json!({ "command": "git log --author=zhangsan@corp.com", "x": ["users[user]"] }));
        // 第二个仓库的邮箱带序号，换回它自己的值
        let mut args = json!({ "command": "git log --author=[@git-email-2]" });
        id.reveal(&mut args);
        assert_eq!(args["command"], "git log --author=zs@home.com");
    }

    #[test]
    fn repo_config() {
        let text = "[core]\n\tname = x\n[user]\n\tname = Zhang San\n\temail = \"zs@home.com\"\n[remote \"origin\"]\n\turl = u\n";
        assert_eq!(config_user(text), vec![("[@git-user]", "Zhang San".to_string()), ("[@git-email]", "zs@home.com".to_string())]);
    }
}
