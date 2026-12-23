use anyhow::{Context, Result, bail, ensure};
use russh::client::{self, AuthResult, ChannelOpenHandle, Handle, KeyboardInteractiveAuthResponse};
use russh::{ChannelMsg, MethodKind, MethodSet};
use tauri::Emitter;
use russh::keys::agent::client::AgentClient;
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::{Algorithm, HashAlg, PublicKey, PublicKeyOrCertificate};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::hosts::{Auth, Host, HostStore};

/// 一条已认证的 SSH 连接。经跳板机时必须持有跳板机连接，否则隧道会被一起关掉。
pub struct Conn {
    pub handle: Handle<Client>,
    /// 这条连接上已申请的反向转发（与 Client 共用）
    targets: Targets,
    _jump: Option<Box<Conn>>,
    /// 探测失败、已判定断开（TCP 可能还没关，is_closed 看不出来）
    dead: AtomicBool,
    /// 最近一次确认连接活着的时间：开通道成功、探测有回应，或收到任何通道数据（Client::data 更新）。
    /// 收数据也算：大块输出回传时 ping 的回应排在数据后面，高延迟链路上会超时，不能因此判死、掐断正在传的数据
    checked: Arc<Mutex<Instant>>,
    /// 申请超时、补发的取消也没得到回应的端口：云端有没有留下监听说不准，再申请前先取消并确认
    unsettled: Mutex<std::collections::HashSet<u32>>,
    /// 每个云端端口一把锁：申请、补发取消和撤销按顺序来
    port_locks: Mutex<HashMap<u32, Arc<tokio::sync::Mutex<()>>>>,
    /// 本进程里的连接编号：记进云端端口登记，回收端口时据此判断占着端口的连接是否还在
    id: u64,
}

static CONN_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// 本进程里还没释放的连接编号
static LIVE: std::sync::LazyLock<Mutex<std::collections::HashSet<u64>>> = std::sync::LazyLock::new(Mutex::default);

impl Drop for Conn {
    fn drop(&mut self) {
        LIVE.lock().unwrap().remove(&self.id);
    }
}

/// 云端端口登记里的属主是否确定已经不在了：本进程的连接已释放，或登记它的本机进程已退出。
/// 认不出（旧格式、对不上）、还活着都算不能回收
pub fn owner_gone(owner: &str) -> bool {
    let Some((pid, id)) = owner.split_once('-').and_then(|(p, i)| Some((p.parse::<u32>().ok()?, i.parse::<u64>().ok()?))) else {
        return false;
    };
    if pid == std::process::id() {
        return !LIVE.lock().unwrap().contains(&id);
    }
    !process_alive(pid)
}

fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        // 查不了、命令出错都当还活着：宁可报端口冲突，不误杀。正常查不到时 tasklist 也返回 0，只是列表里没有这个 PID
        out.map_or(true, |o| !o.status.success() || String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")))
    }
    #[cfg(not(windows))]
    {
        // kill -0 对没权限的进程也返回失败，分不清；ps -p 只在找不到时返回 1 且没有输出，其余情况都当还活着
        let out = std::process::Command::new("ps").args(["-p", &pid.to_string(), "-o", "pid="]).output();
        out.map_or(true, |o| !(o.status.code() == Some(1) && o.stdout.iter().all(u8::is_ascii_whitespace)))
    }
}

/// 这么久内确认过活着的连接直接复用，不再探测
const PROBE_FRESH: Duration = Duration::from_secs(10);
/// 探测等这么久没回应、期间也没收到任何数据才判定已断。
/// 不能太短：本机在往上传大块数据（工具返回文件内容、发图片）时，ping 排在上行数据后面，
/// 跨境链路上几秒很常见，误判会掐掉连接上正在传的历史会话、终端和工具转发
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
/// 开通道也只等一个来回；死连接上会一直挂着，要等心跳超时（约 45 秒）才报错
const OPEN_TIMEOUT: Duration = Duration::from_secs(8);
/// 撤销没确认的云端端口：后台每隔这么久再撤一次，最多这么多次
const SETTLE_EVERY: Duration = Duration::from_secs(30);
const SETTLE_TRIES: u32 = 6;
/// 从发放行信号到收完输出最多这么久（之后的关闭不计在内）
const COMMIT_WAIT: Duration = Duration::from_secs(20);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardState {
    pub name: String,
    pub remote_port: u16,
    /// 本机一侧的目标 host:port
    pub target: String,
    /// None 表示已建立
    pub error: Option<String>,
}

