//! 图形对话：在云主机上以 stream-json 模式运行官方 claude，后端只做 NDJSON 管道。
//! 协议（消息、审批、中断、切换模型）全部由前端组装和解析。

use anyhow::{Context, Result, ensure};
use russh::ChannelMsg;
use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};
use tokio::sync::mpsc;

use crate::AppState;
use crate::ssh::Conn;

/// 非交互 shell 不加载 .bashrc（常见的 nvm 在里面），显式补上 claude 的常见安装位置
macro_rules! claude_path {
    () => {
        "export PATH=\"$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/bin:$PATH\"; \
         [ -s \"$HOME/.nvm/nvm.sh\" ] && . \"$HOME/.nvm/nvm.sh\" >/dev/null 2>&1; "
    };
}
/// 只补 PATH，不检查 claude 是否存在（环境检查用）
pub const CLAUDE_PATH: &str = claude_path!();
/// 补 PATH 并确认 claude 存在，没有就以 127 退出
pub const CLAUDE_PATH_SETUP: &str = concat!(
    claude_path!(),
    "command -v claude >/dev/null 2>&1 || { echo '未找到 claude 命令，云主机可能没装 Claude Code。可在工作区启动台的「检查云主机环境」里查看安装方法' >&2; exit 127; }; "
);
/// sshd 给每个会话带上的客户端地址（本机公网 IP）：Claude 和它跑的命令不继承，echo $SSH_CONNECTION 看不到。
/// 只挡环境变量，who、ss、登录日志照样查得到，要藏 IP 得让 SSH 走代理
pub const SSH_CLIENT_VARS: [&str; 3] = ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"];

/// 只是允许对话中途切到「跳过所有权限」，不带的话 CLI 拒绝切换；默认仍按 --permission-mode 来。
/// root 不能带：CLI 见到这个参数就直接拒绝启动（实测 2.1.358）
const ALLOW_BYPASS: &str = r#" $([ "$(id -u)" = 0 ] || echo --allow-dangerously-skip-permissions)"#;
const PERMISSION_MODES: [&str; 4] = ["default", "acceptEdits", "plan", "bypassPermissions"];

pub struct ChatHandle {
    /// 写 stdin；停止时取走丢掉（句柄留到后台任务收完尾自己移出，期间还能等它停下）
    pub tx: Option<mpsc::UnboundedSender<String>>,
    /// 后台任务收完尾时变成 Some：true 是收到了远端的退出（退出码/信号，或进程退出后远端关了通道），
    /// false 是没等到远端确认、只是本机发了关闭
    pub done: tokio::sync::watch::Receiver<Option<bool>>,
    pub host_id: String,
    /// 这个进程在写的会话：启动时是继续的那个（分叉的不算），之后按输出里的 session_id 更新
    pub session: Arc<std::sync::Mutex<Option<String>>>,
}

/// 停止时等进程自己退出（关 stdin 后 claude 收尾）最多这么久，之后关通道
const EXIT_WAIT: std::time::Duration = std::time::Duration::from_secs(5);
/// 关通道后再等远端报退出（sshd 结束进程时发退出码或信号）最多这么久
const CLOSE_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// 等远端报进程退出：收到退出码或退出信号返回 true；远端关了通道返回 closed_counts；
/// 本机接收端结束（连接断了，远端什么也没说）和超时都是 false
async fn wait_exit(channel: &mut russh::Channel<russh::client::Msg>, limit: std::time::Duration, code: &mut Option<u32>, closed_counts: bool) -> bool {
    tokio::time::timeout(limit, async {
        loop {
            match channel.wait().await {
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    *code = Some(exit_status);
                    return true;
                }
                Some(ChannelMsg::ExitSignal { .. }) => return true,
                Some(ChannelMsg::Close) => return closed_counts,
                None => return false,
                _ => {}
            }
        }
    })
    .await
    .unwrap_or(false)
}

pub struct StartOptions {
    pub cwd: String,
    pub resume: Option<String>,
    /// 与 resume 同时使用：在新会话里接着聊，原会话保持不变
    pub fork: bool,
    /// 与 resume 同时使用：原地截断到这条 assistant 消息（撤回），之后的分支留在文件里但不再接续
    pub resume_at: Option<String>,
    pub model: Option<String>,
    pub permission_mode: String,
    /// 每轮结束后发 prompt_suggestion（预测下一句）
    pub prompt_suggestions: bool,
}

