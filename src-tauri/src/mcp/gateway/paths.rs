//! 路径脱敏：发给云端的文字里，授权目录换成 [目录名]、用户目录换成 [home]，
//! 不暴露本机用户名和磁盘目录结构；云端传回来的参数再换回真实路径。

use regex::{Captures, Regex};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub struct PathMask {
    /// (别名, 真实路径, 匹配真实路径的正则, 匹配别名的正则)；长路径在前，嵌套的目录先换里层
    pairs: Vec<(String, String, Regex, Regex)>,
}

impl PathMask {
    pub fn new(roots: &[PathBuf]) -> Self {
        let home = dirs::home_dir().and_then(|h| dunce::canonicalize(h).ok());
        Self::with_home(roots, home)
    }

    pub(super) fn with_home(roots: &[PathBuf], home: Option<PathBuf>) -> Self {
        let mut named: Vec<(String, PathBuf)> = Vec::new();
        if let Some(h) = home {
            named.push(("home".into(), h));
        }
        for r in roots {
            if named.iter().any(|(_, p)| p == r) {
                continue;
            }
            // 别名用目录名，重名加序号；盘符根目录用盘符
            let base = r.file_name().map_or_else(|| r.display().to_string().replace([':', '\\', '/'], ""), |n| n.to_string_lossy().into_owned());
            let mut name = base.clone();
            let mut n = 2;
            while named.iter().any(|(u, _)| u.eq_ignore_ascii_case(&name)) {
                name = format!("{base}-{n}");
                n += 1;
            }
            named.push((name, r.clone()));
        }
        named.sort_by_key(|(_, p)| std::cmp::Reverse(p.as_os_str().len()));
        let pairs = named
            .into_iter()
            .map(|(name, p)| {
                let alias = format!("[{name}]");
                // 前面紧挨标识符或 ] ) 的是代码里的下标（routes[home]），不是路径
                let back = Regex::new(&format!(r"(^|[^\w\])]){}", regex::escape(&alias))).expect("转义过的别名正则");
                (alias, p.display().to_string(), path_regex(&p), back)
            })
            .collect();
        Self { pairs }
    }

    /// 发给云端前：真实路径 → [别名]，count 累加替换处数
    pub fn hide(&self, text: &str, count: &mut usize) -> String {
        let mut out = text.to_string();
        for (alias, _, re, _) in &self.pairs {
            if re.is_match(&out) {
                out = re
                    .replace_all(&out, |c: &Captures| {
                        *count += 1;
                        format!("{alias}{}", &c[1])
                    })
                    .into_owned();
            }
        }
        out
    }

    /// 云端传来的参数：[别名] → 真实路径。所有字符串都换，和 hide 对称；
    /// 写文件、剪贴板的正文和 edit_file 两段用不用还原后的，由 tools.rs 按字段决定（默认原样）。
    /// 后面紧跟 : ( [ 的是 Markdown 链接（[notes]: url、[notes](url)、[notes][1]），不当路径
    pub fn reveal(&self, v: &mut Value) {
        super::strings_mut(v, &mut |s| {
            for (alias, real, _, back) in &self.pairs {
                if !s.contains(alias.as_str()) {
                    continue;
                }
                let (mut out, mut last) = (String::new(), 0);
                for c in back.captures_iter(s.as_str()) {
                    let end = c.get(0).map_or(0, |m| m.end());
                    if s[end..].starts_with([':', '(', '[']) {
                        continue;
                    }
                    out += &s[last..c.get(1).map_or(0, |m| m.end())];
                    out += real;
                    last = end;
                }
                out += &s[last..];
                *s = out;
            }
        });
    }
}

/// 匹配路径的各种写法：\ 和 / 混用、JSON 里转义成 \\；Windows 不区分大小写。
/// 后面跟的必须是分隔符或非路径字符，免得 D:\work 误换 D:\work2
fn path_regex(p: &Path) -> Regex {
    let text = p.display().to_string();
    let parts: Vec<String> = text.split(['\\', '/']).filter(|s| !s.is_empty()).map(regex::escape).collect();
    let lead = if cfg!(windows) { "(?i)" } else { "/" };
    Regex::new(&format!(r"{lead}{}($|[^\w.\-])", parts.join(r"[\\/]+"))).expect("转义过的路径正则")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(windows)]
    #[test]
    fn hide_and_reveal() {
        let roots = [PathBuf::from(r"D:\github\cc-workstation"), PathBuf::from(r"D:\work\cc-workstation"), PathBuf::from(r"C:\Users\me\notes")];
        let m = PathMask::with_home(&roots, Some(PathBuf::from(r"C:\Users\me")));
        let mut n = 0;
        let mut hide = |s: &str| m.hide(s, &mut n);
        assert_eq!(hide(r"D:\github\cc-workstation\src\a.ts"), r"[cc-workstation]\src\a.ts");
        assert_eq!(hide(r"d:/GitHub/cc-workstation/src"), "[cc-workstation]/src");
        assert_eq!(hide(r#""D:\\github\\cc-workstation\\x""#), r#""[cc-workstation]\\x""#);
        assert_eq!(hide(r"D:\work\cc-workstation"), "[cc-workstation-2]");
        assert_eq!(hide(r"D:\github\cc-workstation2\a"), r"D:\github\cc-workstation2\a");
        assert_eq!(hide(r"C:\Users\me\notes\a.md 和 C:\Users\me\.ssh"), r"[notes]\a.md 和 [home]\.ssh");
        assert_eq!(hide(r"D:\work\cc-workstation；D:\github\cc-workstation"), "[cc-workstation-2]；[cc-workstation]");
        assert_eq!(n, 8);
        let mut args = json!({ "path": r"[cc-workstation]\src", "command": "type [home]\\a.txt", "content": r"go(routes[home]); [notes]: https://x [notes](u) 见 [notes]\a.md", "cwd": "[notes]" });
        m.reveal(&mut args);
        assert_eq!(
            args,
            json!({ "path": r"D:\github\cc-workstation\src", "command": r"type C:\Users\me\a.txt", "content": r"go(routes[home]); [notes]: https://x [notes](u) 见 C:\Users\me\notes\a.md", "cwd": r"C:\Users\me\notes" })
        );
    }
}