pub struct ExecOutput {
    pub code: u32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl Conn {
    /// 复用前确认连接还活着：电脑睡眠、换网络后 TCP 往往已经断了而本地不知道，
    /// 不探测的话新开的终端、读历史都会挂在死连接上。判定断开时顺手断掉它，
    /// 挂在上面的终端标签立刻收到退出并自动重连
    pub async fn alive(self: &Arc<Self>) -> bool {
        if self.dead.load(Ordering::Relaxed) || self.handle.is_closed() {
            return false;
        }
        if self.checked.lock().unwrap().elapsed() < PROBE_FRESH {
            return true;
        }
        let since = Instant::now();
        let ping = matches!(tokio::time::timeout(PROBE_TIMEOUT, self.handle.send_ping()).await, Ok(Ok(())));
        let ok = (ping || *self.checked.lock().unwrap() > since) && !self.handle.is_closed();
        if ok {
            *self.checked.lock().unwrap() = Instant::now();
        } else {
            self.kill();
        }
        ok
    }

    /// 已判定断开（探测失败或开通道超时）
    pub fn dead(&self) -> bool {
        self.dead.load(Ordering::Relaxed)
    }

    fn kill(self: &Arc<Self>) {
        if self.dead.swap(true, Ordering::Relaxed) {
            return;
        }
        log::warn!("SSH 连接无响应，断开重连");
        let conn = self.clone();
        tokio::spawn(async move {
            let _ = conn.handle.disconnect(russh::Disconnect::ByApplication, "no response", "").await;
        });
    }

    /// 同一端口的申请和撤销排队进行，不交错
    fn port_lock(&self, port: u32) -> Arc<tokio::sync::Mutex<()>> {
        self.port_locks.lock().unwrap().entry(port).or_default().clone()
    }

    /// 让云主机在 127.0.0.1:remote_port 上监听并转发到本机目标。先登记目标：云端一连进来就查得到。
    /// job：所属转发任务的停止标志，兼作任务标识（登记记着它，撤销、清理只动自己任务的）。
    /// 已叫停就不再登记（叫停方先置位再清登记，两边都在登记表的锁里判断，不会漏）
    pub async fn forward(&self, f: &Forward, job: &Arc<AtomicBool>) -> Result<()> {
        let port = u32::from(f.remote_port);
        let _turn = self.port_lock(port).lock_owned().await;
        // 上次结果没定：先撤一次。没回应就不申请；被拒（可能本来就没有，也可能云端不让撤）就直接申请试试，
        // 还有残留监听的话申请会失败，不会建出两份
        let unsure = self.unsettled.lock().unwrap().contains(&port);
        if unsure {
            ensure!(self.cancel(port).await != Cancel::Unknown, "云端端口 {} 上次申请超时，撤销也还没得到回应，稍后重试", f.remote_port);
        }
        let (alive, mine) = tokio::sync::watch::channel(());
        let own = |targets: &HashMap<u32, Target>| targets.get(&port).is_some_and(|t| t.alive.subscribe().same_channel(&mine));
        {
            let mut targets = self.targets.lock().unwrap();
            ensure!(!job.load(Ordering::SeqCst), "转发已停止");
            // 已有一条建好的不覆盖：两项配置撞了同一端口时，后申请的报错，先建好的照常用
            ensure!(!targets.contains_key(&port), "本机已有另一项映射占着云端端口 {}", f.remote_port);
            // 撤销没确认过的端口上可能还有旧监听：申请确认前进来的连接不接，免得旧监听的连接被转到新目标
            targets.insert(port, Target { host: f.target_host.clone(), port: f.target_port, alive, job: job_key(job), ready: !unsure });
        }
        let result = match tokio::time::timeout(OPEN_TIMEOUT, self.handle.tcpip_forward("127.0.0.1", port)).await {
            Ok(r) => r.map(|_| {
                // 申请成功：云端这个端口的监听确定是这次的
                self.unsettled.lock().unwrap().remove(&port);
                let mut targets = self.targets.lock().unwrap();
                if own(&targets) {
                    targets.get_mut(&port).unwrap().ready = true;
                }
            }).map_err(Into::into),
            Err(_) => {
                // 申请已经发出去了，超时只是本机不等了：云端可能随后还是建好了监听。
                // 补发一次取消（同一连接上的请求按顺序处理，排在申请之后），免得留下监听挡住同端口重建；
                // 取消也没回应就记下，下次申请前先确认撤掉
                self.cancel(port).await;
                Err(anyhow::anyhow!("云主机 {} 秒无响应", OPEN_TIMEOUT.as_secs()))
            }
        };
        if result.is_err() {
            // 只删自己这次登记的：同一端口另一条已经建好的不动
            let mut targets = self.targets.lock().unwrap();
            if own(&targets) {
                targets.remove(&port);
            }
        }
        result
    }

    /// 写进云端端口登记的属主：本机进程号-连接编号
    pub fn owner(&self) -> String {
        format!("{}-{}", std::process::id(), self.id)
    }

    /// 只删这个任务的本机登记：不再接新连接，已有的随即断开；远端监听另行撤销（unforward），远端慢也不耽误本机这头
    pub fn drop_targets(&self, job: &Arc<AtomicBool>) {
        let key = job_key(job);
        self.targets.lock().unwrap().retain(|_, t| t.job != key);
    }

    /// 撤掉这个任务的一条反向转发，云端端口随即空出来。端口现在登记在别的任务名下（同一连接被新任务接着用）就不动
    /// 撤销没确认的（被拒、没回应），连接还开着就在后台隔一会儿再撤，直到确认、连接关闭或这个端口又被申请
    pub async fn unforward(self: &Arc<Self>, remote_port: u16, job: &Arc<AtomicBool>) {
        let port = u32::from(remote_port);
        let key = job_key(job);
        let others = |targets: &mut HashMap<u32, Target>| targets.get(&port).is_some_and(|t| t.job != key);
        {
            let mut targets = self.targets.lock().unwrap();
            if others(&mut targets) {
                return;
            }
            targets.remove(&port);
        }
        let _turn = self.port_lock(port).lock_owned().await;
        // 排队期间别的任务在这个端口上建好了：那是它的监听
        if others(&mut self.targets.lock().unwrap()) {
            return;
        }
        if self.cancel(port).await != Cancel::Done && !self.handle.is_closed() {
            log::warn!("云端端口 {remote_port} 的监听撤销未确认，稍后在后台重试");
            tokio::spawn(self.clone().settle(port));
        }
    }

    /// 后台补撤一个没确认撤掉的云端端口
    async fn settle(self: Arc<Self>, port: u32) {
        for _ in 0..SETTLE_TRIES {
            tokio::time::sleep(SETTLE_EVERY).await;
            let _turn = self.port_lock(port).lock_owned().await;
            // 连接关了监听随之释放；又登记了目标的，申请前会自己处理（forward 先撤 unsettled 的端口）
            if self.handle.is_closed() || self.targets.lock().unwrap().contains_key(&port) || !self.unsettled.lock().unwrap().contains(&port) {
                return;
            }
            if self.cancel(port).await == Cancel::Done {
                return;
            }
        }
        log::warn!("云端端口 {port} 的监听一直没能确认撤掉，可能仍留在云端，断开这条 SSH 连接后会释放");
    }

    /// 撤销云端监听。云端确认撤掉了，或请求发不出去、等不到回复（russh 的 SendError / Disconnect）且连接确已关闭
    /// （云端监听随会话一起释放）算 Done，从 unsettled 去掉；被拒（RequestDenied 是通用拒绝，
    /// 不一定是「本来就没有」）、超时、连接还开着却出错的，都记进 unsettled，下次申请前再处理
    async fn cancel(&self, port: u32) -> Cancel {
        let r = match tokio::time::timeout(PROBE_TIMEOUT, self.handle.cancel_tcpip_forward("127.0.0.1", port)).await {
            Ok(Ok(())) => Cancel::Done,
            Ok(Err(russh::Error::RequestDenied)) => Cancel::Denied,
            Ok(Err(_)) if self.handle.is_closed() => Cancel::Done,
            _ => Cancel::Unknown,
        };
        let mut unsettled = self.unsettled.lock().unwrap();
        if r == Cancel::Done {
            unsettled.remove(&port);
        } else {
            unsettled.insert(port);
        }
        r
    }

    /// 开会话通道，超时且这段时间里没收到任何数据就判定连接已断。
    /// 别的通道在传大块输出（读历史会话）时，开通道的回应排在数据后面，高延迟链路上常超过 8 秒：
    /// 这时连接明明活着，接着等，不能断开——断了会连带正在传的输出一起丢（「输出不完整」）
    pub async fn open_channel(self: &Arc<Self>) -> Result<russh::Channel<client::Msg>> {
        let mut open = Box::pin(self.handle.channel_open_session());
        loop {
            match tokio::time::timeout(OPEN_TIMEOUT, &mut open).await {
                Ok(ch) => {
                    let ch = ch?;
                    *self.checked.lock().unwrap() = Instant::now();
                    return Ok(ch);
                }
                Err(_) if self.checked.lock().unwrap().elapsed() < OPEN_TIMEOUT && !self.handle.is_closed() => continue,
                Err(_) => {
                    self.kill();
                    bail!("云主机 {} 秒无响应，连接已断开，请重试", OPEN_TIMEOUT.as_secs())
                }
            }
        }
    }

    /// 连云主机自己的 127.0.0.1:port（远程桌面用）
    pub async fn open_tcp(&self, port: u16) -> Result<russh::Channel<client::Msg>> {
        let open = self.handle.channel_open_direct_tcpip("127.0.0.1", port.into(), "127.0.0.1", 0);
        tokio::time::timeout(OPEN_TIMEOUT, open)
            .await
            .context("云主机无响应")?
            .with_context(|| format!("连不上云主机的 {port} 端口（服务没在监听，或 SSH 禁止了端口转发）"))
    }

    /// 在独立通道上执行一条非交互命令，可选喂 stdin
    pub async fn exec(self: &Arc<Self>, cmd: &str, stdin: Option<&[u8]>) -> Result<ExecOutput> {
        let mut ch = self.open_channel().await?;
        ch.exec(true, cmd).await?;
        if let Some(data) = stdin {
            ch.data(data).await?;
        }
        ch.eof().await?;
        collect(&mut ch).await
    }

    /// 后台执行一条「先读 stdin 里的放行信号才动手」的命令，结果从返回的接收端拿。
    /// 通道从打开到关闭始终归后台任务：调用方不等了只置 cancelled，任务照样等通道开完（不会丢下一个
    /// 打开中的通道，迟到的确认没人接），开好后看到取消就关掉；发命令后、放行前再看一次，取消了就关通道，
    /// 远端读到 EOF 放弃。放行后（发放行信号到收完输出）最多等 COMMIT_WAIT，做完、出错或超时都关通道
    pub fn exec_gated(self: &Arc<Self>, cmd: String, go: &'static [u8], cancelled: Arc<AtomicBool>) -> tokio::sync::oneshot::Receiver<Result<ExecOutput>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let conn = self.clone();
        tokio::spawn(async move {
            let r = async {
                let mut ch = conn.open_channel().await?;
                let r = async {
                    ensure!(!cancelled.load(Ordering::SeqCst), "已取消");
                    ch.exec(true, cmd.as_str()).await?;
                    ensure!(!cancelled.load(Ordering::SeqCst), "已取消");
                    // 期限从放行算起，盖住发放行信号、EOF 和收输出
                    tokio::time::timeout(COMMIT_WAIT, async {
                        ch.data(go).await?;
                        ch.eof().await?;
                        collect(&mut ch).await
                    })
                    .await
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("远端命令 {} 秒没做完", COMMIT_WAIT.as_secs())))
                }
                .await;
                // 收尾关闭不限时：正常结束时远端已关；其余情况由这里关，任务一直持有通道直到关闭请求发出
                let _ = ch.close().await;
                r
            }
            .await;
            let _ = tx.send(r);
        });
        rx
    }
}