/// 启动云端 claude 进程。stdout 每行 JSON 原样推给前端；stderr 包成 {type:"stderr"}；
/// 进程结束发 {type:"exit"}。返回的句柄里 tx 用来写 stdin（每条一行 JSON），丢掉它即停止。
pub async fn start(app: AppHandle, id: String, host_id: String, conn: Arc<Conn>, opts: StartOptions, events: Channel<Value>) -> Result<ChatHandle> {
    ensure!(PERMISSION_MODES.contains(&opts.permission_mode.as_str()), "未知权限模式");
    let mut args = format!(
        "claude -p --input-format stream-json --output-format stream-json --verbose \
         --include-partial-messages --permission-prompt-tool stdio --permission-mode {}",
        opts.permission_mode
    );
    if let Some(m) = &opts.model {
        args.push_str(&format!(" --model {}", shell_quote(m)));
    }
    if let Some(r) = &opts.resume {
        ensure!(r.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "非法的会话 id");
        args.push_str(&format!(" --resume {r}"));
        if opts.fork {
            args.push_str(" --fork-session");
        }
        if let Some(at) = &opts.resume_at {
            ensure!(at.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "非法的消息 id");
            args.push_str(&format!(" --resume-session-at {at}"));
        }
    }
    // 预测下一句：实测（2.1.330）参数和环境变量要同时给才会发 prompt_suggestion
    let suggest_env = if opts.prompt_suggestions {
        args.push_str(" --prompt-suggestions true");
        "export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1; "
    } else {
        ""
    };
    // 文件检查点：撤回时 rewind_files 要用（只记录 Write/Edit 工具的改动）
    let script = format!(
        "unset {}; {CLAUDE_PATH_SETUP}export CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1; {suggest_env}cd {} || exit 1; exec {args}{ALLOW_BYPASS}",
        SSH_CLIENT_VARS.join(" "),
        cd_target(&opts.cwd)
    );
    let mut channel = conn.open_channel().await?;
    channel.exec(true, format!("bash -lc {}", shell_quote(&script))).await?;

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let (done_tx, done) = tokio::sync::watch::channel(None);
    let session = Arc::new(std::sync::Mutex::new(opts.resume.clone().filter(|_| !opts.fork)));
    let writing = session.clone();
    let owner = host_id.clone();
    tokio::spawn(async move {
        let _conn = conn;
        let (mut out_buf, mut err_buf) = (Vec::new(), Vec::new());
        let mut code = None;
        // 进程确实退出了：远端报了退出、或自己结束后远端关了通道才算；连接断了（接收端结束）、
        // 本机写不进去、停止时没等到远端报退出的都不算
        let mut confirmed = false;
        loop {
            tokio::select! {
                msg = channel.wait() => match msg {
                    Some(ChannelMsg::Data { data }) => {
                        out_buf.extend_from_slice(&data);
                        for line in take_lines(&mut out_buf) {
                            let value: Value = serde_json::from_str(&line)
                                .unwrap_or_else(|_| json!({ "type": "stdout", "text": line }));
                            if let Some(sid) = value.get("session_id").and_then(Value::as_str) {
                                let mut cur = writing.lock().unwrap();
                                if cur.as_deref() != Some(sid) {
                                    *cur = Some(sid.to_string());
                                }
                            }
                            let _ = events.send(value);
                        }
                    }
                    Some(ChannelMsg::ExtendedData { data, .. }) => {
                        err_buf.extend_from_slice(&data);
                        for line in take_lines(&mut err_buf) {
                            let _ = events.send(json!({ "type": "stderr", "text": line }));
                        }
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
                    Some(ChannelMsg::Close) => {
                        confirmed = true;
                        break;
                    }
                    None => break,
                    _ => {}
                },
                line = rx.recv() => match line {
                    Some(line) => {
                        if channel.data(format!("{line}\n").as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    // 停止：先关 stdin 让进程自己收尾退出（远端报退出码，或退出后关通道）；超时就关通道，
                    // 再等远端报退出（只回一个关闭不算：russh 的 close 只是把请求放进发送队列，进程可能还在）。
                    // 收尾完成才算停下，终端交接据此判断能不能开终端，免得两个进程同时写一个会话
                    None => {
                        let _ = channel.eof().await;
                        confirmed = wait_exit(&mut channel, EXIT_WAIT, &mut code, true).await;
                        if !confirmed {
                            let _ = channel.close().await;
                            confirmed = wait_exit(&mut channel, CLOSE_WAIT, &mut code, false).await;
                        }
                        break;
                    }
                },
            }
        }
        // 没以换行结尾的最后一行 stderr 往往正是报错原因
        if !err_buf.is_empty() {
            let _ = events.send(json!({ "type": "stderr", "text": String::from_utf8_lossy(&err_buf) }));
        }
        let _ = events.send(json!({ "type": "exit", "code": code }));
        // 没确认退出：按（主机，会话）记下，一直留到用户在交接时明确选择仍然打开终端（chat_ack_session），
        // 之后来的交接不管隔多久都能看到。先记录、再发结果、最后移出表：交接要么取到句柄等得到结果，要么查得到记录
        let state = app.state::<AppState>();
        if !confirmed && let Some(s) = writing.lock().unwrap().clone() {
            state.chat_unconfirmed.lock().unwrap().insert((owner, s));
        }
        let _ = done_tx.send(Some(confirmed));
        state.chats.lock().unwrap().remove(&id);
    });
    Ok(ChatHandle { tx: Some(tx), done, host_id, session })
}

/// 从缓冲区取出所有完整行，剩余半行留在缓冲区
fn take_lines(buf: &mut Vec<u8>) -> Vec<String> {
    let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else {
        return vec![];
    };
    let rest = buf.split_off(last_nl + 1);
    let complete = std::mem::replace(buf, rest);
    String::from_utf8_lossy(&complete)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(str::to_string)
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    /// ~/.claude/projects 下的相对路径，读历史时传回来
    pub file: String,
    pub session_id: String,
    pub cwd: String,
    /// 第一条用户消息（或 summary），作为列表标题
    pub title: String,
    /// 最后修改时间，Unix 秒
    pub mtime: u64,
}

/// 列出云端最近的 Claude Code 会话。每个 jsonl 取两部分：
/// - 开头 24KB里第一条带 cwd 的行和前 5 条用户行：解析 cwd 和第一条用户消息
///   （在云端就筛掉大块元数据，输出从几百 KB 降到几十 KB，再 gzip）；
/// - 行首锚定 grep 出的标题记录（custom-title / ai-title / summary / last-prompt）。
///   新版会话开头是一串元数据和几十 KB 的大行，第一条用户消息往往不在开头，标题记录才可靠。
/// 目录名以 - 开头（如 -home-ubuntu-xxx），ls / stat / head 都要加 --，否则会被当成选项。
///
/// dir 有值时只读这个工作目录的会话：Claude Code 把每个目录的会话放在 ~/.claude/projects/<编码后的绝对路径>，
/// 编码规则是把非字母数字字符都换成 -。路径先用 pwd -P 解析（claude 看到的是解开符号链接后的真实路径）。
/// dir 为 None 时扫全部目录最近的 150 个。
pub async fn list_sessions(conn: &Arc<Conn>, dir: Option<&str>) -> Result<Vec<SessionInfo>> {
    let pick = match dir {
        Some(d) => format!(
            "d=$(cd {} 2>/dev/null && pwd -P) || exit 0; cd ~/.claude/projects 2>/dev/null || exit 0; \
             p=$(printf %s \"$d\" | sed 's/[^a-zA-Z0-9]/-/g'); ls -t -- \"$p\"/*.jsonl 2>/dev/null | head -n 150",
            cd_target(d)
        ),
        None => "cd ~/.claude/projects 2>/dev/null || exit 0; ls -t -- */*.jsonl 2>/dev/null | head -n 150".to_string(),
    };
    let script = format!(
        "{pick} | while IFS= read -r f; do \
          printf '\\036%s\\t%s\\n' \"$f\" \"$(stat -c %Y -- \"$f\")\"; \
          head -c 24000 -- \"$f\" | grep -a -m 1 '\"cwd\":'; head -c 24000 -- \"$f\" | grep -a -m 5 '\"type\":\"user\"'; echo; \
          grep -h '^{{\"type\":\"\\(custom-title\\|ai-title\\|summary\\|last-prompt\\)\"' -- \"$f\" | tail -n 8; \
        done | gzip -1"
    );
    let out = conn.exec(&format!("bash -c {}", shell_quote(&script)), None).await?;
    let mut raw = Vec::new();
    // 目录不存在时脚本提前 exit 0，没有输出
    if !out.stdout.is_empty() {
        std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&out.stdout[..]), &mut raw).context("解压会话列表失败")?;
    }
    let text = String::from_utf8_lossy(&raw);
    let mut sessions = Vec::new();
    for record in text.split('\x1e').filter(|r| !r.is_empty()) {
        let Some((head, body)) = record.split_once('\n') else { continue };
        let Some((file, mtime)) = head.split_once('\t') else { continue };
        let session_id = file.rsplit('/').next().unwrap_or(file).trim_end_matches(".jsonl").to_string();
        let (mut cwd, mut first_user) = (String::new(), String::new());
        let (mut custom, mut ai, mut summary, mut last_prompt) = (String::new(), String::new(), String::new(), String::new());
        for line in body.lines() {
            let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
            if cwd.is_empty() {
                if let Some(c) = v["cwd"].as_str() {
                    cwd = c.to_string();
                }
            }
            let field = |key: &str| v[key].as_str().unwrap_or_default().trim().to_string();
            // 标题记录可能出现多次（重命名、重新生成），取最后一条非空的
            match v["type"].as_str() {
                Some("custom-title") if !field("customTitle").is_empty() => custom = field("customTitle"),
                Some("ai-title") if !field("aiTitle").is_empty() => ai = field("aiTitle"),
                Some("summary") if !field("summary").is_empty() => summary = field("summary"),
                Some("last-prompt") if !field("lastPrompt").is_empty() => last_prompt = field("lastPrompt"),
                Some("user") if first_user.is_empty() && v["isMeta"] != json!(true) => {
                    first_user = readable_title(&user_text(&v["message"]["content"]));
                }
                _ => {}
            }
        }
        // 优先用户自己起的名字，其次 AI 标题、摘要、第一条消息、最后一次输入
        let title = [custom, ai, summary, first_user, last_prompt]
            .into_iter()
            .find(|t| !t.is_empty())
            .unwrap_or_default();
        // 什么都取不到的是打开就关掉的空会话（终端里的 /resume 同样不列）
        if title.is_empty() {
            continue;
        }
        sessions.push(SessionInfo {
            file: file.to_string(),
            session_id,
            cwd,
            title: title.chars().take(120).collect(),
            mtime: mtime.trim().parse().unwrap_or(0),
        });
    }
    Ok(sessions)
}

/// 最近用过的工作目录（新的在前）：取每个项目文件夹里最新会话开头的 cwd。
/// 文件夹名是有损编码（- 分不清是 / 还是 .），所以从会话内容里取真实路径
pub async fn recent_dirs(conn: &Arc<Conn>) -> Result<Vec<String>> {
    let script = "cd ~/.claude/projects 2>/dev/null || exit 0; \
        ls -td -- */ 2>/dev/null | head -n 40 | while IFS= read -r d; do \
          f=$(ls -t -- \"$d\"*.jsonl 2>/dev/null | head -n 1); \
          [ -n \"$f\" ] && head -c 24000 -- \"$f\" | grep -o '\"cwd\":\"[^\"]*\"' | head -n 1; \
        done";
    let out = conn.exec(&format!("bash -c {}", shell_quote(script)), None).await?;
    let mut dirs: Vec<String> = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        // 每行是 "cwd":"..."，包成 JSON 对象解析，顺便处理转义
        let Ok(v) = serde_json::from_str::<Value>(&format!("{{{line}}}")) else { continue };
        if let Some(cwd) = v["cwd"].as_str().filter(|c| !c.is_empty()) {
            if !dirs.iter().any(|d| d == cwd) {
                dirs.push(cwd.to_string());
            }
        }
    }
    Ok(dirs)
}

