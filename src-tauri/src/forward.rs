//! 工具箱的云端端口映射。每台开了工具箱的主机一个后台任务守着端口：
//! 能免交互登录的主机单独起一条 SSH 连接只做转发，终端/对话的连接重连、被替换都碰不到端口；
//! 登录要验证码（或密码没保存）的主机借用终端/对话那条连接，那条换了就跟着换。
//! 端口被占（比如服务器上还留着没发现已断的旧会话）时隔一会儿重试，旧会话一释放就接上
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Manager};
use tokio::sync::Notify;

use crate::AppState;
use crate::ssh::{self, Conn, Credentials, Forward, ForwardState, NeedPrompt, NeedSecret, UnknownHostKey};

/// 检查连接还在不在、该不该停的间隔
const TICK: Duration = Duration::from_secs(3);
/// 端口申请失败后的重试间隔
const RETRY_BIND: Duration = Duration::from_secs(10);
/// 独立连接连不上时从 2 秒起翻倍重连，最长隔这么久
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// 云端端口登记命令最多等这么久
const MARK_TIMEOUT: Duration = Duration::from_secs(30);
/// 登记没写成（锁超时、命令失败）的端口随下一轮重试补写，最多补这么多轮
const MARK_RETRIES: u32 = 3;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// own：独立连接；shared：借用终端/对话的连接；空串：还没连上
    pub mode: &'static str,
    /// 没连上时的原因
    pub note: Option<String>,
    pub forwards: Vec<ForwardState>,
}

struct Job {
    stop: Arc<Notify>,
    /// 已叫停：正在跑的申请不再往连接上登记新目标
    halted: Arc<AtomicBool>,
    status: Arc<Mutex<Status>>,
    /// 正在用的连接：叫停时先同步删掉它上面的本机登记，不等远端撤销
    conn: Arc<Mutex<Option<Arc<Conn>>>>,
    /// 叫停时取走去等它结束
    task: Option<JoinHandle<()>>,
}

pub struct Forwarders {
    app: AppHandle,
    /// 叫停的任务撤完端口才移出：这期间 ensure 看到它在，不会另起一个和它抢同一连接上的端口
    jobs: Mutex<HashMap<String, Job>>,
    /// 每台主机一把锁：叫停、重启排队进行
    ops: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// 主机保存、删除及全局重建的收尾序号（ticket）：提交配置时领（主机的在连接池锁里），先后和提交顺序一致
    tickets: std::sync::atomic::AtomicU64,
    /// 每台主机已执行过的最大收尾序号：序号更小的收尾是过期的（更新的提交已经收尾过），直接跳过
    applied: Mutex<HashMap<String, u64>>,
}

impl Forwarders {
    pub fn new(app: AppHandle) -> Self {
        Self { app, jobs: Mutex::default(), ops: Mutex::default(), tickets: Default::default(), applied: Mutex::default() }
    }