/// 收完一条命令的输出和退出码
async fn collect(ch: &mut russh::Channel<client::Msg>) -> Result<ExecOutput> {
    let (mut code, mut stdout, mut stderr, mut eof) = (None, Vec::new(), Vec::new(), false);
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
            ChannelMsg::Eof => eof = true,
            ChannelMsg::Close => {
                eof = true;
                break;
            }
            _ => {}
        }
    }
    // 服务器常在输出发完之前就先报退出码：通道没等到 EOF/关闭就断了，说明输出不完整，不能当结果用
    ensure!(eof, "连接中断，远端命令的输出不完整，请重试");
    let code = code.context("远端命令未返回退出码")?;
    Ok(ExecOutput { code, stdout, stderr })
}

/// 把云主机 127.0.0.1:remote_port 反向转发到本机能访问的 target_host:target_port
/// （内置服务、本机 HTTP MCP，或局域网里的服务）
#[derive(Clone)]
pub struct Forward {
    pub name: String,
    pub remote_port: u16,
    pub target_host: String,
    pub target_port: u16,
}

/// 用户在弹窗里确认过的主机密钥；只对 host:port + 指纹完全一致的那台生效
#[derive(Clone, Debug, Deserialize)]
pub struct TrustedKey {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
}

#[derive(Debug)]
pub struct UnknownHostKey {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
}

