//! 本机命令的执行与管理：前台命令等待完成，后台命令由云端用 command_output 分段取输出。
//! 超时或停止时结束整个进程树（cmd 启动的 mvn / npm 等子进程也一起结束）。

use anyhow::{Context, Result};
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};

/// 单个任务最多保留的输出字节，超出后丢弃最早的部分
const MAX_BUFFER: usize = 8 * 1024 * 1024;
/// 最多保留的已结束任务数
const KEEP_FINISHED: usize = 20;
/// 输出没被取过的已结束任务至少保留这么久
const UNREAD_KEEP: Duration = Duration::from_secs(30 * 60);

pub struct Task {
    pub id: String,
    pub command: String,
    /// 发起的主机 id；本机其他程序直连为 None。任务只对同一来源可见（列出、取输出、停止）
    owner: Option<String>,
    started: Instant,
    /// 结束后的结果被取到了末尾（前台命令返回、command_output，见 read_from）；没取过的结果清理时多留一会
    read: AtomicBool,
    state: Mutex<TaskState>,
    /// 结束请求交给握着进程句柄的后台任务执行（见 Tasks::spawn）
    killer: tokio::sync::mpsc::UnboundedSender<KillReply>,
}

/// 结束请求：后台任务按 PID 结束进程树后把系统命令的结果回给它
type KillReply = tokio::sync::oneshot::Sender<Result<()>>;

struct TaskState {
    /// 合并的 stdout + stderr 原始字节
    output: Vec<u8>,
    /// output[0] 对应的绝对偏移（前面的已因超出上限被丢弃）
    base: usize,
    /// None 运行中；Some(退出码，被结束时为 None)
    exit: Option<Option<i32>>,
    /// 结束时刻：未读结果的保留期从这里算（长任务刚结束不会因为启动得早就被清掉）
    ended: Option<Instant>,
    /// 输出已结束、但等进程退出时出错：退出状态未知，不能当成已确认退出
    wait_err: Option<String>,
    /// 已连续交付到的位置：从不超过它的 offset 读，读到的那段才接得上，交付位置推进到 next_offset。
    /// 越界空读（offset 被钳到末尾）、拿越界回执给的位置续读都接不上，不会被当成交付了结果
    delivered: usize,
}

/// 从 offset 起读取的一段输出
pub struct Chunk {
    pub text: String,
    pub next_offset: usize,
    pub exit: Option<Option<i32>>,
    /// 请求的 offset 已被丢弃，只能从仍保留的最早位置读
    pub skipped: bool,
}

impl Task {
    /// 返回任务和结束请求的接收端（交给握着进程句柄的后台任务）
    fn new(command: &str, owner: Option<String>, started: Instant) -> (Self, tokio::sync::mpsc::UnboundedReceiver<KillReply>) {
        let (killer, kills) = tokio::sync::mpsc::unbounded_channel();
        let task = Task {
            id: uuid::Uuid::new_v4().simple().to_string()[..8].to_string(),
            command: command.to_string(),
            owner,
            started,
            read: AtomicBool::new(false),
            state: Mutex::new(TaskState { output: Vec::new(), base: 0, exit: None, ended: None, wait_err: None, delivered: 0 }),
            killer,
        };
        (task, kills)
    }

    /// 记下结束：等进程出错时退出码为 None，同时记下错误（退出状态未知）
    fn finish(&self, status: std::io::Result<Option<i32>>, at: Instant) {
        let mut st = self.state.lock().unwrap();
        match status {
            Ok(code) => st.exit = Some(code),
            Err(e) => {
                st.exit = Some(None);
                st.wait_err = Some(e.to_string());
            }
        }
        st.ended = Some(at);
    }

    /// 等进程退出时的错误：有值说明退出状态未知（输出结束了，进程是否已退出不确定）
    pub fn wait_error(&self) -> Option<String> {
        self.state.lock().unwrap().wait_err.clone()
    }

    /// 已确认退出：结束了，且拿到了进程的退出状态
    pub fn exited(&self) -> bool {
        let st = self.state.lock().unwrap();
        st.exit.is_some() && st.wait_err.is_none()
    }

    pub fn is_done(&self) -> bool {
        self.state.lock().unwrap().exit.is_some()
    }

