//! 对话里点文件路径时的预览：读云主机上的文件（文本前 1MB、图片）、批量查路径是否存在、下载到本机
use crate::chat::shell_quote;
use crate::ssh::Conn;
use anyhow::{Result, bail};
use base64::Engine;
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;

/// 文本只读前 1MB
const TEXT_LIMIT: u64 = 1 << 20;
const IMAGE_LIMIT: u64 = 10 << 20;
const DOWNLOAD_LIMIT: u64 = 200 << 20;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    /// 解析后的绝对路径
    path: String,
    size: u64,
    /// 修改时间，Unix 秒
    mtime: i64,
    /// text / image / binary
    kind: &'static str,
    text: Option<String>,
    /// 图片的 data URL
    image: Option<String>,
    /// 只读了一部分
    truncated: bool,
}

/// 脚本开头：x 展开开头的 ~，先 cd 到 $1（对话的工作目录），相对路径按它解析。
/// 进不去时记下 b=1：绝对路径和 ~ 开头的照常用；相对路径 x 返回失败（读、下载按码 6 报错，查存在当不存在），
/// 不在登录目录里按相对路径找到碰巧同名的文件
const PRELUDE: &str = r#"x() { case $1 in '~') printf %s "$HOME";; '~/'*) printf %s "$HOME/${1#'~/'}";; /*) printf %s "$1";; *) [ -z "$b" ] || return 1; printf %s "$1";; esac; }; b=; [ -z "$1" ] || cd "$(x "$1")" 2>/dev/null || b=1; "#;

/// 路径等都作为位置参数传进去，不拼进脚本
fn script(body: &str, args: &[&str]) -> String {
    let mut s = format!("bash -c {} _", shell_quote(&format!("{PRELUDE}{body}")));
    for a in args {
        s.push(' ');
        s.push_str(&shell_quote(a));
    }
    s
}

fn image_mime(path: &str) -> Option<&'static str> {
    let ext = path.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        // 放在 <img> 里，里面的脚本不会执行
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

fn fail(code: u32, path: &str, stderr: &[u8]) -> anyhow::Error {
    match code {
        3 => anyhow::anyhow!("文件不存在：{path}"),
        4 => anyhow::anyhow!("{path} 是目录"),
        6 => anyhow::anyhow!("对话的工作目录不存在或无法进入，无法按它解析 {path}"),
        _ => anyhow::anyhow!("读取失败：{}", String::from_utf8_lossy(stderr).trim()),
    }
}

pub async fn read(conn: &Arc<Conn>, cwd: &str, path: &str) -> Result<FilePreview> {
    let mime = image_mime(path);
    let limit = if mime.is_some() { IMAGE_LIMIT } else { TEXT_LIMIT };
    let cmd = script(
        r#"p=$(x "$2") || exit 6; [ -e "$p" ] || exit 3; [ -d "$p" ] && exit 4; readlink -f -- "$p"; stat -L -c '%s %Y' -- "$p"; head -c "$3" -- "$p""#,
        &[cwd, path, &limit.to_string()],
    );
    let out = conn.exec(&cmd, None).await?;
    if out.code != 0 {
        return Err(fail(out.code, path, &out.stderr));
    }
    let mut parts = out.stdout.splitn(3, |b| *b == b'\n');
    let abs = String::from_utf8_lossy(parts.next().unwrap_or_default()).into_owned();
    let meta = String::from_utf8_lossy(parts.next().unwrap_or_default()).into_owned();
    let data = parts.next().unwrap_or_default();
    let mut meta = meta.split_whitespace();
    let size: u64 = meta.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let mtime: i64 = meta.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let truncated = size > data.len() as u64;
    let mut p = FilePreview { path: abs, size, mtime, kind: "binary", text: None, image: None, truncated };
    match mime {
        // 超过上限的图片没读全，当二进制
        Some(mime) if !truncated => {
            p.kind = "image";
            p.image = Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(data)));
        }
        None if !data[..data.len().min(8000)].contains(&0) => {
            p.kind = "text";
            p.text = Some(String::from_utf8_lossy(data).into_owned());
        }
        _ => {}
    }
    Ok(p)
}

/// 这些路径是不是存在的普通文件（正文里像路径的行内代码，确认存在才可点）。
/// 一次最多查 200 个（前端按这个分批）；只返回实际查过的，超出或没拿到输出的不补 false，前端当作没查到、下次再查
pub async fn exists(conn: &Arc<Conn>, cwd: &str, paths: &[String]) -> Result<Vec<bool>> {
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let mut args = vec![cwd];
    args.extend(paths.iter().take(200).map(String::as_str));
    let out = conn.exec(&script(r#"shift; for p in "$@"; do q=$(x "$p") && [ -f "$q" ] && echo 1 || echo 0; done"#, &args), None).await?;
    Ok(String::from_utf8_lossy(&out.stdout).lines().map(|l| l == "1").collect())
}

/// 一个文件相对 git HEAD 的改动（「本轮改动」审查用）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    /// 前端传来的路径（原样，前端按它对上）
    pub path: String,
    /// git：已跟踪文件相对 HEAD 的 diff（可能为空=没有未提交改动）/ untracked：新文件，整份算新增 /
    /// none：不在 git 仓库里（前端改用工具调用拼的 diff）/ missing：文件不存在
    pub status: &'static str,
    pub diff: String,
    /// 太长，只留了开头
    pub truncated: bool,
}

/// 单个文件的 diff 最多这么长
pub const DIFF_LIMIT: usize = 300_000;

/// 超过上限的截到最后一个完整的行（不留半行、半个字）
pub fn clip_diff(out: &[u8]) -> (&[u8], bool) {
    if out.len() <= DIFF_LIMIT {
        return (out, false);
    }
    let head = &out[..DIFF_LIMIT];
    (&head[..head.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1)], true)
}