impl std::fmt::Display for UnknownHostKey {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "未知主机 {}:{}，指纹 {}", self.host, self.port, self.fingerprint)
    }
}

impl std::error::Error for UnknownHostKey {}

/// 缺少（或已保存的不对）密码 / 私钥口令，前端据此弹窗让用户输入后重连
#[derive(Debug)]
pub struct NeedSecret {
    pub host_id: String,
    /// 输入的密码/口令按这个键传回（Host::secret_key 加弹窗时的凭据版本：之后显式改过凭据的，旧输入作废）
    pub secret_key: String,
    pub host_name: String,
    /// "password" 或 "passphrase"
    pub kind: &'static str,
    /// 已经用某个密码试过且失败
    pub wrong: bool,
}

impl std::fmt::Display for NeedSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let what = if self.kind == "password" { "密码" } else { "私钥口令" };
        let state = if self.wrong { "不正确" } else { "未保存" };
        write!(f, "{} 的{what}{state}，请先打开终端连接并输入", self.host_name)
    }
}

impl std::error::Error for NeedSecret {}

/// 登录要用户现场输入（验证码等），而这次连接不能弹窗
#[derive(Debug)]
pub struct NeedPrompt;

impl std::fmt::Display for NeedPrompt {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("登录需要输入验证码")
    }
}

impl std::error::Error for NeedPrompt {}

/// 登录过程中服务器要的额外输入（验证码、动态口令等）：发 ssh-prompt 事件让前端弹窗，
/// 握手停在这里等用户回答（ssh_prompt_answer）。不重新连接，验证码不会因为重连而作废
pub struct Prompter {
    app: tauri::AppHandle,
    pending: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Option<Vec<String>>>>>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PromptRequest {
    id: String,
    host_name: String,
    name: String,
    instructions: String,
    prompts: Vec<PromptField>,
}

#[derive(Clone, serde::Serialize)]
struct PromptField {
    text: String,
    echo: bool,
}

impl Prompter {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app, pending: Mutex::default() }
    }

    async fn ask(&self, host_name: &str, name: &str, instructions: &str, prompts: Vec<PromptField>) -> Result<Vec<String>> {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        let count = prompts.len();
        let req = PromptRequest {
            id: id.clone(),
            host_name: host_name.into(),
            name: name.into(),
            instructions: instructions.into(),
            prompts,
        };
        self.app.emit("ssh-prompt", req)?;
        // 服务器一般给几分钟登录时间，超时后弹窗也要收掉
        let answer = tokio::time::timeout(Duration::from_secs(180), rx).await;
        self.pending.lock().unwrap().remove(&id);
        let _ = self.app.emit("ssh-prompt-done", &id);
        match answer {
            Ok(Ok(Some(a))) if a.len() == count => Ok(a),
            Ok(_) => bail!("已取消 {host_name} 的二次验证"),
            Err(_) => bail!("{host_name} 的二次验证等待超时，请重新连接"),
        }
    }

    /// 前端回答或取消（None）
    pub fn answer(&self, id: &str, answers: Option<Vec<String>>) {
        if let Some(tx) = self.pending.lock().unwrap().remove(id) {
            let _ = tx.send(answers);
        }
    }
}

/// 用户在弹窗里临时输入的密码/口令（按 NeedSecret.secret_key，即主机 id + 登录身份 + 弹窗时的凭据版本，含跳板机）；
/// remember 为 true 时认证成功后存入系统凭据管理器
#[derive(Default)]
pub struct Credentials {
    pub secrets: HashMap<String, String>,
    pub remember: bool,
}