    /// 领一个收尾序号：主机保存、删除在连接池锁里提交配置时调用，之后的 restart / halt_retired 带上它
    pub fn ticket(&self) -> u64 {
        self.tickets.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// 在操作锁里调用：这次收尾是不是过期的；不是就记为已执行
    fn claim(&self, host_id: &str, ticket: u64) -> bool {
        let mut applied = self.applied.lock().unwrap();
        if applied.get(host_id).is_some_and(|&t| t > ticket) {
            return false;
        }
        applied.insert(host_id.to_string(), ticket);
        true
    }

    fn op_lock(&self, host_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.ops.lock().unwrap().entry(host_id.to_string()).or_default().clone()
    }

    /// 没在跑就启动；已在跑（含正在停止、还没撤完端口的）不动它
    pub fn ensure(&self, host_id: &str) {
        let mut jobs = self.jobs.lock().unwrap();
        if jobs.contains_key(host_id) {
            return;
        }
        let (stop, status, conn) = (Arc::new(Notify::new()), Arc::new(Mutex::new(Status::default())), Arc::new(Mutex::new(None)));
        let halted = Arc::new(AtomicBool::new(false));
        let task = tauri::async_runtime::spawn(run(
            self.app.clone(),
            host_id.to_string(),
            stop.clone(),
            halted.clone(),
            status.clone(),
            conn.clone(),
        ));
        jobs.insert(host_id.to_string(), Job { stop, halted, status, conn, task: Some(task) });
    }

    /// 主机已删除：停掉并等它撤完端口。带删除时领的序号，之前提交、迟到的保存收尾不会再把它起起来；
    /// 删除本身过期了（之后同 id 的保存把它恢复、已收尾起了转发）就什么都不动
    pub async fn halt_retired(&self, host_id: &str, ticket: u64) {
        let _op = self.op_lock(host_id).lock_owned().await;
        if self.claim(host_id, ticket) {
            self.halt_locked(host_id).await;
        }
    }

    /// 任务发现自己的主机已删除时调用：在操作锁里核对确实读到列表且没有这台，才从任务表撤掉
    /// （期间同 id 不会再被保存回来，见 HostStore::save；核对仍防读失败误撤）
    async fn drop_deleted(&self, host_id: &str) {
        let _op = self.op_lock(host_id).lock_owned().await;
        let state = self.app.state::<AppState>();
        if state.hosts.list().is_ok_and(|list| list.iter().all(|h| h.id != host_id)) {
            self.halt_locked(host_id).await;
        }
    }

    /// 先置停止标志再当场删它的本机登记（之后的申请不会再登记），再通知任务去撤远端监听
    fn stop_now(job: &Job) {
        job.halted.store(true, Ordering::SeqCst);
        if let Some(c) = job.conn.lock().unwrap().take() {
            c.drop_targets(&job.halted);
        }
        job.stop.notify_one();
    }

    /// 撤完才从任务表移出，期间占着位置
    async fn halt_locked(&self, host_id: &str) -> bool {
        let task = {
            let mut jobs = self.jobs.lock().unwrap();
            let Some(job) = jobs.get_mut(host_id) else { return false };
            Self::stop_now(job);
            job.task.take()
        };
        if let Some(t) = task {
            let _ = t.await;
        }
        self.jobs.lock().unwrap().remove(host_id);
        true
    }

    /// 主机配置改了：之前在跑、设了随应用启动、或已经连着这台主机的，按新配置重来。配置在锁里现读，不用调用方的快照。
    /// ticket：主机保存、删除及全局设置（restart_all）提交时领的序号（见 ticket）。更新的提交已经收尾过，这次就是过期的，直接返回，
    /// 不停任务、不断开现有通道；不过期就一定停掉重建——凭据、跳板等主机记录之外的变化也照样生效。None 为不核对，总是重建。
    /// connected：作废连接前池里有它的连接（作废时池已清掉，光看池会漏掉开着终端、首次开 MCP 的主机）。
    /// 旧连接照样不复用：新任务能单独登录就自己连，要借用的等按新配置连上的连接
    pub async fn restart(&self, host_id: &str, connected: bool, ticket: Option<u64>) {
        let _op = self.op_lock(host_id).lock_owned().await;
        if ticket.is_some_and(|t| !self.claim(host_id, t)) {
            return;
        }
        let state = self.app.state::<AppState>();
        let was = self.halt_locked(host_id).await;
        let connected = connected || state.conns.lock().await.contains_key(host_id);
        match state.hosts.list().map(|list| list.into_iter().find(|h| h.id == host_id)) {
            Ok(Some(host)) => {
                if host.mcp && (was || connected || host.mcp_autostart) {
                    self.ensure(host_id);
                }
            }
            // 读到了列表、确实没有这台：已删除，停掉就好，不起重试任务（全局重建和删除收尾交错时，
            // 删除的那次可能因过期被跳过，这里不能把它当读失败再起一个反复读已删记录的任务）
            Ok(None) => {}
            // 读不到配置（读失败）：之前在跑的、或连着的
            // （保存前就连着、可能刚首次开了 MCP）照样起，新任务自己读配置，读不到就在状态里显示原因、
            // 隔一会儿重试，配置恢复后按最新配置接上；配置里没开 MCP 的，任务读到后空转到下次重建
            Err(e) => {
                if was || connected {
                    log::warn!("端口映射重建时读取主机 {host_id} 失败，稍后重试：{e:#}");
                    self.ensure(host_id);
                }
            }
        }
    }

    /// 工具箱或端口设置改了：在跑的全部按新配置重来。
    /// 本机登记当场删掉再返回（停用的工具保存完就不再接新连接），远端撤销和重新申请在后台。
    /// 调用方持设置写锁、新设置已落盘（之后起的任务都读到新设置）。后台重建也带序号：在当场叫停之后领，
    /// 之后某台主机的保存收尾已按最新设置重建过的，迟到的这次跳过，不再断开它
    pub fn restart_all(&self) {
        let (ids, ticket): (Vec<String>, u64) = {
            let jobs = self.jobs.lock().unwrap();
            jobs.values().for_each(Self::stop_now);
            (jobs.keys().cloned().collect(), self.ticket())
        };
        let app = self.app.clone();
        // 各主机并行：停用的工具在所有主机上尽快撤掉，不排在前面主机的远端撤销后面
        tauri::async_runtime::spawn(async move {
            let state = &*app.state::<AppState>();
            // 读不到配置的由 restart 照样重起，新任务自己重试读配置
            futures_util::future::join_all(ids.iter().map(|id| state.forwarders.restart(id, false, Some(ticket)))).await;
        });
    }

    pub fn status(&self) -> Vec<(String, Status)> {
        let jobs = self.jobs.lock().unwrap();
        // 正在停止的不算在跑
        jobs.iter()
            .filter(|(_, j)| !j.halted.load(Ordering::SeqCst))
            .map(|(id, j)| (id.clone(), j.status.lock().unwrap().clone()))
            .collect()
    }
}

/// 等一段时间；期间被叫停返回 true
async fn wait(stop: &Notify, d: Duration) -> bool {
    tokio::time::timeout(d, stop.notified()).await.is_ok()
}

/// 云主机上的端口登记：~/.cache/ccws/fwd-<端口> 记着替本机占着这个端口的 sshd 会话进程
/// （pid、启动时刻、哪台电脑）。sshd 会话进程不可转储，普通用户查不到谁占着端口，只能自己记。
/// exec 通道里 shell 的 $PPID 就是这条连接的 sshd 会话进程
const MARK_DIR: &str = "~/.cache/ccws";
/// 进程启动时刻（/proc/pid/stat 第 22 列），防 pid 被复用后误杀
const START_OF: &str = "sed 's/.*) //' /proc/$1/stat | cut -d' ' -f20";
/// 登记命令写到 stderr 的跳过原因
const NO_FLOCK: &str = "ccws-no-flock";
const LOCK_FAIL: &str = "ccws-lock-fail";
/// 建目录、读进程信息或写入替换失败的端口
const WRITE_FAIL: &str = "ccws-mark-fail";
/// 登记部分走完的标记（写到 stdout）
const MARK_DONE: &str = "ccws-mark-done";

/// 本机标识：首次运行随机生成、存在本机专用的数据目录里（计算机名可能重名，两台同名电脑连同一账号会互相误认；
/// 漫游配置目录会被同步到别的电脑，也不能放）。
/// 只有十六进制字符，直接拼进云端命令
static DEVICE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// 启动时读取或生成本机标识
pub fn init_device(local_dir: &std::path::Path) {
    let path = local_dir.join("device-id");
    let saved = std::fs::read_to_string(&path).unwrap_or_default().trim().to_string();
    let id = if saved.len() == 32 && saved.bytes().all(|b| b.is_ascii_hexdigit()) {
        saved
    } else {
        let id = uuid::Uuid::new_v4().simple().to_string();
        if let Err(e) = std::fs::write(&path, &id) {
            log::warn!("保存本机标识失败：{e}");
        }
        id
    };
    let _ = DEVICE.set(id);
}

fn machine() -> &'static str {
    DEVICE.get().map_or("unknown", String::as_str)
}