/// 每个文件单独找所在仓库（可能分属不同仓库）。按 paths 的顺序每个输出一段：「状态 字节数」一行，后面正好这么多字节的 diff。
/// 进到文件所在目录、只传文件名：路径可能是相对的，不能进了子目录再按完整相对路径找
pub async fn diffs(conn: &Arc<Conn>, cwd: &str, paths: &[String]) -> Result<Vec<FileDiff>> {
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let mut args = vec![cwd];
    args.extend(paths.iter().take(200).map(String::as_str));
    let out = conn.exec(&script(&DIFF_SCRIPT.replace("__MAX__", &(DIFF_LIMIT + 1).to_string()), &args), None).await?;
    if out.code != 0 {
        bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(parse_diffs(&out.stdout, paths))
}

const DIFF_SCRIPT: &str = r#"shift; t=$(mktemp) || exit 1; trap 'rm -f "$t"' EXIT
s() { head -c __MAX__ > "$t"; echo "$1 $(($(wc -c < "$t")))"; cat "$t"; }
for p in "$@"; do
  q=$(x "$p") || { echo "none 0"; continue; }
  d=$(dirname -- "$q"); f=./$(basename -- "$q")
  g() { git -C "$d" --literal-pathspecs "$@"; }
  [ -e "$q" ] || [ -L "$q" ] && no=none || no=missing
  if ! g rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "$no 0"
  elif g ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
    { g diff --no-color --no-ext-diff HEAD -- "$f" 2>/dev/null || g diff --no-color --no-ext-diff -- "$f"; } | s git
  elif [ $no = missing ]; then echo "missing 0"
  else g diff --no-color --no-ext-diff --no-index -- /dev/null "$f" 2>/dev/null | s untracked
  fi
done; exit 0"#;

fn parse_diffs(mut out: &[u8], paths: &[String]) -> Vec<FileDiff> {
    let mut list = Vec::new();
    for path in paths {
        let Some(i) = out.iter().position(|b| *b == b'\n') else { break };
        let head = String::from_utf8_lossy(&out[..i]).into_owned();
        let Some((status, len)) = head.split_once(' ').and_then(|(s, n)| Some((s, n.parse::<usize>().ok()?))) else { break };
        let body = &out[i + 1..];
        let (body, rest) = body.split_at(len.min(body.len()));
        out = rest;
        let (diff, truncated) = clip_diff(body);
        list.push(FileDiff {
            path: path.clone(),
            status: match status {
                "git" => "git",
                "untracked" => "untracked",
                "missing" => "missing",
                _ => "none",
            },
            diff: String::from_utf8_lossy(diff).into_owned(),
            truncated,
        });
    }
    list
}

pub async fn download(conn: &Arc<Conn>, cwd: &str, path: &str, dest: &Path) -> Result<()> {
    let cmd = script(
        r#"p=$(x "$2") || exit 6; [ -e "$p" ] || exit 3; [ -d "$p" ] && exit 4; s=$(stat -L -c %s -- "$p"); [ "$s" -le "$3" ] || { echo "$s"; exit 5; }; cat -- "$p""#,
        &[cwd, path, &DOWNLOAD_LIMIT.to_string()],
    );
    let out = conn.exec(&cmd, None).await?;
    if out.code == 5 {
        let size: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0);
        bail!("文件过大（{} MB），上限 {} MB", size >> 20, DOWNLOAD_LIMIT >> 20);
    }
    if out.code != 0 {
        return Err(fail(out.code, path, &out.stderr));
    }
    let dest = dest.to_path_buf();
    Ok(tokio::task::spawn_blocking(move || crate::write_replace(&dest, &out.stdout)).await??)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_segments() {
        // 第一段超限、停在行中间，内容里还有像段头的行：不影响第二段
        let first = format!("+git 3\n{}", "+中文\n".repeat(DIFF_LIMIT / 8 + 1));
        let first = &first.as_bytes()[..DIFF_LIMIT + 1];
        let mut out = format!("git {}\n", first.len()).into_bytes();
        out.extend_from_slice(first);
        out.extend_from_slice(b"missing 0\nuntracked 8\n+SECOND\n");
        let list = parse_diffs(&out, &["a".into(), "b".into(), "c".into()]);
        assert_eq!(list.iter().map(|d| (d.path.as_str(), d.status, d.truncated)).collect::<Vec<_>>(), [
            ("a", "git", true),
            ("b", "missing", false),
            ("c", "untracked", false)
        ]);
        assert!(list[0].diff.ends_with("+中文\n") && !list[0].diff.contains('\u{fffd}'));
        assert_eq!(list[2].diff, "+SECOND\n");
    }

    #[test]
    fn clip_at_limit() {
        let exact = vec![b'x'; DIFF_LIMIT];
        assert_eq!(clip_diff(&exact), (&exact[..], false));
        let over = [&exact[..DIFF_LIMIT - 1], b"\nyy"].concat();
        assert_eq!(clip_diff(&over), (&over[..DIFF_LIMIT], true));
    }
}