pub struct Client {
    host: String,
    port: u16,
    known_hosts: PathBuf,
    trust: Option<TrustedKey>,
    unknown: Arc<Mutex<Option<String>>>,
    /// 云端经反向转发进来的连接按端口接到对应目标
    targets: Targets,
    /// 这条连接属于哪台主机（Host::principal：id + 建连接时的登录身份），转发进来的连接登记到 PEERS
    principal: String,
    /// 与 Conn::checked 共用：收到数据就刷新
    checked: Arc<Mutex<Instant>>,
}

/// 云端端口 → 本机目标 host:port
/// alive 随登记一起丢掉（撤销转发、换目标）时，这条转发上已建立的通道也跟着断开：
/// 借用终端/对话的连接时撤销转发不会断开底层连接，不掐掉的话已有的 MCP 长连接还能继续用
struct Target {
    host: String,
    port: u16,
    alive: tokio::sync::watch::Sender<()>,
    /// 登记它的转发任务（job_key）
    job: usize,
    /// false：端口上可能还留着没撤掉的旧监听，申请确认前不接进来的连接
    ready: bool,
}

/// 转发任务的标识：它的停止标志的地址（任务在跑期间一直持有，不会被复用）
fn job_key(job: &Arc<AtomicBool>) -> usize {
    Arc::as_ptr(job) as usize
}

/// 撤销云端监听的结果
#[derive(PartialEq)]
enum Cancel {
    Done,
    Denied,
    Unknown,
}
type Targets = Arc<Mutex<HashMap<u32, Target>>>;

/// 经反向转发接进本机的连接：（本机一侧的源端口，目标端口）→ 授权主体（主机 id + 建这条 SSH 连接时的登录身份）。
/// 内置服务在接受连接时据此认出来自哪台主机，整条连接沿用（源端口由本机分配，云端伪造不了）。
/// 带目标端口：连别的转发目标的连接不会被内置服务认错。值带登记序号：删除时只删自己那条
type PeerKey = (u16, u16);
static PEERS: std::sync::LazyLock<Mutex<HashMap<PeerKey, (String, u64)>>> = std::sync::LazyLock::new(Mutex::default);
static PEER_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// 转发连接断开后登记再留这么久：内置服务可能还没来得及接受这条连接（已收下的请求排在队列里）
const PEER_LINGER: Duration = Duration::from_secs(10);

/// 一条登记；丢掉时（连接结束、连接中途撤销）延迟删除
struct PeerReg(PeerKey, u64);

impl Drop for PeerReg {
    fn drop(&mut self) {
        let (key, seq) = (self.0, self.1);
        let remove = move || {
            let mut peers = PEERS.lock().unwrap();
            if peers.get(&key).is_some_and(|(_, s)| *s == seq) {
                peers.remove(&key);
            }
        };
        match tokio::runtime::Handle::try_current() {
            Ok(rt) => drop(rt.spawn(async move {
                tokio::time::sleep(PEER_LINGER).await;
                remove();
            })),
            Err(_) => remove(),
        }
    }
}

impl PeerReg {
    /// 连接没建成：立即删掉，不留给本机其他程序复用这个源端口时认错
    fn release(self) {
        let mut peers = PEERS.lock().unwrap();
        if peers.get(&self.0).is_some_and(|(_, s)| *s == self.1) {
            peers.remove(&self.0);
        }
        drop(peers);
        std::mem::forget(self);
    }
}

/// 连本机目标：和 TcpStream::connect 一样按解析出的地址逐个尝试，返回第一个连上的。
/// 每次尝试都先占好源端口并登记，再发起连接，内置服务接受连接时一定查得到
async fn dial(host: &str, port: u16, host_id: String) -> std::io::Result<(tokio::net::TcpStream, PeerReg)> {
    let mut last = None;
    for addr in tokio::net::lookup_host((host, port)).await? {
        let err = if crate::mcp::is_local_entry(addr) {
            std::io::Error::other("目标是内置服务给本机程序用的端口，转发连接不能接到这里")
        } else {
            match dial_addr(addr, port, &host_id).await {
                Ok(r) => return Ok(r),
                Err(e) => e,
            }
        };
        last = Some(err);
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("解析不到地址")))
}

async fn dial_addr(addr: std::net::SocketAddr, port: u16, host_id: &str) -> std::io::Result<(tokio::net::TcpStream, PeerReg)> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
    let (sock, any) = if addr.is_ipv4() {
        (tokio::net::TcpSocket::new_v4()?, SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0)))
    } else {
        (tokio::net::TcpSocket::new_v6()?, SocketAddr::from((Ipv6Addr::UNSPECIFIED, 0)))
    };
    sock.bind(any)?;
    let key = (sock.local_addr()?.port(), port);
    let seq = PEER_SEQ.fetch_add(1, Ordering::Relaxed);
    PEERS.lock().unwrap().insert(key, (host_id.to_string(), seq));
    let reg = PeerReg(key, seq);
    match sock.connect(addr).await {
        Ok(s) => Ok((s, reg)),
        Err(e) => {
            reg.release();
            Err(e)
        }
    }
}

/// 连到本机 local_port 的连接（对端源端口 peer_port）属于哪个授权主体（Host::principal）；不是经转发进来的（本机其他程序）为 None
pub fn peer_host(peer_port: u16, local_port: u16) -> Option<String> {
    PEERS.lock().unwrap().get(&(peer_port, local_port)).map(|(id, _)| id.clone())
}

impl client::Handler for Client {
    type Error = anyhow::Error;