/// 斜杠命令在会话里存成 <command-name>/model</command-name>…，做标题时只留命令名
fn readable_title(text: &str) -> String {
    text.strip_prefix("<command-name>")
        .and_then(|rest| rest.split_once("</command-name>"))
        .map(|(name, _)| name.trim().to_string())
        .unwrap_or_else(|| text.to_string())
}

/// 取用户消息里的纯文本；只含 tool_result 的（工具回传）返回空
fn user_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.trim().to_string();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

/// 历史里每段工具输入/输出最多保留的字符数（卡片默认只显示前 3000 字）
const HISTORY_KEEP_CHARS: usize = 20_000;

/// 第一次读（或缓存对不上）时只取会话文件最后这么多字节，足够显示近期上下文
pub const HISTORY_TAIL: u64 = 3_000_000;
/// 没缓存时先取这么多尽快显示，完整的随后补上
pub const HISTORY_QUICK_TAIL: u64 = 1_000_000;

/// 本机缓存的一个会话：已读到云端文件的哪个字节（总在行尾），以及该位置之前 4KB 的 sha256（云端算的），
/// 下次据此确认文件前面没变、只增量拉新增的部分。会话文件只追加（继续聊、改标题、压缩都是追加新行）
#[derive(Serialize, serde::Deserialize)]
struct Cached {
    /// 缓存格式版本，对不上就当没缓存重读（行里加了 uuid 等字段）
    #[serde(default)]
    v: u32,
    offset: u64,
    check: String,
    lines: Vec<Value>,
}

const CACHE_V: u32 = 2;

fn read_cache(path: &Path) -> Option<Cached> {
    let file = std::fs::File::open(path).ok()?;
    let c: Cached = serde_json::from_reader(flate2::read::GzDecoder::new(std::io::BufReader::new(file))).ok()?;
    if c.v != CACHE_V {
        return None;
    }
    // 记一下最近用过，超出容量时按它淘汰
    let _ = std::fs::File::options().write(true).open(path).and_then(|f| f.set_modified(std::time::SystemTime::now()));
    Some(c)
}

/// 只读本机缓存（不连云端），打开会话时先拿它显示
pub fn cached_history(path: &Path) -> Option<Vec<Value>> {
    read_cache(path).map(|c| prune_branches(c.lines))
}

/// 真正由用户发出的消息（不是工具回传、附带消息、压缩摘要）
fn is_prompt(v: &Value) -> bool {
    if v["type"] != "user" || v["isMeta"] == true || v["isCompactSummary"] == true {
        return false;
    }
    let c = &v["message"]["content"];
    c.is_string() || c.as_array().is_some_and(|a| a.iter().any(|b| b["type"] != "tool_result"))
}