/// 记下这些端口现在由本连接的 sshd 会话占着（连同本机的属主：进程号-连接编号）；顺带取云主机时区，命令输出里的时间按它换算。
/// 远端先等 stdin 里的 go 再写。命令和通道交给后台（exec_gated）：cancel（叫停、超时）先到时这里不等了、置取消标志，
/// 还没放行的不再放行，通道由后台关掉。
/// 每条登记带一个本机序号：同一台电脑上，序号小的不覆盖序号大的；比较和替换在 flock 锁里一起做，
/// 旧任务的写入就算在途、晚到，也盖不掉之后新任务写的（同一主机的新任务要等旧任务退出才起，序号一定更大）。
/// 换电脑不比较：两台电脑的序号不相干，能申请到端口说明前一个已经释放。
/// 返回没登记成、值得再试的端口（锁超时、命令失败或没等到结果）；云端没有 flock 的不算
async fn mark(conn: &Arc<Conn>, host_id: &str, ports: &[u16], cancel: impl std::future::Future<Output = ()>) -> Vec<u16> {
    let all = ports.to_vec();
    let ports = ports.iter().map(u16::to_string).collect::<Vec<_>>().join(" ");
    let seq = next_stamp();
    let me = machine();
    // 拿到锁才写：子 shell 里取锁，取不到（超时、出错）就跳过这个端口（exit 0 只退出子 shell）；
    // 云端没有 flock 就一个都不写。没登记的端口回收时认不出，照常报冲突，不会误杀。
    // 跳过的原因写到 stderr，本机记日志。建目录、写入替换失败的端口逐个报 WRITE_FAIL；
    // 走完登记才输出 MARK_DONE，没有它（没放行、中途退出）就当全部没写成。最后的时区查询不影响判断
    let cmd = format!(
        "read go && [ \"$go\" = go ] || exit 1; st() {{ {START_OF}; }}; d={MARK_DIR}; \
         if ! command -v flock >/dev/null; then echo {NO_FLOCK} >&2; \
         elif ! mkdir -p $d || ! s=$(st $PPID) || [ -z \"$s\" ]; then for p in {ports}; do echo \"{WRITE_FAIL} $p\" >&2; done; \
         else for p in {ports}; do f=$d/fwd-$p; ( \
         flock -w 5 9 || {{ echo \"{LOCK_FAIL} $p\" >&2; exit 0; }}; \
         read _ _ who _ t _ 2>/dev/null < $f && [ \"$who\" = {me} ] && [ \"$t\" -gt {seq} ] 2>/dev/null && exit 0; \
         {{ echo \"$PPID $s {me} {} {seq}\" > $f.$$ && mv -f $f.$$ $f; }} || {{ rm -f $f.$$; echo \"{WRITE_FAIL} $p\" >&2; }} \
         ) 9>$f.lock || echo \"{WRITE_FAIL} $p\" >&2; done; fi; echo {MARK_DONE}; date +%z",
        conn.owner()
    );
    let cancelled = Arc::new(AtomicBool::new(false));
    let done = conn.exec_gated(cmd, b"go\n", cancelled.clone());
    tokio::select! {
        r = done => match r {
            Ok(Ok(out)) => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                if let Some(z) = stdout.lines().last() {
                    crate::mcp::set_host_offset(host_id, z);
                }
                if !stdout.lines().any(|l| l == MARK_DONE) {
                    log::warn!("云端端口登记命令没有执行完，稍后补登记");
                    return all;
                }
                let err = String::from_utf8_lossy(&out.stderr);
                if err.contains(NO_FLOCK) {
                    log::warn!("云主机没有 flock，不登记云端端口；端口被本机旧会话占着时不会自动回收");
                }
                let mut failed: Vec<u16> = err
                    .lines()
                    .filter_map(|l| {
                        let (why, p) = l.split_once(' ')?;
                        let p = p.trim().parse::<u16>().ok()?;
                        match why {
                            LOCK_FAIL => log::warn!("云端端口 {p} 的登记锁 5 秒没拿到，稍后补登记"),
                            WRITE_FAIL => log::warn!("云端端口 {p} 的登记没写进去，稍后补登记"),
                            _ => return None,
                        }
                        Some(p)
                    })
                    .collect();
                failed.dedup();
                failed
            }
            Ok(Err(e)) => {
                log::warn!("登记云端端口失败，稍后补登记：{e:#}");
                all
            }
            Err(_) => all,
        },
        _ = cancel => {
            cancelled.store(true, Ordering::SeqCst);
            all
        }
    }
}

