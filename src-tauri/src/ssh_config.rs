//! 读 ~/.ssh/config 给导入用：把 Include 引用的文件原地展开成一份文本，前端照常按 Host 块解析
use anyhow::{Result, anyhow, bail};
use std::path::{Path, PathBuf};

/// 和 OpenSSH 一样最多嵌套 16 层
const MAX_DEPTH: u32 = 16;

/// 展开后附加在 Host / Match 行下的内部指令（前端 ImportDialog 认）：这个块另外还要满足外层 Include 所在块的条件
const WITHIN: &str = "CcwsWithin";

/// 读主配置并展开 Include。主配置不存在返回空串；引用的文件不存在跳过（同 OpenSSH）
pub fn read(home: &Path) -> Result<String> {
    let main = home.join(".ssh").join("config");
    let mut out = String::new();
    match std::fs::read_to_string(&main) {
        Ok(text) => expand(&text, home, 0, &[], &mut out)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => bail!("{}：{e}", main.display()),
    }
    Ok(out)
}

/// 逐行抄到 out，Include 行换成引用文件的内容。
/// - OpenSSH 里写在 Host / Match 块中的 Include，引用文件里的 Host 块只在外层块也匹配时才生效：
///   within 是外层各块的 Host / Match 行，本文件每个 Host / Match 行下面都补上 `CcwsWithin 外层行`，前端要求同时满足
/// - 读完引用后回到 Include 所在的块：展开后补一行所在块的 Host / Match（文件开头的选项对应 Host *）及其 CcwsWithin
fn expand(text: &str, home: &Path, depth: u32, within: &[String], out: &mut String) -> Result<()> {
    let open = |out: &mut String, block: &str| {
        out.push_str(block);
        out.push('\n');
        for w in within {
            out.push_str(&format!("  {WITHIN} {w}\n"));
        }
    };
    let mut block = "Host *".to_string();
    for line in text.lines() {
        let t = line.trim();
        let (key, rest) = t.split_once(|c: char| c.is_whitespace() || c == '=').unwrap_or((t, ""));
        match key.to_ascii_lowercase().as_str() {
            "host" | "match" => {
                block = t.to_string();
                open(out, &block);
                continue;
            }
            "include" => {
                if depth >= MAX_DEPTH {
                    bail!("Include 嵌套超过 {MAX_DEPTH} 层");
                }
                // Host * 对谁都成立，不必再加条件
                let mut inner = within.to_vec();
                if !block.eq_ignore_ascii_case("host *") {
                    inner.push(block.clone());
                }
                for arg in args(rest) {
                    for f in resolve(&arg, home)? {
                        let text = match std::fs::read_to_string(&f) {
                            Ok(t) => t,
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                            Err(e) => bail!("{}：{e}", f.display()),
                        };
                        expand(&text, home, depth + 1, &inner, out)?;
                    }
                }
                open(out, &block);
                continue;
            }
            _ => {}
        }
        out.push_str(line);
        out.push('\n');
    }
    Ok(())
}

/// Include 的参数：去掉开头的 =，空白分隔可写多个；双引号括起的部分算一个参数（路径可含空格），
/// 引号外、参数开头的 # 起是注释
fn args(rest: &str) -> Vec<String> {
    let rest = rest.trim_start().trim_start_matches('=');
    let mut out = Vec::new();
    let mut cur = String::new();
    let (mut quoted, mut started) = (false, false);
    for c in rest.chars() {
        match c {
            '"' => (quoted, started) = (!quoted, true),
            '#' if !quoted && !started => break,
            c if c.is_whitespace() && !quoted => {
                if started {
                    out.push(std::mem::take(&mut cur));
                }
                started = false;
            }
            c => {
                cur.push(c);
                started = true;
            }
        }
    }
    if started {
        out.push(cur);
    }
    out.retain(|a| !a.is_empty());
    out
}