    /// 退出状态（只查状态，不算取过输出）
    pub fn exit(&self) -> Option<Option<i32>> {
        self.state.lock().unwrap().exit
    }

    /// 只有任务结束后、全部输出都已连续交付才算取过结果（见 TaskState::delivered）：运行中的轮询（含空输出）、
    /// 越界空读都不算，没交付的结果仍按未读多留一会，不会被后来的任务挤掉
    pub fn read_from(&self, offset: usize) -> Chunk {
        let mut st = self.state.lock().unwrap();
        let from = (offset.max(st.base) - st.base).min(st.output.len());
        let start = st.base + from;
        let mut bytes = &st.output[from..];
        // 还在运行时只交到最后一个换行：半行（可能半个多字节字）留到下次，避免按 GBK 误解码成乱码
        if st.exit.is_none()
            && let Some(i) = bytes.iter().rposition(|&b| b == b'\n')
        {
            bytes = &bytes[..=i];
        }
        let next_offset = start + bytes.len();
        let text = decode_console(bytes);
        let end = st.base + st.output.len();
        // 已丢弃的部分无从交付，从保留的最早位置算起
        let reach = st.delivered.max(st.base);
        if offset <= reach {
            st.delivered = reach.max(next_offset);
        }
        if st.exit.is_some() && st.delivered == end {
            self.read.store(true, Ordering::Relaxed);
        }
        Chunk { text, next_offset, exit: st.exit, skipped: st.base > offset }
    }

    pub fn elapsed_secs(&self) -> u64 {
        self.started.elapsed().as_secs()
    }