/// 云端登记的序号：取当前毫秒数，但至少比上一个大 1，系统时间回拨也只增不减。
/// 跨应用重启靠时钟：旧进程已退出，它的连接和远端命令随之结束
fn next_stamp() -> u64 {
    static LAST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let prev = LAST.try_update(Ordering::SeqCst, Ordering::SeqCst, |last| Some(now.max(last + 1))).unwrap();
    now.max(prev + 1)
}

/// 端口申请失败时调用：登记的是本机、另一条连接，那个 sshd 进程还在，且本机确认那条连接已经不在了
/// （属于本进程但已释放，或登记它的本机进程已退出），才结束它。别的电脑、别的程序、还健康或确认不了的都不碰，
/// 照常报端口冲突。返回是否结束了旧会话
async fn reclaim(conn: &Arc<Conn>, port: u16) -> bool {
    let check = format!(
        "st() {{ {START_OF}; }}; read pid s who owner _ < {MARK_DIR}/fwd-{port} || exit 1; \
         [ \"$who\" = {} ] && [ \"$pid\" != \"$PPID\" ] && [ \"$(st $pid)\" = \"$s\" ] || exit 1; \
         case $(cat /proc/$pid/comm) in sshd*) ;; *) exit 1;; esac; echo \"$pid $s $owner\"",
        machine()
    );
    let Ok(o) = conn.exec(&check, None).await else { return false };
    let out = String::from_utf8_lossy(&o.stdout).into_owned();
    let mut it = out.split_whitespace();
    let (Some(pid), Some(start), Some(owner)) = (it.next(), it.next(), it.next()) else { return false };
    let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if o.code != 0 || !numeric(pid) || !numeric(start) {
        return false;
    }
    let owner = owner.to_string();
    if !tokio::task::spawn_blocking(move || ssh::owner_gone(&owner)).await.unwrap_or(false) {
        return false;
    }
    // 再核对一次启动时刻再结束，防 pid 刚好被复用
    let kill = format!("st() {{ {START_OF}; }}; [ \"$(st {pid})\" = {start} ] && kill {pid}");
    match conn.exec(&kill, None).await {
        Ok(o) if o.code == 0 => {
            log::warn!("云端端口 {port} 被本机已断开的旧会话占着，已结束它（PID {pid}）");
            true
        }
        _ => false,
    }
}