/// 会话文件是一棵树：撤回（--resume-session-at）后新消息从更早的节点长出来，旧的那段还留在文件里。
/// 从最后一行往上走出当前这条主干；从主干岔出去、又含有用户消息的那段就是撤回丢掉的，连同后代一起去掉。
/// 并行工具调用也会分叉，但那些岔里没有用户消息，保留。读的是文件末尾一段时主干在窗口开头断开：
/// 分叉点在窗口外、但在主干上的照常裁剪；父节点既不在窗口也不在主干上的接不上，一律保留。
/// 同时给每条用户消息标上 resumeAt（往上最近的 Claude 消息，不跨压缩边界），撤回时用。
/// link 是被瘦身掉的行留下的占位（只为接上父子关系），这里一并去掉
fn prune_branches(lines: Vec<Value>) -> Vec<Value> {
    use std::collections::{HashMap, HashSet};
    let parent_of: HashMap<&str, &str> =
        lines.iter().filter_map(|l| Some((l["uuid"].as_str()?, l["parentUuid"].as_str()?))).collect();
    let mut spine = HashSet::new();
    let mut cur = lines.iter().rev().find_map(|l| l["uuid"].as_str());
    while let Some(u) = cur {
        if !spine.insert(u) {
            break;
        }
        cur = parent_of.get(u).copied();
    }
    // 0 主干 1 从主干岔出（还没遇到用户消息） 2 丢弃；不在表里的是接不上主干的
    let mut state: HashMap<&str, u8> = HashMap::new();
    let mut assistant_of: HashMap<&str, &str> = HashMap::new();
    let mut keep = vec![true; lines.len()];
    let mut resume_at: Vec<Option<String>> = vec![None; lines.len()];
    for (i, l) in lines.iter().enumerate() {
        let Some(u) = l["uuid"].as_str() else { continue };
        let p = l["parentUuid"].as_str();
        let above = p.and_then(|p| assistant_of.get(p)).copied();
        if l["type"] == "assistant" {
            assistant_of.insert(u, u);
        } else if l["subtype"] == "compact_boundary" {
            // 撤回点不跨压缩边界：压缩后到下一条 Claude 消息之前的用户消息没有可撤回的点
            //（按压缩前的消息恢复，上下文会变回压缩前的完整记录，不是发这条消息时的样子）
        } else if let Some(a) = above {
            assistant_of.insert(u, a);
        }
        if is_prompt(l) {
            resume_at[i] = above.map(str::to_string);
        }
        let s = if spine.contains(u) {
            0
        } else {
            // 父节点是窗口外的主干节点（分叉点早于读取窗口）：没有对应的行，但在 spine 里，同样算挂在主干上
            match p.and_then(|p| state.get(p).copied().or(spine.contains(p).then_some(0))) {
                Some(2) => 2,
                Some(_) if is_prompt(l) => 2,
                Some(_) => 1,
                None => continue,
            }
        };
        state.insert(u, s);
        keep[i] = s != 2;
    }
    drop((state, assistant_of, spine, parent_of));
    lines
        .into_iter()
        .zip(keep.into_iter().zip(resume_at))
        .filter(|(l, (k, _))| *k && l["type"] != "link")
        .map(|(mut l, (_, at))| {
            if let Some(at) = at {
                l["resumeAt"] = json!(at);
            }
            l
        })
        .collect()
}

fn write_cache(path: &Path, c: &Cached) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    let mut gz = flate2::write::GzEncoder::new(std::io::BufWriter::new(std::fs::File::create(&tmp)?), flate2::Compression::fast());
    serde_json::to_writer(&mut gz, c)?;
    std::io::Write::flush(&mut gz.finish()?)?;
    std::fs::rename(tmp, path)?;
    Ok(())
}

/// 只更新修改时间：cache_prune 按它认最近打开过的
fn touch(path: &Path) -> std::io::Result<()> {
    std::fs::File::options().write(true).open(path)?.set_modified(std::time::SystemTime::now())
}

/// 读取某个会话的历史，返回瘦身后的用户/Claude 消息行。cache 为本机缓存文件和发起时的 cache_epoch：
/// - 缓存对得上（文件没变小、读到位置前 4KB 的哈希一致）就只拉新增部分，老会话等于直接读本地；
/// - 否则（没缓存、文件被重建）取瘦身后的最后 tail 字节重来。
/// 云端只交到最后一个完整行为止（正在写的半行留到下次），先滤掉界面用不上的大块内部记录、
/// 工具结果里的图片数据（截图一张上百 KB，不滤的话几张就把读取窗口挤满，更早的对话读不到）和思考签名，再 gzip 传输。
/// 你自己发的图片不滤（历史里要显示）。有 perl 用 perl（11MB 约 0.06 秒），没有退回 sed（约 1 秒）。
/// 输出第一行是「模式 读到的位置 该位置的校验」，后面是 gzip 数据
pub async fn history(conn: &Arc<Conn>, file: &str, cache: Option<(&Path, u64)>, tail: u64) -> Result<Vec<Value>> {
    ensure!(!file.contains("..") && file.ends_with(".jsonl"), "非法的会话文件");
    let cached = cache.and_then(|(p, _)| read_cache(p)).filter(|c| c.check.len() == 64 && c.check.chars().all(|ch| ch.is_ascii_hexdigit()));
    let (off, check) = cached.as_ref().map_or((0, String::new()), |c| (c.offset, c.check.clone()));
    let script = r#"
f=~/.claude/projects/__FILE__
[ -r "$f" ] || { echo 会话文件不存在 >&2; exit 1; }
size=$(stat -c %s -- "$f")
win() { w=$(( $1 < 4096 ? $1 : 4096 )); tail -c +$(( $1 - w + 1 )) -- "$f" | head -c $w | sha256sum | cut -c1-64; }
off=__OFF__
slim() {
  grep -av '^{"type":"\(api-request-blob\|api-request\|file-history-snapshot\)"' | if command -v perl >/dev/null 2>&1; then
    perl -pe 's/"signature":"[A-Za-z0-9+\/=]{200,}"/"signature":""/g; s/"(data|base64)":"[A-Za-z0-9+\/=]{200,}"/"$1":""/g if /"tool_use_id":"/'
  else
    LC_ALL=C sed -E 's/"signature":"[A-Za-z0-9+\/=]{200,}"/"signature":""/g; /"tool_use_id":"/s/"(data|base64)":"[A-Za-z0-9+\/=]{200,}"/"\1":""/g'
  fi
}
# 增量只拉新增部分；全量从头瘦身后再取最后 __TAIL__ 字节（窗口按瘦身后的大小算，截图不再挤掉更早的对话）
if [ $off -gt 0 ] && [ $size -ge $off ] && [ "$(win $off)" = "__CHECK__" ]; then
  mode=inc; start=$off
else
  mode=full; start=0
fi
end=$size
if [ $end -gt $start ] && [ "$(tail -c +$end -- "$f" | head -c 1 | od -An -tx1 | tr -d ' \n')" != 0a ]; then
  end=$(( end - $(tail -c +$(( start + 1 )) -- "$f" | head -c $(( end - start )) | tail -n 1 | wc -c) ))
fi
printf '%s %s %s\n' $mode $end "$(win $end)"
if [ $mode = inc ]; then
  tail -c +$(( start + 1 )) -- "$f" | head -c $(( end - start )) | slim
else
  head -c $end -- "$f" | slim | tail -c __TAIL__
fi | gzip -1
"#
    .replace("__FILE__", &shell_quote(file))
    .replace("__OFF__", &off.to_string())
    .replace("__CHECK__", &check)
    .replace("__TAIL__", &tail.to_string());
    let out = conn.exec(&format!("bash -c {}", shell_quote(&script)), None).await?;
    ensure!(out.code == 0, "读取会话失败：{}", String::from_utf8_lossy(&out.stderr).trim());
    let nl = out.stdout.iter().position(|&b| b == b'\n').context("读取会话失败：云端输出格式不对")?;
    let head = String::from_utf8_lossy(&out.stdout[..nl]).to_string();
    let mut parts = head.split(' ');
    let (mode, end, new_check) = (parts.next().unwrap_or(""), parts.next().and_then(|s| s.parse::<u64>().ok()), parts.next().unwrap_or(""));
    let end = end.context("读取会话失败：云端输出格式不对")?;
    let mut raw = Vec::new();
    std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&out.stdout[nl + 1..]), &mut raw).context("解压会话历史失败")?;
    let text = String::from_utf8_lossy(&raw);
    // 从文件中间开始读时第一行是半行，解析失败的行直接跳过
    let fresh = text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter_map(slim_line);
    // 没有新增：缓存内容不变，不用整份重新压缩写一遍
    let unchanged = mode == "inc" && end == off;
    let lines: Vec<Value> = match (mode, cached) {
        ("inc", Some(c)) => c.lines.into_iter().chain(fresh).collect(),
        _ => fresh.collect(),
    };
    let c = Cached { v: CACHE_V, offset: end, check: new_check.to_string(), lines };
    if let Some((path, epoch)) = cache {
        store_cache(path, epoch, &c, unchanged);
    }
    Ok(prune_branches(c.lines))
}