    async fn data(&mut self, _channel: russh::ChannelId, _data: &[u8], _session: &mut client::Session) -> Result<()> {
        *self.checked.lock().unwrap() = Instant::now();
        Ok(())
    }

    async fn extended_data(&mut self, _channel: russh::ChannelId, _ext: u32, _data: &[u8], _session: &mut client::Session) -> Result<()> {
        *self.checked.lock().unwrap() = Instant::now();
        Ok(())
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<()> {
        let target = self.targets.lock().unwrap().get(&connected_port).filter(|t| t.ready).map(|t| (t.host.clone(), t.port, t.alive.subscribe()));
        let Some((host, port, mut alive)) = target else {
            return Ok(()); // 丢弃 reply 即拒绝
        };
        reply.accept().await;
        let host_id = self.principal.clone();
        tokio::spawn(async move {
            // 连本机目标期间撤销了转发也要停（登记随之丢掉）。还没包成 stream 的通道丢掉不会自动关，要显式 close
            let tcp = tokio::select! {
                r = dial(&host, port, host_id) => r.inspect_err(|e| log::warn!("连接本机 {host}:{port} 失败: {e}")).ok(),
                _ = alive.changed() => None,
            };
            let Some((mut tcp, _reg)) = tcp else {
                let _ = channel.close().await;
                return;
            };
            let mut stream = channel.into_stream();
            // 不发值，changed() 只在登记被删、Sender 丢掉时返回；丢掉 stream 会关闭 SSH 通道
            tokio::select! {
                _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp) => {}
                _ = alive.changed() => {}
            }
        });
        Ok(())
    }

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool> {
        let key = key.public_key();
        if is_known(&self.host, self.port, &key, &self.known_hosts)? {
            return Ok(true);
        }
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let trusted = self.trust.as_ref().is_some_and(|t| {
            t.host == self.host && t.port == self.port && t.fingerprint == fingerprint
        });
        if trusted {
            russh::keys::known_hosts::learn_known_hosts_path(
                &self.host,
                self.port,
                &key,
                &self.known_hosts,
            )?;
            return Ok(true);
        }
        *self.unknown.lock().unwrap() = Some(fingerprint);
        Ok(false)
    }
}

/// 先查本应用的 known_hosts，再查用户 ~/.ssh/known_hosts（复用 OpenSSH 已信任的主机）。
/// 任一处记录的密钥和当前不一致都直接拒绝。
fn is_known(host: &str, port: u16, key: &PublicKey, app_file: &Path) -> Result<bool> {
    use russh::keys::known_hosts::check_known_hosts_path;
    let user_file = dirs::home_dir().map(|h| h.join(".ssh").join("known_hosts"));
    for file in std::iter::once(app_file.to_path_buf()).chain(user_file) {
        match check_known_hosts_path(host, port, key, &file) {
            Ok(true) => return Ok(true),
            Ok(false) => {}
            Err(russh::keys::Error::KeyChanged { line }) => bail!(
                "{host}:{port} 的主机密钥与 {} 第 {line} 行记录不一致，可能遭到中间人攻击。确认服务器重装过的话，删掉该行后重连。",
                file.display()
            ),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(false)
}

fn config() -> Arc<client::Config> {
    Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        nodelay: true,
        // 优先开 zlib 压缩（服务器不支持就退回不压缩）：会话列表、命令输出这类文本能小好几倍，
        // 高延迟链路上传得快；zlib@openssh.com 认证后才启用，不影响握手
        preferred: russh::Preferred {
            compression: std::borrow::Cow::Borrowed(&[
                russh::compression::ZLIB_LEGACY,
                russh::compression::ZLIB,
                russh::compression::NONE,
            ]),
            ..russh::Preferred::DEFAULT
        },
        ..Default::default()
    })
}

/// 连接并认证一台主机；配了跳板机就先递归连跳板机，再通过 direct-tcpip 隧道连目标。
/// prompter 为 None 表示不能打扰用户（后台的转发连接）：服务器要验证码时返回 NeedPrompt。
pub async fn connect(
    store: &HostStore,
    known_hosts: &Path,
    host: &Host,
    trust: Option<&TrustedKey>,
    creds: &Credentials,
    prompter: Option<&Prompter>,
) -> Result<Conn> {
    let unknown = Arc::new(Mutex::new(None));
    let checked = Arc::new(Mutex::new(Instant::now()));
    let targets = Targets::default();
    let handler = Client {
        checked: checked.clone(),
        host: host.host.clone(),
        port: host.port,
        known_hosts: known_hosts.to_path_buf(),
        trust: trust.cloned(),
        unknown: unknown.clone(),
        targets: targets.clone(),
        principal: host.principal(),
    };

    let (result, jump) = match &host.jump {
        None => match crate::proxy::parse(host.proxy.as_deref().unwrap_or(""))? {
            None => {
                let addr = (host.host.as_str(), host.port);
                (client::connect(config(), addr, handler).await, None)
            }
            // 经代理：云主机看到的来源是代理出口，不是本机公网 IP
            Some(proxy) => {
                let stream = proxy.dial(&host.host, host.port).await?;
                (client::connect_stream(config(), stream, handler).await, None)
            }
        },
        Some(jump_id) => {
            // 早先保存的配置里可能有环：先查清整条链，免得无限递归
            crate::hosts::check_jump_chain(&store.list()?, host)?;
            let jump_host = store.get(jump_id)?;
            // NeedSecret / UnknownHostKey 要原样传给前端弹窗，不能被 context 包住后丢掉类型——
            // anyhow 的 downcast 能穿透 context，这里照常加提示
            let jump = Box::pin(connect(store, known_hosts, &jump_host, trust, creds, prompter))
                .await
                .with_context(|| format!("跳板机 {} 连接失败", jump_host.name))?;
            let channel = jump
                .handle
                .channel_open_direct_tcpip(host.host.clone(), host.port.into(), "127.0.0.1", 0)
                .await
                .context("跳板机无法转发到目标主机")?;
            let stream = channel.into_stream();
            (client::connect_stream(config(), stream, handler).await, Some(Box::new(jump)))
        }
    };

    let mut handle = match result {
        Ok(h) => h,
        Err(e) => {
            if let Some(fingerprint) = unknown.lock().unwrap().take() {
                return Err(UnknownHostKey { host: host.host.clone(), port: host.port, fingerprint }.into());
            }
            return Err(e.context(format!("无法连接 {}:{}", host.host, host.port)));
        }
    };

    authenticate(&mut handle, store, host, creds, prompter).await?;
    let id = CONN_SEQ.fetch_add(1, Ordering::Relaxed);
    LIVE.lock().unwrap().insert(id);
    Ok(Conn { handle, targets, _jump: jump, dead: AtomicBool::new(false), checked, unsettled: Mutex::default(), port_locks: Mutex::default(), id })
}