    /// 等到任务结束、出现 offset 之后的新输出（only_done=false 时）或超时
    pub async fn wait(&self, offset: usize, timeout: Duration, only_done: bool) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            {
                let st = self.state.lock().unwrap();
                if st.exit.is_some() || (!only_done && st.base + st.output.len() > offset) {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// 等到 offset 之后的某一整行匹配 re，或任务结束、超时；返回是否匹配到
    pub async fn wait_match(&self, offset: usize, timeout: Duration, re: &regex::Regex) -> bool {
        let deadline = Instant::now() + timeout;
        let mut scanned = offset;
        loop {
            let done = {
                let st = self.state.lock().unwrap();
                let start = scanned.max(st.base);
                let bytes = &st.output[(start - st.base).min(st.output.len())..];
                // 任务结束时最后半行也算；否则只看完整的行
                let upto = if st.exit.is_some() { Some(bytes.len()) } else { bytes.iter().rposition(|&b| b == b'\n').map(|i| i + 1) };
                if let Some(n) = upto {
                    if decode_console(&bytes[..n]).lines().any(|l| re.is_match(l)) {
                        return true;
                    }
                    scanned = start + n;
                }
                st.exit.is_some()
            };
            if done || Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// 请求结束整个进程树。返回的是系统命令的结果，不代表已经退出：要不要等、退没退由调用方看 exited。
    /// 结束交给握着进程句柄的后台任务做，和它等进程退出在同一个任务里轮流进行：执行时一定还没回收
    /// （Windows 句柄没关就不回收 PID，Unix 没 wait 就不回收），号码一定属于原进程。
    /// 后台已回收进程（收尾结束、接收端关了，或请求排在回收之后没被处理）就不再结束，直接返回
    pub async fn kill(&self) -> Result<()> {
        if let Some(e) = self.wait_error() {
            anyhow::bail!("原进程句柄已失效（等它退出时出错：{e}），为免误伤复用同一 PID 的其他进程，不再按 PID 结束");
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        if self.killer.send(tx).is_err() {
            return Ok(());
        }
        rx.await.unwrap_or(Ok(()))
    }
}

#[derive(Default)]
pub struct Tasks {
    map: Mutex<HashMap<String, Arc<Task>>>,
}

impl Tasks {
    /// 启动命令并登记，输出在后台持续收集。owner：发起的主机 id（本机程序为 None）
    pub fn spawn(&self, command: &str, cwd: &Path, english: bool, mask_env: bool, owner: Option<String>) -> Result<Arc<Task>> {
        let mut cmd = shell_command(command, english);
        child_env(&mut cmd, english, mask_env);
        cmd.current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().context("启动命令失败")?;
        let pid = child.id();
        let (task, mut kills) = Task::new(command, owner, Instant::now());
        let task = Arc::new(task);
        let stdout = child.stdout.take().context("无法读取输出")?;
        let stderr = child.stderr.take().context("无法读取输出")?;
        let t = task.clone();
        tokio::spawn(async move {
            // 先收完输出再等退出；结束请求随时插进来。biased：输出、退出优先，等到退出就不再处理排在后面的结束请求。
            // 结束请求的分支只在 wait 这一轮返回 Pending（还没回收）时才会执行，这时按 PID 结束的一定是原进程
            let mut pumps = std::pin::pin!(async { tokio::join!(pump(stdout, &t), pump(stderr, &t)) });
            let mut pumped = false;
            let status = loop {
                tokio::select! {
                    biased;
                    _ = &mut pumps, if !pumped => pumped = true,
                    s = child.wait(), if pumped => break s.map(|s| s.code()),
                    Some(reply) = kills.recv() => {
                        let _ = reply.send(pid.map_or(Ok(()), kill_tree));
                    }
                }
            };
            drop(kills);
            t.finish(status, Instant::now());
        });
        self.register(task.clone());
        Ok(task)
    }

    /// 只给发起它的来源：别的主机（或本机程序）拿 id 来查也当不存在
    pub fn get(&self, id: &str, owner: Option<&str>) -> Option<Arc<Task>> {
        self.map.lock().unwrap().get(id).filter(|t| t.owner.as_deref() == owner).cloned()
    }

    pub fn list(&self, owner: Option<&str>) -> Vec<Arc<Task>> {
        let mut list: Vec<_> = self.map.lock().unwrap().values().filter(|t| t.owner.as_deref() == owner).cloned().collect();
        list.sort_by_key(|t| std::cmp::Reverse(t.started));
        list
    }

    /// 登记新任务，并把已结束的旧任务裁剪到 KEEP_FINISHED 个。
    /// 结果还没被取过的（如自动转后台后云端还没来取）结束后至少留 UNREAD_KEEP，不被一串前台小命令挤掉
    fn register(&self, task: Arc<Task>) {
        let mut map = self.map.lock().unwrap();
        map.insert(task.id.clone(), task);
        let mut finished: Vec<_> = map
            .values()
            .filter_map(|t| {
                let ended = t.state.lock().unwrap().ended?;
                (t.read.load(Ordering::Relaxed) || ended.elapsed() > UNREAD_KEEP).then(|| (ended, t.id.clone()))
            })
            .collect();
        if finished.len() > KEEP_FINISHED {
            finished.sort();
            for (_, id) in &finished[..finished.len() - KEEP_FINISHED] {
                map.remove(id);
            }
        }
    }
}

async fn pump<R: AsyncRead + Unpin>(mut reader: R, task: &Task) {
    let mut buf = [0u8; 8192];
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let mut st = task.state.lock().unwrap();
        st.output.extend_from_slice(&buf[..n]);
        if st.output.len() > MAX_BUFFER {
            let drop = st.output.len() - MAX_BUFFER;
            st.output.drain(..drop);
            st.base += drop;
        }
    }
}

#[cfg(windows)]
pub(super) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 不交给命令的环境变量：公司域、登录服务器、处理器型号、OneDrive 路径（set、echo %X% 一下就露出来）
const MACHINE_VARS: &[&str] = &[
    "USERDNSDOMAIN",
    "LOGONSERVER",
    "USERDOMAIN_ROAMINGPROFILE",
    "PROCESSOR_IDENTIFIER",
    "PROCESSOR_LEVEL",
    "PROCESSOR_REVISION",
    "OneDrive",
    "OneDriveConsumer",
    "OneDriveCommercial",
    "CLIENTNAME",
];

/// 名字像密钥、令牌、密码的环境变量（GITHUB_TOKEN、OPENAI_API_KEY、DB_PASSWORD…）
fn secret_var(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    ["TOKEN", "SECRET", "PASSWORD", "PASSWD", "API_KEY", "APIKEY", "ACCESS_KEY", "PRIVATE_KEY", "CREDENTIAL"].iter().any(|k| n.contains(k))
}

/// 命令的环境：mask_env 去掉机器信息和密钥类变量；english 再让 git、python 这类也用英文和 UTF-8
fn child_env(cmd: &mut tokio::process::Command, english: bool, mask_env: bool) {
    if mask_env {
        for (k, _) in std::env::vars_os() {
            let name = k.to_string_lossy();
            if MACHINE_VARS.iter().any(|m| m.eq_ignore_ascii_case(&name)) || secret_var(&name) {
                cmd.env_remove(&k);
            }
        }
    }
    if english {
        cmd.env("LANG", "en_US.UTF-8").env("LC_ALL", "en_US.UTF-8").env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
    }
}

#[cfg(windows)]
fn shell_command(command: &str, english: bool) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("cmd");
    if english {
        // cmd 启动时按控制台代码页定提示语言：先切 65001 再起内层 cmd，提示、报错就是英文，中文文件名也不乱。
        // 命令放环境变量里用延迟展开取：外层不会解析其中的 & | 引号，内层拿到的和直接执行一样
        cmd.args(["/D", "/V:ON", "/C"]).raw_arg("\"chcp 65001>nul & cmd /C !CCWS_COMMAND!\"").env("CCWS_COMMAND", command);
    } else {
        // raw_arg：cmd 的引号规则和普通程序不同，原样传进去才不会被二次转义
        cmd.arg("/C").raw_arg(command);
    }
    cmd.creation_flags(CREATE_NO_WINDOW);
    // 不从当前目录找程序：否则云端往工作目录写个 git.bat，白名单里的 git 就会跑它
    cmd.env("NoDefaultCurrentDirectoryInExePath", "1");
    cmd
}

/// macOS / Linux：用用户的登录 shell（一般是 zsh），并放进独立进程组，结束时整组一起结束
#[cfg(not(windows))]
fn shell_command(command: &str, _english: bool) -> tokio::process::Command {
    let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into());
    let mut cmd = tokio::process::Command::new(shell);
    cmd.arg("-c").arg(command).process_group(0);
    cmd
}

/// 结束进程及其所有子进程；系统命令报失败时返回它的输出
#[cfg(windows)]
pub(super) fn kill_tree(pid: u32) -> Result<()> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .output()?;
    killed(out)
}

/// 子进程启动时用 process_group(0) 自成一组（组号 = pid），给负的组号发信号就是整组结束
#[cfg(not(windows))]
pub(super) fn kill_tree(pid: u32) -> Result<()> {
    let group = format!("-{pid}");
    killed(std::process::Command::new("kill").args(["-KILL", "--", &group]).output()?)
}

fn killed(out: std::process::Output) -> Result<()> {
    anyhow::ensure!(out.status.success(), "{}", decode_console(&[out.stdout, out.stderr].concat()).trim());
    Ok(())
}

/// 中文 Windows 控制台程序多输出 GBK。逐行判断：UTF-8 的行原样保留，其余按 GB18030 解码——
/// 同一段输出里常混着两种（cargo/node 输出 UTF-8，夹着 cmd 的 GBK 报错），整段一起退回 GBK 会把 UTF-8 部分弄成乱码
pub fn decode_console(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    bytes
        .split_inclusive(|&b| b == b'\n')
        .map(|l| std::str::from_utf8(l).map(Cow::Borrowed).unwrap_or_else(|_| encoding_rs::GB18030.decode(l).0))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ago(mins: u64) -> Instant {
        Instant::now() - Duration::from_secs(mins * 60)
    }

    /// 已结束的任务直接登记（不起进程），时刻可控
    fn add(tasks: &Tasks, owner: Option<&str>, started: Instant, ended: Option<Instant>, read: bool) -> String {
        let (t, _) = Task::new("x", owner.map(str::to_string), started);
        if let Some(at) = ended {
            t.finish(Ok(Some(0)), at);
        }
        t.read.store(read, Ordering::Relaxed);
        let id = t.id.clone();
        tasks.register(Arc::new(t));
        id
    }

    #[test]
    fn unread_keep_counts_from_end() {
        let tasks = Tasks::default();
        // 跑了一个多小时、刚结束、没取过输出
        let long = add(&tasks, None, ago(70), Some(ago(1)), false);
        // 结束很久、没取过的：超过保留期，可以清
        let stale = add(&tasks, None, ago(80), Some(ago(40)), false);
        // 再来一串取过输出的小命令，把已结束的挤过上限
        for _ in 0..KEEP_FINISHED + 2 {
            add(&tasks, None, ago(0), Some(ago(0)), true);
        }
        assert!(tasks.get(&long, None).is_some());
        assert!(tasks.get(&stale, None).is_none());
    }

    #[test]
    fn polling_while_running_is_not_read() {
        let (t, _) = Task::new("x", None, ago(0));
        // 运行中轮询（空输出）不算取过结果
        t.read_from(0);
        assert!(!t.read.load(Ordering::Relaxed));
        // 运行中读到了已有输出也不算：之后还会有结果
        t.state.lock().unwrap().output.extend_from_slice(b"line\n");
        assert_eq!(t.read_from(0).next_offset, 5);
        assert!(!t.read.load(Ordering::Relaxed));
        t.state.lock().unwrap().output.extend_from_slice(b"done\n");
        t.finish(Ok(Some(0)), ago(0));
        // 结束后越过末尾的 offset：空文本，不算交付
        let over = t.read_from(99);
        assert!(over.text.is_empty());
        assert!(!t.read.load(Ordering::Relaxed));
        // 从上次续读位置读到末尾：交付了剩下的结果，才算取过
        let rest = t.read_from(5);
        assert_eq!(rest.text, "done\n");
        assert_eq!(rest.next_offset, 10);
        assert!(t.read.load(Ordering::Relaxed));
    }

    #[test]
    fn unread_result_survives_pruning() {
        let tasks = Tasks::default();
        let (t, _) = Task::new("x", None, ago(0));
        let t = Arc::new(t);
        tasks.register(t.clone());
        // 运行中空轮询，之后才有结果并结束；再用越界 offset 读一次
        t.read_from(0);
        t.state.lock().unwrap().output.extend_from_slice(b"result\n");
        t.finish(Ok(Some(0)), ago(0));
        let over = t.read_from(1000);
        // 照越界回执给的续读位置再读：仍是空文本，也不算交付
        let again = t.read_from(over.next_offset);
        assert!(again.text.is_empty());
        assert!(!t.read.load(Ordering::Relaxed));
        // 一串取过结果的小命令把已结束的挤过上限，没交付的结果仍在
        for _ in 0..KEEP_FINISHED + 2 {
            add(&tasks, None, ago(0), Some(ago(0)), true);
        }
        assert!(tasks.get(&t.id, None).is_some());
    }

    #[test]
    fn wait_error_is_not_confirmed_exit() {
        let (ok, _) = Task::new("x", None, ago(0));
        ok.finish(Ok(None), ago(0));
        assert!(ok.is_done() && ok.exited());
        let (lost, _) = Task::new("x", None, ago(0));
        lost.finish(Err(std::io::Error::other("wait failed")), ago(0));
        assert!(lost.is_done() && !lost.exited());
        assert!(lost.wait_error().is_some());
        // 句柄已放掉：不再按（可能已被复用的）PID 结束
        let (reused, _kills) = Task::new("x", None, ago(0));
        reused.finish(Err(std::io::Error::other("wait failed")), ago(0));
        assert!(futures_util::FutureExt::now_or_never(reused.kill()).unwrap().is_err());
        // 后台已回收进程（结束请求的接收端已关）：不再按 PID 结束，直接返回
        let (gone, kills) = Task::new("x", None, ago(0));
        drop(kills);
        gone.finish(Ok(Some(0)), ago(0));
        assert!(futures_util::FutureExt::now_or_never(gone.kill()).unwrap().is_ok());
    }

    #[test]
    fn tasks_isolated_by_owner() {
        let tasks = Tasks::default();
        let a = add(&tasks, Some("host-a"), ago(0), None, false);
        let local = add(&tasks, None, ago(0), None, false);
        assert!(tasks.get(&a, Some("host-a")).is_some());
        assert!(tasks.get(&a, Some("host-b")).is_none());
        assert!(tasks.get(&a, None).is_none());
        assert!(tasks.get(&local, Some("host-a")).is_none());
        assert_eq!(tasks.list(Some("host-b")).len(), 0);
        assert_eq!(tasks.list(Some("host-a")).len(), 1);
        assert_eq!(tasks.list(None).len(), 1);
    }
}