/// 申请一个云端端口；被本机以前留下的旧会话占着就结束它再申请，不干等服务器回收
async fn bind(conn: &Arc<Conn>, f: &Forward, halted: &Arc<AtomicBool>) -> anyhow::Result<()> {
    let mut r = conn.forward(f, halted).await;
    if r.is_err() && !halted.load(Ordering::SeqCst) && reclaim(conn, f.remote_port).await {
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_millis(400)).await;
            r = conn.forward(f, halted).await;
            if r.is_ok() {
                break;
            }
        }
    }
    r
}

fn ptr(c: &Arc<Conn>) -> usize {
    Arc::as_ptr(c) as usize
}

async fn run(
    app: AppHandle,
    host_id: String,
    stop: Arc<Notify>,
    halted: Arc<AtomicBool>,
    status: Arc<Mutex<Status>>,
    current: Arc<Mutex<Option<Arc<Conn>>>>,
) {
    let state = app.state::<AppState>();
    let set = |mode: &'static str, note: Option<String>, forwards: Vec<ForwardState>| {
        *status.lock().unwrap() = Status { mode, note, forwards };
    };
    let mut backoff = Duration::from_secs(2);
    // 独立连接登录需要用户参与时改借终端/对话的连接
    let mut borrow = false;
    // 因密码没保存或主机密钥没确认而改借的：记下当时池里的连接，用户重新登录（可能顺手保存了密码、
    // 确认了密钥）换了新连接后再试一次独立连接。要验证码的不再试，免得每次都多问一遍
    let mut retry_own_after: Option<usize> = None;
    loop {
        // 读不到配置不退出：退出了任务表里还占着位置，配置恢复后也起不来。原因显示在状态里，隔一会儿再读
        let host = match state.hosts.list().map(|list| list.into_iter().find(|h| h.id == host_id)) {
            Ok(Some(h)) => h,
            // 主机已删除：不建转发；请任务表把自己撤掉（在操作锁里再核对一次）。那次核对读配置失败就撤不成，
            // 所以不干等叫停：隔一会儿再核对、再请求撤除，直到被叫停移出任务表
            Ok(None) => {
                set("", Some("主机已删除".into()), vec![]);
                let (app, id) = (app.clone(), host_id.clone());
                tauri::async_runtime::spawn(async move { app.state::<AppState>().forwarders.drop_deleted(&id).await });
                if wait(&stop, RETRY_BIND).await {
                    return;
                }
                continue;
            }
            Err(e) => {
                set("", Some(format!("读取主机配置失败，{} 秒后重试：{e:#}", RETRY_BIND.as_secs())), vec![]);
                if wait(&stop, RETRY_BIND).await {
                    return;
                }
                continue;
            }
        };
        let list = crate::host_forwards(&state, &host);
        if list.is_empty() {
            set("", None, vec![]);
            stop.notified().await;
            return;
        }
        let conn = if borrow {
            match crate::alive_conn(&state, &host_id).await {
                Some(c) if retry_own_after.is_some_and(|p| p != ptr(&c)) => {
                    (borrow, retry_own_after) = (false, None);
                    continue;
                }
                Some(c) => c,
                None => {
                    set("", Some("这台主机登录要输入验证码或密码，不能单独连接；打开终端或对话后借用它的连接".into()), vec![]);
                    if wait(&stop, TICK).await {
                        return;
                    }
                    continue;
                }
            }
        } else {
            // 连不上的主机 TCP 握手要等很久，期间被叫停直接退出
            let creds = Credentials::default();
            let r = tokio::select! {
                r = ssh::connect(&state.hosts, &state.known_hosts, &host, None, &creds, None) => r,
                _ = stop.notified() => return,
            };
            match r {
                Ok(c) => {
                    backoff = Duration::from_secs(2);
                    Arc::new(c)
                }
                Err(e) if e.is::<NeedPrompt>() => {
                    borrow = true;
                    continue;
                }
                Err(e) if e.is::<NeedSecret>() || e.is::<UnknownHostKey>() => {
                    borrow = true;
                    retry_own_after = Some(state.conns.lock().await.get(&host_id).map_or(0, ptr));
                    continue;
                }
                Err(e) => {
                    set("", Some(format!("连接失败，{} 秒后重试：{e:#}", backoff.as_secs())), vec![]);
                    if wait(&stop, backoff).await {
                        return;
                    }
                    backoff = (backoff * 2).min(BACKOFF_MAX);
                    continue;
                }
            }
        };

        *current.lock().unwrap() = Some(conn.clone());
        let mode = if borrow { "shared" } else { "own" };
        let mut states: Vec<ForwardState> = list
            .iter()
            .map(|f| ForwardState {
                name: f.name.clone(),
                remote_port: f.remote_port,
                target: format!("{}:{}", f.target_host, f.target_port),
                error: Some(String::new()),
            })
            .collect();
        let mut next_bind = Instant::now();
        // 已建好、登记还没写成的端口，和下一轮申请一起补登记（监听不重新申请）
        // 补登记次数按端口各记各的：新端口第一次失败不占别的端口的次数
        let (mut unmarked, mut mark_tries) = (Vec::<u16>::new(), HashMap::<u16, u32>::new());
        let stopped = loop {
            if Instant::now() >= next_bind && (states.iter().any(|s| s.error.is_some()) || !unmarked.is_empty()) {
                // 各端口同时申请：每条要一个来回，跨境链路上逐条排队，工具多时要好几秒
                let mut jobs = tokio::task::JoinSet::new();
                for (i, f) in list.iter().enumerate().filter(|(i, _)| states[*i].error.is_some()) {
                    let (conn, f, halted) = (conn.clone(), f.clone(), halted.clone());
                    jobs.spawn(async move { (i, bind(&conn, &f, &halted).await) });
                }
                let mut bound = vec![];
                // 申请期间也听停止信号：被叫停就不等了，下面清理时所有端口都撤一遍
                let interrupted = tokio::select! {
                    _ = async {
                        while let Some(done) = jobs.join_next().await {
                            let Ok((i, r)) = done else { continue };
                            let f = &list[i];
                            if r.is_ok() {
                                bound.push(f.remote_port);
                            }
                            states[i].error = r.err().map(|e| {
                                format!(
                                    "云端端口 {} 申请失败：{e:#}。可能被占用（本机开着另一个 cc-remote-station、另一台电脑连着这台主机，或服务器上别的程序在用；关掉另一个，或在这台主机的「MCP 工具」里换端口），或服务器禁止转发。每 {} 秒自动重试",
                                    f.remote_port,
                                    RETRY_BIND.as_secs()
                                )
                            });
                        }
                    } => false,
                    _ = stop.notified() => true,
                };
                if interrupted {
                    // 等申请任务全部退出（取消后很快）再撤远端，免得撤完又有申请落地
                    jobs.abort_all();
                    while jobs.join_next().await.is_some() {}
                    break true;
                }
                // 云端登记是一条远端命令，可能迟迟不结束：限时，期间被叫停就放弃。取消交给 mark 自己处理
                // （关通道、不放行），不能在这里直接丢掉它
                bound.append(&mut unmarked);
                if !bound.is_empty() {
                    let cancel = async {
                        tokio::select! {
                            _ = stop.notified() => {}
                            _ = tokio::time::sleep(MARK_TIMEOUT) => {}
                        }
                    };
                    unmarked = mark(&conn, &host_id, &bound, cancel).await;
                    // 叫停时先置标志再通知：通知被上面用掉了也看得到
                    if halted.load(Ordering::SeqCst) {
                        break true;
                    }
                    mark_tries.retain(|p, _| unmarked.contains(p));
                    unmarked.retain(|p| {
                        let n = mark_tries.entry(*p).or_default();
                        *n += 1;
                        if *n > MARK_RETRIES {
                            log::warn!("云端端口 {p} 补登记 {MARK_RETRIES} 次仍没写成，放弃；转发照常可用");
                            mark_tries.remove(p);
                            return false;
                        }
                        true
                    });
                }
                next_bind = Instant::now() + RETRY_BIND;
                set(mode, None, states.clone());
            }
            if wait(&stop, TICK).await {
                break true;
            }
            let replaced = borrow && !state.conns.lock().await.get(&host_id).is_some_and(|c| Arc::ptr_eq(c, &conn));
            if replaced || conn.handle.is_closed() {
                break false;
            }
        };
        // 所有端口一起撤：失败的也撤，申请超时或中途叫停的可能在云端留了监听（本来没有的，云端回个拒绝而已）。
        // 先删本机登记（不再接新连接、已有的断开）再放掉 current：反过来的话，夹在中间的叫停拿不到连接，
        // 保存返回时旧目标还在接连接。远端撤销再慢也不耽误本机这头
        conn.drop_targets(&halted);
        *current.lock().unwrap() = None;
        futures_util::future::join_all(list.iter().map(|f| conn.unforward(f.remote_port, &halted))).await;
        if !borrow {
            let _ = conn.handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
        }
        if stopped {
            return;
        }
        set("", Some("连接断开，正在重连".into()), vec![]);
    }
}