/// 缓存清过几次。写缓存和清空都要拿着这把锁：清空之前就发出的读取，读完不能把旧内容又写回来
static CACHE_EPOCH: std::sync::Mutex<u64> = std::sync::Mutex::new(0);

/// 开始读历史时记下，写缓存时核对
pub fn cache_epoch() -> u64 {
    *CACHE_EPOCH.lock().unwrap()
}

fn store_cache(path: &Path, epoch: u64, c: &Cached, unchanged: bool) {
    let now = CACHE_EPOCH.lock().unwrap();
    if *now != epoch || (unchanged && touch(path).is_ok()) {
        return;
    }
    // 写缓存失败（磁盘满、目录没权限）不影响这次显示
    if let Err(e) = write_cache(path, c) {
        log::warn!("写会话缓存失败 {}: {e:#}", path.display());
    }
}

/// 会话从云端删掉了：它的本机缓存一起删，正在读的也不再写回来
pub fn cache_forget(path: &Path) {
    let mut epoch = CACHE_EPOCH.lock().unwrap();
    *epoch += 1;
    let _ = std::fs::remove_file(path);
}

/// 会话缓存的容量上限，超出时按最久没打开的先删
const CACHE_CAP: u64 = 500 * 1024 * 1024;

fn safe_segment(s: &str) -> String {
    s.chars().map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' }).collect()
}

/// 会话缓存文件：<缓存目录>/<主机 id>/<会话文件路径>.json.gz（路径里的 / 换成 __）
pub fn cache_path(root: &Path, host_id: &str, file: &str) -> PathBuf {
    root.join(safe_segment(host_id)).join(format!("{}.json.gz", safe_segment(&file.replace('/', "__"))))
}

/// 用户另选的目录里可能有别的东西：缓存只放进这个专属子目录，统计、清理都不出它
const CACHE_SUBDIR: &str = "cc-remote-station-cache";

/// 用户选的目录 → 实际缓存目录（选的就是专属子目录时不再套一层）
pub fn cache_root_in(dir: &Path) -> PathBuf {
    if dir.file_name().is_some_and(|n| n == CACHE_SUBDIR) { dir.into() } else { dir.join(CACHE_SUBDIR) }
}

/// 是不是 cache_path 起的名字：<项目>__<会话 id>.jsonl.json.gz
fn is_cache_name(name: &str) -> bool {
    name.strip_suffix(".jsonl.json.gz").and_then(|n| n.rsplit_once("__")).is_some_and(|(_, id)| uuid::Uuid::try_parse(id).is_ok())
}