/// 密码/口令优先用弹窗里刚输入的，其次是凭据管理器里保存的；都没有或不对就返回 NeedSecret
async fn authenticate(handle: &mut Handle<Client>, store: &HostStore, host: &Host, creds: &Credentials, prompter: Option<&Prompter>) -> Result<()> {
    let user = host.user.as_str();
    // 弹窗输入按「授权主体 + 弹窗那一刻的凭据版本」作键（NeedSecret.secret_key）：版本在弹窗时就绑定到这份输入上。
    // 弹窗之后（含输入已交给连接、还在网络或跳板握手时）用户显式保存或清除了凭据，版本变了，
    // 旧输入对不上键，这次和之后的重试都不再用它，也不会写回；改用刚保存的
    let version = store.secret_gen(&host.id);
    let key = format!("{}#v{version}", host.secret_key());
    let supplied = creds.secrets.get(&key).cloned();
    let secret = match &supplied {
        Some(s) => Some(s.clone()),
        None => store.secret_for(host)?,
    };
    let need = |kind, wrong| NeedSecret { host_id: host.id.clone(), secret_key: key.clone(), host_name: host.name.clone(), kind, wrong };
    let mut auth = Auth2fa { handle, user, host_name: &host.name, prompter, password: None, asked: false };
    let ok = match &host.auth {
        Auth::Password => {
            let Some(password) = secret.clone() else {
                return Err(need("password", false).into());
            };
            auth.password = Some(password.clone());
            let mut result = auth.handle.authenticate_password(user, password).await?;
            // 不少服务器只开 keyboard-interactive：密码提示自动用已有密码回答，验证码之类弹窗问用户
            if matches!(result, AuthResult::Failure { partial_success: false, .. }) {
                result = auth.keyboard_interactive().await?;
            }
            match auth.finish(result).await {
                Ok(true) => true,
                // 没问过用户就失败，基本是密码不对；问过验证码则密码和验证码都可能错，让用户重新输入密码再来一遍
                Ok(false) => return Err(need("password", true).into()),
                Err(e) => return Err(e),
            }
        }
        Auth::Key { path } => {
            let file = expand_home(path);
            ensure!(file.is_file(), "私钥文件不存在：{}", file.display());
            let key = match russh::keys::load_secret_key(&file, secret.as_deref()) {
                Ok(k) => k,
                Err(russh::keys::Error::KeyIsEncrypted) => return Err(need("passphrase", false).into()),
                // 带了口令还解不开，基本就是口令不对
                Err(_) if secret.is_some() => return Err(need("passphrase", true).into()),
                Err(e) => return Err(anyhow::Error::new(e).context(format!("无法读取私钥 {path}"))),
            };
            let hash = rsa_hash(auth.handle, key.algorithm()).await?;
            let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
            let result = auth.handle.authenticate_publickey(user, key).await?;
            auth.finish(result).await?
        }
        Auth::Agent => {
            let result = authenticate_agent(auth.handle, user).await?;
            auth.finish(result).await?
        }
    };
    ensure!(
        ok,
        "{}@{} 认证失败{}",
        host.user,
        host.host,
        if auth.asked { "：验证码不正确或已过期，请重新连接" } else { "" }
    );
    if let (true, Some(s)) = (creds.remember, supplied) {
        store.remember(host, &s, version)?;
    }
    Ok(())
}

/// 第一种方式之后的认证：服务器回 partial_success（如 AuthenticationMethods publickey,keyboard-interactive）
/// 时继续走剩下的方式，遇到验证码就弹窗问用户
struct Auth2fa<'a> {
    handle: &'a mut Handle<Client>,
    user: &'a str,
    host_name: &'a str,
    prompter: Option<&'a Prompter>,
    /// 已有的登录密码：密码类提示直接用它回答，不再弹窗
    password: Option<String>,
    /// 是否弹窗问过用户（失败时据此提示验证码问题）
    asked: bool,
}