/// 一个 Include 参数对应的文件：~ 展开为用户目录，相对路径按 ~/.ssh 解析；文件名可带 * ? [] 通配（按名字排序），目录部分不支持通配
fn resolve(arg: &str, home: &Path) -> Result<Vec<PathBuf>> {
    let path = match arg.strip_prefix("~/").or(arg.strip_prefix("~\\")) {
        Some(rest) => home.join(rest),
        None if Path::new(arg).is_absolute() => PathBuf::from(arg),
        None => home.join(".ssh").join(arg),
    };
    let wild = |s: &str| s.contains(['*', '?', '[']);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
    let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
    if wild(&dir.to_string_lossy()) {
        bail!("不支持目录里带通配符的 Include：{arg}");
    }
    if !wild(&name) {
        return Ok(vec![path]);
    }
    let glob = globset::Glob::new(&name).map_err(|e| anyhow!("Include {arg} 的通配写法有误：{e}"))?.compile_matcher();
    let entries = match std::fs::read_dir(&dir) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => bail!("{}：{e}", dir.display()),
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()) && glob.is_match(e.file_name()))
        .map(|e| e.path())
        .collect();
    files.sort();
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn include_expands_in_place() {
        let home = std::env::temp_dir().join(format!("ccws-sshcfg-{}", std::process::id()));
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(ssh.join("config.d")).unwrap();
        std::fs::write(ssh.join("config.d").join("b.conf"), "Host beta\n  Port 2220\n").unwrap();
        std::fs::write(ssh.join("config.d").join("a.conf"), "Host alpha\n  User ops\n").unwrap();
        std::fs::write(ssh.join("config.d").join("skip.txt"), "Host nope\n").unwrap();
        std::fs::write(ssh.join("extra"), "  User inner\n").unwrap();
        std::fs::write(
            ssh.join("config"),
            "Include config.d/*.conf # parts\nHost gamma\n  Include extra missing\n  Port 22\nInclude=~/.ssh/config.d/a.conf\n",
        )
        .unwrap();
        let text = read(&home).unwrap();
        std::fs::remove_dir_all(&home).ok();
        assert_eq!(
            text,
            // 最后一个 Include 写在 Host gamma 块里（OpenSSH 的块延续到下一个 Host），引用文件里的 alpha 只在 gamma 也匹配时生效
            "Host alpha\n  User ops\nHost beta\n  Port 2220\nHost *\nHost gamma\n  User inner\nHost gamma\n  Port 22\nHost alpha\n  CcwsWithin Host gamma\n  User ops\nHost gamma\n"
        );
    }

    #[test]
    fn include_quoted_path_with_spaces() {
        let home = std::env::temp_dir().join(format!("ccws-sshcfg-q-{}", std::process::id()));
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(ssh.join("my dir")).unwrap();
        std::fs::write(ssh.join("my dir").join("a b.conf"), "Host rel\n").unwrap();
        let abs = ssh.join("my dir").join("abs file");
        std::fs::write(&abs, "Host abs\n  Port 2221\n").unwrap();
        let main = format!("Include \"my dir/a b.conf\" \"{}\" # c\n", abs.display());
        std::fs::write(ssh.join("config"), main).unwrap();
        let text = read(&home).unwrap();
        std::fs::remove_dir_all(&home).ok();
        assert_eq!(text, "Host rel\nHost abs\n  Port 2221\nHost *\n");
    }

    #[test]
    fn include_inside_host_scopes_nested_blocks() {
        let home = std::env::temp_dir().join(format!("ccws-sshcfg-n-{}", std::process::id()));
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(ssh.join("d")).unwrap();
        std::fs::write(ssh.join("d").join("inner"), "  User a-inner\nHost beta\n  User nested\nInclude deeper\n").unwrap();
        std::fs::write(ssh.join("deeper"), "Host gamma\n").unwrap();
        std::fs::write(ssh.join("config"), "Host alpha\n  Include d/inner\n  Port 2221\nHost beta\n  User explicit\n").unwrap();
        let text = read(&home).unwrap();
        std::fs::remove_dir_all(&home).ok();
        assert_eq!(
            text,
            "Host alpha\n  User a-inner\nHost beta\n  CcwsWithin Host alpha\n  User nested\n\
             Host gamma\n  CcwsWithin Host alpha\n  CcwsWithin Host beta\nHost beta\n  CcwsWithin Host alpha\n\
             Host alpha\n  Port 2221\nHost beta\n  User explicit\n"
        );
    }

    #[test]
    fn missing_main_config_is_empty() {
        assert_eq!(read(Path::new("/definitely/not/here")).unwrap(), "");
    }
}