/// 缓存目录里本应用写的文件（主机子目录下、名字对得上的）：路径、大小、最近使用时间。第二项：有读不了的目录或文件，结果不全
fn cache_files(root: &Path) -> (Vec<(PathBuf, u64, std::time::SystemTime)>, bool) {
    let mut out = Vec::new();
    let mut unreadable = false;
    let mut list = |dir: &Path| match std::fs::read_dir(dir) {
        Ok(d) => d.filter_map(|e| e.inspect_err(|_| unreadable = true).ok()).collect(),
        // 还没缓存过、刚被删掉的不算读不了
        Err(e) => {
            unreadable |= e.kind() != std::io::ErrorKind::NotFound;
            vec![]
        }
    };
    let hosts: Vec<std::fs::DirEntry> = list(root);
    let files: Vec<_> = hosts.iter().filter(|h| h.path().is_dir()).flat_map(|h| list(&h.path())).collect();
    for f in files.iter().filter(|f| is_cache_name(&f.file_name().to_string_lossy())) {
        match f.metadata() {
            Ok(m) => out.push((f.path(), m.len(), m.modified().unwrap_or(std::time::UNIX_EPOCH))),
            Err(e) => unreadable |= e.kind() != std::io::ErrorKind::NotFound,
        }
    }
    (out, unreadable)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheInfo {
    pub dir: String,
    pub default_dir: String,
    pub bytes: u64,
    pub sessions: usize,
    /// 有读不了的目录或文件，上面的数字不全
    pub unreadable: bool,
}

pub fn cache_info(root: &Path, default_root: &Path) -> CacheInfo {
    let (files, unreadable) = cache_files(root);
    CacheInfo {
        dir: root.display().to_string(),
        default_dir: default_root.display().to_string(),
        bytes: files.iter().map(|f| f.1).sum(),
        sessions: files.len(),
        unreadable,
    }
}

/// 超出容量就从最久没打开的删起
pub fn cache_prune(root: &Path) {
    let mut files = cache_files(root).0;
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    if total <= CACHE_CAP {
        return;
    }
    files.sort_by_key(|f| f.2);
    for (p, len, _) in files {
        if total <= CACHE_CAP * 9 / 10 {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            total -= len;
        }
    }
}

/// 清空缓存：只删本应用写的缓存文件和随之变空的主机子目录。删不掉的留着，调用方再统计一次就知道还剩几个
pub fn cache_clear(root: &Path) {
    let mut epoch = CACHE_EPOCH.lock().unwrap();
    *epoch += 1;
    for (p, _, _) in cache_files(root).0 {
        let _ = std::fs::remove_file(&p);
        if let Some(dir) = p.parent() {
            let _ = std::fs::remove_dir(dir); // 非空时失败，正好不删
        }
    }
}

/// 只留前端 fromHistory 用到的字段；工具输入/输出截短，工具结果里的图片只留占位。
/// CLI 塞进对话的附带消息只留技能说明（带 sourceToolUseID，界面挂到对应的 Skill 卡片上）
/// 每行带上 uuid 和父节点（压缩点之后父节点为空，接 logicalParentUuid），去掉的行留一个 link 占位接上父子关系，
/// 供 prune_branches 去掉撤回丢掉的分支
fn slim_line(v: Value) -> Option<Value> {
    if v["isSidechain"] == true {
        return None;
    }
    slim(v)
}

/// 读某次 Agent 调用的子代理对话。CLI 把子代理存在 <会话文件去掉 .jsonl>/subagents/agent-<id>.jsonl，
/// 同名 .meta.json 里的 toolUseId 对应主对话里的工具调用（2.1.x 实测）。找不到返回空
pub async fn subagent(conn: &Arc<Conn>, file: &str, tool_use_id: &str) -> Result<Vec<Value>> {
    ensure!(!file.contains("..") && file.ends_with(".jsonl"), "非法的会话文件");
    ensure!(
        !tool_use_id.is_empty() && tool_use_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'),
        "非法的工具调用 id"
    );
    // 以 {"type": 开头的都是内部记录（api-request-blob 等，占一半以上体积），先在云端滤掉
    let script = r#"
d=~/.claude/projects/__DIR__/subagents
m=$(grep -lF -- '"toolUseId":"__ID__"' "$d"/*.meta.json 2>/dev/null | head -n 1)
[ -n "$m" ] || exit 0
grep -av '^{"type":"' -- "${m%.meta.json}.jsonl" | gzip -1
"#
    .replace("__DIR__", &shell_quote(file.trim_end_matches(".jsonl")))
    .replace("__ID__", tool_use_id);
    let out = conn.exec(&format!("bash -c {}", shell_quote(&script)), None).await?;
    ensure!(out.code == 0, "读取子代理记录失败：{}", String::from_utf8_lossy(&out.stderr).trim());
    if out.stdout.is_empty() {
        return Ok(vec![]);
    }
    let mut raw = Vec::new();
    std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&out.stdout[..]), &mut raw).context("解压子代理记录失败")?;
    Ok(String::from_utf8_lossy(&raw)
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(slim)
        .filter(|v| matches!(v["type"].as_str(), Some("user" | "assistant")))
        .collect())
}

fn slim(mut v: Value) -> Option<Value> {
    let uuid = v["uuid"].take();
    let parent = if v["parentUuid"].is_string() { v["parentUuid"].take() } else { v["logicalParentUuid"].take() };
    let link = |uuid: Value, parent: Value| uuid.is_string().then(|| json!({ "type": "link", "uuid": uuid, "parentUuid": parent }));
    let skill = v["isMeta"] == true && v["type"] == "user" && v["sourceToolUseID"].is_string();
    if v["isMeta"] == true && !skill {
        return link(uuid, parent);
    }
    // 压缩点：界面在这里插一条「上下文已压缩」
    if v["type"] == "system" && v["subtype"] == "compact_boundary" {
        return Some(json!({ "type": "system", "subtype": "compact_boundary", "timestamp": v["timestamp"].take(), "preTokens": v["compactMetadata"]["preTokens"].take(), "uuid": uuid, "parentUuid": parent }));
    }
    // 排队消息：进行中插的话，和后台任务（子代理）的结束通知
    if v["type"] == "attachment" && v["attachment"]["type"] == "queued_command" {
        let mut prompt = v["attachment"]["prompt"].take();
        if let Value::String(s) = &mut prompt {
            clip(s);
        }
        return Some(json!({ "type": "attachment", "timestamp": v["timestamp"].take(), "attachment": { "type": "queued_command", "prompt": prompt }, "uuid": uuid, "parentUuid": parent }));
    }
    if !matches!(v["type"].as_str(), Some("user" | "assistant")) {
        return link(uuid, parent);
    }
    if let Some(content) = v.pointer_mut("/message/content").and_then(Value::as_array_mut) {
        for b in content {
            match b["type"].as_str() {
                Some("tool_result") => match &mut b["content"] {
                    Value::String(s) => clip(s),
                    Value::Array(parts) => {
                        for p in parts {
                            if p["type"] == "image" {
                                *p = json!({ "type": "image" });
                            } else if let Some(Value::String(s)) = p.get_mut("text") {
                                clip(s);
                            }
                        }
                    }
                    _ => {}
                },
                Some("tool_use") => {
                    if let Some(Value::Object(input)) = b.get_mut("input") {
                        input.values_mut().for_each(|x| if let Value::String(s) = x { clip(s) });
                    }
                }
                Some("text") if skill => {
                    if let Some(Value::String(s)) = b.get_mut("text") {
                        clip(s);
                    }
                }
                _ => {}
            }
        }
    }
    Some(json!({
        "type": v["type"].take(),
        "timestamp": v["timestamp"].take(),
        "message": v["message"].take(),
        "isCompactSummary": v["isCompactSummary"].take(),
        "isMeta": v["isMeta"].take(),
        "sourceToolUseID": v["sourceToolUseID"].take(),
        // 子代理结果的统计（工具调用数、用时、token），Agent 卡片上显示
        "toolUseResult": agent_stats(&v["toolUseResult"]),
        "uuid": uuid,
        "parentUuid": parent,
    }))
}

fn agent_stats(r: &Value) -> Value {
    if !r["totalToolUseCount"].is_number() {
        return Value::Null;
    }
    json!({ "totalToolUseCount": r["totalToolUseCount"], "totalDurationMs": r["totalDurationMs"], "totalTokens": r["totalTokens"] })
}

fn clip(s: &mut String) {
    if let Some((cut, _)) = s.char_indices().nth(HISTORY_KEEP_CHARS) {
        let kb = s.len() / 1024;
        s.truncate(cut);
        s.push_str(&format!("\n…（历史记录已截断，原文共 {kb} KB）"));
    }
}

/// 删除云端会话文件（~/.claude/projects 下的某个 jsonl）
pub async fn delete_session(conn: &Arc<Conn>, file: &str) -> Result<()> {
    ensure!(!file.contains("..") && file.ends_with(".jsonl"), "非法的会话文件");
    let out = conn.exec(&format!("rm -f ~/.claude/projects/{}", shell_quote(file)), None).await?;
    ensure!(out.code == 0, "删除失败：{}", String::from_utf8_lossy(&out.stderr).trim());
    Ok(())
}

/// 列出工作目录下的文件（给 @ 引用补全用）；git 仓库用 git ls-files，否则 find。
/// 按 NUL 分隔取原始文件名：git 按行输出时会把中文、引号转义成 "\344\270..."。名字里的换行换成 \1，这种文件不列
/// 管道默认只看最后一段的退出码，这里交出的是 git / find 自己的；141 是列够 20000 个后 head 主动停的，算成功
fn list_files_script(cwd: &str) -> String {
    format!(
        "cd {} || exit 1; \
         if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then git ls-files -z; \
         else LC_ALL=C find . -type f -not -path '*/.*' -not -path '*/node_modules/*' -print0; fi \
         | tr '\\n\\0' '\\001\\n' | sed 's|^\\./||' | head -n 20000; \
         s=${{PIPESTATUS[0]}}; [ $s = 141 ] || exit $s",
        cd_target(cwd)
    )
}

/// 列文件算不算成功。find 遇到没权限进的子目录、列的途中刚被删的文件也返回 1，其余的都列出来了，照常用。
/// 只认工作目录下面的（./ 开头，各版本 find 的引号不一样）：工作目录自己读不了时报的是 '.'，算失败
fn files_listed(code: u32, stderr: &str) -> bool {
    let harmless = |l: &str| {
        l.strip_prefix("find: ").is_some_and(|p| p.trim_start_matches(['\'', '`', '‘']).starts_with("./"))
            && (l.ends_with(": Permission denied") || l.ends_with(": No such file or directory"))
    };
    code == 0 || (code == 1 && !stderr.trim().is_empty() && stderr.trim().lines().all(harmless))
}

pub async fn list_files(conn: &Arc<Conn>, cwd: &str) -> Result<Vec<String>> {
    let out = conn.exec(&format!("bash -c {}", shell_quote(&list_files_script(cwd))), None).await?;
    let err = String::from_utf8_lossy(&out.stderr);
    ensure!(files_listed(out.code, &err), "列出文件失败：{}", err.trim());
    Ok(String::from_utf8_lossy(&out.stdout).lines().filter(|l| !l.contains('\u{1}')).map(str::to_string).collect())
}

/// 云端的一个技能文件：来源（user / synced / project / plugin）、名字（插件的带「插件名:」前缀）、SKILL.md 路径
#[derive(Serialize)]
pub struct SkillFile {
    pub source: String,
    pub name: String,
    pub path: String,
}

/// 扫描技能目录：个人 ~/.claude/skills、云端同步的 skills/synced、工作目录及上级（到家目录为止）的 .claude/skills、
/// 已安装插件的 skills。名字取 SKILL.md 头部的 name，没有就用目录名。说明不在这里取，用 CLI 解析好的。
/// 头部只认第一行 `---` 到下一个 `---` 之间（不限行数，正文里的 name: 不算）；值去掉两端引号，不带引号的去掉行尾 ` #` 注释
const SKILLS_SCRIPT: &str = r#"
emit() { n=$(awk -v "sq='" '{ sub(/\r$/, "") } NR == 1 { if ($0 != "---") exit; next } $0 == "---" { exit } /^name:/ { v = $0; sub(/^name:[[:space:]]*/, "", v); q = substr(v, 1, 1); if (q == "\"" || q == sq) { v = substr(v, 2); i = index(v, q); if (i) v = substr(v, 1, i - 1) } else { sub(/[[:space:]]+#.*$/, "", v); sub(/[[:space:]]+$/, "", v) } print v; exit }' "$2"); [ -n "$n" ] || n=$(basename "$(dirname "$2")"); printf '%s\t%s%s\t%s\n' "$1" "$3" "$n" "$2"; }
for f in ~/.claude/skills/*/SKILL.md; do [ -f "$f" ] && emit user "$f" ""; done
for f in ~/.claude/skills/synced/*/*/SKILL.md; do [ -f "$f" ] && emit synced "$f" ""; done
p=$(cd __CWD__ 2>/dev/null && pwd)
while [ -n "$p" ] && [ "$p" != "$HOME" ] && [ "$p" != / ]; do
  for f in "$p"/.claude/skills/*/SKILL.md; do [ -f "$f" ] && emit project "$f" ""; done
  p=$(dirname "$p")
done
grep -o '"installPath": *"[^"]*"' ~/.claude/plugins/installed_plugins.json 2>/dev/null | sed 's/.*"\([^"]*\)"$/\1/' | while read -r d; do
  pl=$(basename "$(dirname "$d")")
  for f in "$d"/skills/*/SKILL.md; do [ -f "$f" ] && emit plugin "$f" "$pl:"; done
done
true
"#;

pub async fn list_skills(conn: &Arc<Conn>, cwd: &str) -> Result<Vec<SkillFile>> {
    let script = SKILLS_SCRIPT.replace("__CWD__", &cd_target(cwd));
    let out = conn.exec(&format!("bash -c {}", shell_quote(&script)), None).await?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut it = l.splitn(3, '\t');
            Some(SkillFile { source: it.next()?.into(), name: it.next()?.into(), path: it.next()?.into() })
        })
        .collect())
}

/// cd 的目标：只展开开头的 ~，其余原样加引号。不用 eval——目录可能来自云端会话记录，不能当命令执行
pub fn cd_target(cwd: &str) -> String {
    match cwd.strip_prefix('~') {
        Some(rest) => format!("\"$HOME\"{}", shell_quote(rest)),
        None => shell_quote(cwd),
    }
}

pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// 仅供 lib.rs 取连接时使用的小工具：按 chat id 拿到写入端
pub fn send(state: &AppState, id: &str, line: String) -> Result<()> {
    let chats = state.chats.lock().unwrap();
    let chat = chats.get(id).context("对话进程已结束")?;
    chat.tx.as_ref().context("对话进程已结束")?.send(line).ok().context("对话进程已结束")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(t: &str, uuid: &str, parent: Option<&str>, content: Value) -> Value {
        json!({ "type": t, "uuid": uuid, "parentUuid": parent, "message": { "content": content } })
    }

    fn ids(lines: &[Value]) -> Vec<&str> {
        lines.iter().map(|l| l["uuid"].as_str().unwrap()).collect()
    }

    #[test]
    fn prune_drops_rewound_branch_keeps_parallel_tools() {
        let tr = |id: &str| json!([{ "type": "tool_result", "tool_use_id": id, "content": "ok" }]);
        let raw = vec![
            line("user", "u1", None, json!("first")),
            line("assistant", "a1", Some("u1"), json!([{ "type": "tool_use", "id": "t1" }])),
            line("assistant", "a2", Some("a1"), json!([{ "type": "tool_use", "id": "t2" }])),
            // 并行工具：两条结果是兄弟
            line("user", "r1", Some("a1"), tr("t1")),
            line("user", "r2", Some("a2"), tr("t2")),
            line("assistant", "a3", Some("r2"), json!([{ "type": "text", "text": "done" }])),
            json!({ "type": "link", "uuid": "s1", "parentUuid": "a3" }),
            // 被撤回的一段：从 a3 下的系统行接出去
            line("user", "u2", Some("s1"), json!("second")),
            line("assistant", "a4", Some("u2"), json!([{ "type": "text", "text": "old" }])),
            // 撤回后重发
            line("user", "u3", Some("a3"), json!("second again")),
            line("assistant", "a5", Some("u3"), json!([{ "type": "text", "text": "new" }])),
        ];
        let out = prune_branches(raw.into_iter().filter_map(|l| if l["type"] == "link" { Some(l) } else { slim_line(l) }).collect());
        assert_eq!(ids(&out), ["u1", "a1", "a2", "r1", "r2", "a3", "u3", "a5"]);
        assert_eq!(out[6]["resumeAt"], "a3");
        assert!(out[0]["resumeAt"].is_null());
    }

    #[test]
    fn prune_fork_before_window() {
        // 分叉点 a0 在窗口之外：u2/a4 是撤回丢掉的分支，u3/a5 是撤回后重发
        let raw = vec![
            line("user", "u2", Some("a0"), json!("second")),
            line("assistant", "a4", Some("u2"), json!([{ "type": "text", "text": "old" }])),
            line("user", "u3", Some("a0"), json!("second again")),
            line("assistant", "a5", Some("u3"), json!([{ "type": "text", "text": "new" }])),
        ];
        assert_eq!(ids(&prune_branches(raw)), ["u3", "a5"]);
        // 窗口从旧分支中间开始（u2 不在窗口里）：a4 的父节点既不在窗口也不在主干上，接不上，保留
        let raw = vec![
            line("assistant", "a4", Some("u2"), json!([{ "type": "text", "text": "old" }])),
            line("user", "u3", Some("a0"), json!("second again")),
            line("assistant", "a5", Some("u3"), json!([{ "type": "text", "text": "new" }])),
        ];
        assert_eq!(ids(&prune_branches(raw)), ["a4", "u3", "a5"]);
    }

    #[test]
    fn resume_at_not_across_compact() {
        // 压缩：边界行 parentUuid 为空、logicalParentUuid 接压缩前最后一条 Claude 消息；摘要挂在边界下
        let raw: Vec<Value> = vec![
            line("user", "u1", None, json!("first")),
            line("assistant", "a1", Some("u1"), json!([{ "type": "text", "text": "x" }])),
            json!({ "type": "system", "subtype": "compact_boundary", "uuid": "b1", "parentUuid": null, "logicalParentUuid": "a1", "compactMetadata": { "preTokens": 1 } }),
            json!({ "type": "user", "uuid": "s1", "parentUuid": "b1", "isCompactSummary": true, "message": { "content": "This session is being continued" } }),
            line("user", "u2", Some("s1"), json!("after compact")),
            line("assistant", "a2", Some("u2"), json!([{ "type": "text", "text": "y" }])),
            line("user", "u3", Some("a2"), json!("second after compact")),
        ];
        let out = prune_branches(raw.into_iter().filter_map(slim_line).collect());
        let at = |id: &str| out.iter().find(|l| l["uuid"] == id).unwrap()["resumeAt"].clone();
        assert!(at("u1").is_null());
        // 压缩后第一条：没有不跨边界的撤回点
        assert!(at("u2").is_null());
        // 压缩后第二条：撤回到压缩后的 a2
        assert_eq!(at("u3"), "a2");
        // 压缩前后都在主干上，一条不丢
        assert_eq!(ids(&out), ["u1", "a1", "b1", "s1", "u2", "a2", "u3"]);
    }

    #[test]
    fn files_listed_by_producer_status() {
        assert!(files_listed(0, ""));
        assert!(files_listed(1, "find: './a': Permission denied\nfind: './b c': No such file or directory\n"));
        assert!(files_listed(1, "find: ./a: Permission denied\n"));
        assert!(!files_listed(1, "find: '.': Permission denied\n"));
        assert!(!files_listed(1, "find: .: Permission denied\n"));
        assert!(!files_listed(1, "find: './a': Permission denied\nfind: '.': Permission denied\n"));
        assert!(!files_listed(1, ""));
        assert!(!files_listed(1, "find: './a': Permission denied\nfind: './d': Input/output error\n"));
        assert!(!files_listed(1, "bash: line 1: cd: /gone: No such file or directory\n"));
        assert!(!files_listed(128, "fatal: index file corrupt\n"));
    }

    #[test]
    fn touch_only_changes_mtime() {
        let f = std::env::temp_dir().join(format!("ccws-touch-{}", uuid::Uuid::new_v4()));
        assert!(touch(&f).is_err() && !f.exists());
        std::fs::write(&f, "x").unwrap();
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(9999);
        std::fs::File::options().write(true).open(&f).unwrap().set_modified(old).unwrap();
        touch(&f).unwrap();
        assert_eq!(std::fs::read(&f).unwrap(), b"x");
        assert!(f.metadata().unwrap().modified().unwrap().elapsed().unwrap().as_secs() < 60);
        std::fs::remove_file(&f).ok();
    }

    #[test]
    fn cache_only_touches_own_files() {
        let dir = std::env::temp_dir().join(format!("ccws-cache-{}", uuid::Uuid::new_v4()));
        let root = cache_root_in(&dir);
        assert_eq!(cache_root_in(&root), root);
        let own = cache_path(&root, "h1", &format!("-home-u-项目/{}.jsonl", uuid::Uuid::new_v4()));
        // 用户目录里的、专属目录里别人放的同后缀文件都不算
        let others = [dir.join("logs/a.json.gz"), dir.join("h1/x.jsonl.json.gz"), root.join("h1/backup.json.gz")];
        for f in others.iter().chain([&own]) {
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, "x").unwrap();
        }
        let info = cache_info(&root, &dir);
        assert_eq!((info.sessions, info.bytes, info.unreadable), (1, 1, false));
        let before = cache_epoch();
        cache_clear(&root);
        assert!(!own.exists() && others.iter().all(|f| f.exists()));
        assert_eq!(cache_info(&root, &dir).sessions, 0);
        // 清空之前发出的读取，有没有新增都不写回；之后发出的照常写
        let c = Cached { v: CACHE_V, offset: 1, check: String::new(), lines: vec![] };
        store_cache(&own, before, &c, true);
        store_cache(&own, before, &c, false);
        assert!(!own.exists());
        store_cache(&own, cache_epoch(), &c, true);
        assert!(own.exists());
        let before = cache_epoch();
        cache_forget(&own);
        store_cache(&own, before, &c, false);
        assert!(!own.exists());
        // 没缓存过不算读不了；路径是个文件就读不了
        assert!(!cache_info(&dir.join("none"), &dir).unreadable);
        assert!(cache_info(&others[0], &dir).unreadable);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn prune_keeps_lines_before_window() {
        // 从文件中间读：u0 的父节点不在窗口里，接不上主干的保留
        let raw = vec![
            line("user", "u0", Some("gone"), json!("old")),
            line("assistant", "a0", Some("u0"), json!([])),
            line("user", "u1", Some("a0"), json!("next")),
        ];
        assert_eq!(ids(&prune_branches(raw)), ["u0", "a0", "u1"]);
    }
}