impl Auth2fa<'_> {
    async fn finish(&mut self, mut result: AuthResult) -> Result<bool> {
        for _ in 0..4 {
            match result {
                AuthResult::Success => return Ok(true),
                AuthResult::Failure { partial_success: false, .. } => return Ok(false),
                AuthResult::Failure { remaining_methods, .. } => result = self.next(&remaining_methods).await?,
            }
        }
        Ok(false)
    }

    async fn next(&mut self, remaining: &MethodSet) -> Result<AuthResult> {
        if remaining.contains(&MethodKind::KeyboardInteractive) {
            return self.keyboard_interactive().await;
        }
        if remaining.contains(&MethodKind::Password) {
            let password = match self.password.clone() {
                Some(p) => p,
                None => {
                    self.asked = true;
                    let field = PromptField { text: "密码：".into(), echo: false };
                    let mut a = self.prompter.ok_or(NeedPrompt)?.ask(self.host_name, "", "服务器要求再输入登录密码", vec![field]).await?;
                    a.remove(0)
                }
            };
            return Ok(self.handle.authenticate_password(self.user, password).await?);
        }
        let names: Vec<&str> = remaining.iter().map(<&str>::from).collect();
        bail!("服务器还要求 {} 认证，暂不支持", names.join(" / "))
    }

    /// keyboard-interactive：密码类提示（只答一次，防止密码错时无限重试）用已有密码，其余弹窗问用户
    async fn keyboard_interactive(&mut self) -> Result<AuthResult> {
        let mut password = self.password.clone();
        let mut resp = self.handle.authenticate_keyboard_interactive_start(self.user, None::<String>).await?;
        for _ in 0..8 {
            match resp {
                KeyboardInteractiveAuthResponse::Success => return Ok(AuthResult::Success),
                KeyboardInteractiveAuthResponse::Failure { remaining_methods, partial_success } => {
                    return Ok(AuthResult::Failure { remaining_methods, partial_success });
                }
                KeyboardInteractiveAuthResponse::InfoRequest { name, instructions, prompts } => {
                    let mut answers: Vec<Option<String>> = prompts
                        .iter()
                        .map(|p| if is_password_prompt(&p.prompt) { password.take() } else { None })
                        .collect();
                    // 没有提示的轮次（只显示一段说明）直接回空答案
                    let ask: Vec<usize> = (0..prompts.len()).filter(|&i| answers[i].is_none()).collect();
                    if !ask.is_empty() {
                        self.asked = true;
                        let fields = ask.iter().map(|&i| PromptField { text: prompts[i].prompt.clone(), echo: prompts[i].echo }).collect();
                        let got = self.prompter.ok_or(NeedPrompt)?.ask(self.host_name, &name, &instructions, fields).await?;
                        for (i, a) in ask.into_iter().zip(got) {
                            answers[i] = Some(a);
                        }
                    }
                    let answers = answers.into_iter().map(Option::unwrap_or_default).collect();
                    resp = self.handle.authenticate_keyboard_interactive_respond(answers).await?;
                }
            }
        }
        bail!("服务器的验证步骤太多，已放弃")
    }
}

/// 「Password:」「密码：」这类提示用已保存的密码回答；验证码/口令（Verification code、OTP、Passcode…）交给用户
fn is_password_prompt(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    (p.contains("password") || p.contains("密码")) && !p.contains("one-time") && !p.contains("otp")
}

/// RSA 密钥要选服务器支持的最强签名哈希；其他算法不能带 hash
async fn rsa_hash(handle: &Handle<Client>, alg: Algorithm) -> Result<Option<HashAlg>> {
    if matches!(alg, Algorithm::Rsa { .. }) {
        Ok(handle.best_supported_rsa_hash().await?.flatten())
    } else {
        Ok(None)
    }
}

/// 优先 Windows OpenSSH agent，连不上再试 Pageant
#[cfg(windows)]
async fn authenticate_agent(handle: &mut Handle<Client>, user: &str) -> Result<AuthResult> {
    match AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await {
        Ok(agent) => try_agent_keys(handle, user, agent).await,
        Err(_) => {
            let agent = AgentClient::connect_pageant()
                .await
                .context("未找到运行中的 ssh-agent 或 Pageant")?;
            try_agent_keys(handle, user, agent).await
        }
    }
}

/// macOS / Linux：连 SSH_AUTH_SOCK 指向的 agent（macOS 由 launchd 自动提供，钥匙串里的密钥用 ssh-add --apple-use-keychain 加入）
#[cfg(unix)]
async fn authenticate_agent(handle: &mut Handle<Client>, user: &str) -> Result<AuthResult> {
    let agent = AgentClient::connect_env()
        .await
        .context("未找到运行中的 ssh-agent（SSH_AUTH_SOCK 未设置或无法连接）")?;
    try_agent_keys(handle, user, agent).await
}

/// 逐个试 agent 里的密钥；成功或 partial_success（还要二次验证）就停
async fn try_agent_keys<S>(handle: &mut Handle<Client>, user: &str, mut agent: AgentClient<S>) -> Result<AuthResult>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut last = AuthResult::Failure { remaining_methods: MethodSet::empty(), partial_success: false };
    for identity in agent.request_identities().await? {
        let key = identity.public_key().into_owned();
        let hash = rsa_hash(handle, key.algorithm()).await?;
        last = handle.authenticate_publickey_with(user, key, hash, &mut agent).await?;
        if matches!(last, AuthResult::Success | AuthResult::Failure { partial_success: true, .. }) {
            break;
        }
    }
    Ok(last)
}

fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix("~"), dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}
