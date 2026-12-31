mod chat;
mod desktop;
mod forward;
mod hosts;
mod mcp;
mod preview;
mod proxy;
mod settings;
mod ssh;
mod ssh_config;
mod terminal;
mod update;

use anyhow::{Context, anyhow};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;

use hosts::{Host, HostStore, HostTool};
use settings::{BUILTIN_NAME, Settings, Source, ToolboxItem};
use ssh::{Conn, Credentials, Forward, NeedSecret, TrustedKey, UnknownHostKey};
use terminal::{Input, TermHandle};

pub struct AppState {
    hosts: HostStore,
    known_hosts: PathBuf,
    settings: Arc<RwLock<Settings>>,
    settings_path: PathBuf,
    /// 前端界面偏好（终端外观、快捷命令等），原样存取的 JSON
    ui_prefs_path: PathBuf,
    /// 历史会话缓存的默认目录（设置里没指定时用）
    cache_default: PathBuf,
    /// 内置 MCP 服务在本机监听的端口（本机程序用）
    mcp_port: u16,
    /// 内置 MCP 服务只收 SSH 反向转发连接的端口：工具箱映射都接到这里
    mcp_forward_port: u16,
    /// MCP 的白名单/审计/备份，界面用它查看记录和恢复备份
    guard: Arc<mcp::Guard>,
    /// MCP 工具箱：管理本机 stdio 子进程、测试连接
    toolbox: Arc<mcp::Toolbox>,
    /// 按主机复用连接：同一台主机的终端、对话走同一条 SSH 连接
    conns: tokio::sync::Mutex<HashMap<String, Arc<Conn>>>,
    /// 工具箱端口映射：每台主机一个后台任务，能单独登录的走自己的连接
    forwarders: forward::Forwarders,
    /// 每台主机一把「正在建连接」的锁：同一台不重复连，不同主机互不阻塞
    connecting: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// 每台主机的配置版本：保存、删除时加一（在 conns 锁里），按旧配置连上的连接不再入池
    host_gen: Mutex<HashMap<String, u64>>,
    /// 登录中途的验证码等输入：弹窗问用户
    prompter: ssh::Prompter,
    /// 云端执行本机命令前的弹窗确认
    approvals: Arc<mcp::Approvals>,
    terminals: Mutex<HashMap<String, TermHandle>>,
    /// 图形对话进程（chat id → stdin 写入端）
    chats: Mutex<HashMap<String, chat::ChatHandle>>,
    /// 正在启动的对话进程：id → （主机，它继续的会话）
    chat_launching: Mutex<HashMap<String, (String, Option<String>)>>,
    /// 没确认退出的对话进程写过的（主机，会话）：交接时要用户确认，确认后才清掉
    chat_unconfirmed: Mutex<std::collections::HashSet<(String, String)>>,
}

/// 前端靠 code 区分需要弹窗处理的情况（确认主机密钥、输入密码）和普通失败
#[derive(Debug, Serialize)]
#[serde(tag = "code", rename_all = "camelCase")]
enum CmdError {
    HostKeyUnknown { host: String, port: u16, fingerprint: String },
    #[serde(rename_all = "camelCase")]
    NeedSecret { host_id: String, secret_key: String, host_name: String, kind: String, wrong: bool },
    /// 主机配置已保存、后续步骤（写凭据）失败：带回保存后的主机
    PartlySaved { saved: Host, message: String },
    Failed { message: String },
}

impl<E: Into<anyhow::Error>> From<E> for CmdError {
    fn from(e: E) -> Self {
        let e = e.into();
        if let Some(k) = e.downcast_ref::<UnknownHostKey>() {
            return CmdError::HostKeyUnknown { host: k.host.clone(), port: k.port, fingerprint: k.fingerprint.clone() };
        }
        if let Some(n) = e.downcast_ref::<NeedSecret>() {
            return CmdError::NeedSecret {
                host_id: n.host_id.clone(),
                secret_key: n.secret_key.clone(),
                host_name: n.host_name.clone(),
                kind: n.kind.to_string(),
                wrong: n.wrong,
            };
        }
        CmdError::Failed { message: format!("{e:#}") }
    }
}

type CmdResult<T> = Result<T, CmdError>;

async fn alive_conn(state: &AppState, host_id: &str) -> Option<Arc<Conn>> {
    let conn = state.conns.lock().await.get(host_id).cloned()?;
    if conn.alive().await {
        return Some(conn);
    }
    // 已断：从表里去掉（探测期间可能已被别人换成新连接，只删同一条）
    let mut conns = state.conns.lock().await;
    if conns.get(host_id).is_some_and(|c| Arc::ptr_eq(c, &conn)) {
        conns.remove(host_id);
    }
    None
}

/// 取该主机已有的连接，没有（或已断）就新建；返回的 bool 表示是否新建。
/// 建连接（含等用户输验证码）只锁这一台主机：同主机的其他标签排队复用同一条连接，别的主机不受影响
async fn get_or_connect(
    state: &AppState,
    host_id: &str,
    trust: Option<&TrustedKey>,
    creds: &Credentials,
) -> anyhow::Result<(Arc<Conn>, bool)> {
    if let Some(c) = alive_conn(state, host_id).await {
        return Ok((c, false));
    }
    let gate = state.connecting.lock().unwrap().entry(host_id.to_string()).or_default().clone();
    let _connecting = gate.lock().await;
    // 排队期间可能已经有人连上了
    if let Some(c) = alive_conn(state, host_id).await {
        return Ok((c, false));
    }
    let version = host_gen(state, host_id);
    let host = state.hosts.get(host_id)?;
    let conn = Arc::new(ssh::connect(&state.hosts, &state.known_hosts, &host, trust, creds, Some(&state.prompter)).await?);
    // 连接期间主机被保存了：这条是按旧配置连的，只给这次打开用，不入池
    if pool_conn(state, host_id, version, &conn).await && host.mcp {
        state.forwarders.ensure(host_id);
    }
    Ok((conn, true))
}

/// 主机的配置版本（只增不减）
fn host_gen(state: &AppState, host_id: &str) -> u64 {
    state.host_gen.lock().unwrap().get(host_id).copied().unwrap_or(0)
}

/// 配置版本还是读配置时那个才入池，返回是否入池
async fn pool_conn(state: &AppState, host_id: &str, version: u64, conn: &Arc<Conn>) -> bool {
    let mut conns = state.conns.lock().await;
    let fresh = host_gen(state, host_id) == version;
    if fresh {
        conns.insert(host_id.to_string(), conn.clone());
    }
    fresh
}

/// 主机连接配置改了、或被删除：旧连接移出池，在途的按旧配置连上也不再入池（新开的标签按新配置连，已开的照常用旧连接）。
/// 经它跳转的主机（多级跳板也算）一并作废，它们的连接是经旧跳板建的。
/// 调用方持连接池锁，并在同一把锁里完成配置落盘：取连接要等这把锁，落盘和增代之间没有空档，
/// 读到新配置的请求不会再拿到旧连接（见 claude_mcp_apply 的版本检查）。
/// all：落盘那一刻的完整列表（含经它跳转的主机）。返回这台主机作废前是否连着，以及要按新配置重建转发的下游主机
/// （各自作废前是否连着）；重建要 await，调用方放锁后再做
fn retire_locked(state: &AppState, conns: &mut HashMap<String, Arc<Conn>>, host_id: &str, all: &[Host]) -> (bool, Vec<(String, bool)>) {
    let mut ids = vec![host_id.to_string()];
    while let Some(h) = all.iter().find(|h| !ids.contains(&h.id) && h.jump.as_ref().is_some_and(|j| ids.contains(j))) {
        ids.push(h.id.clone());
    }
    let mut gens = state.host_gen.lock().unwrap();
    let mut connected = Vec::new();
    for id in &ids {
        *gens.entry(id.clone()).or_default() += 1;
        if conns.remove(id).is_some() {
            connected.push(id.clone());
        }
    }
    let downstream = all.iter().filter(|h| h.id != host_id && ids.contains(&h.id)).map(|h| (h.id.clone(), connected.contains(&h.id))).collect();
    (connected.iter().any(|id| id == host_id), downstream)
}

/// 预连：能免交互登录就先把连接建好放进池里，打开终端/对话时直接复用（省掉握手、认证几个来回）。
/// 要验证码、密码没保存或主机密钥没确认的跳过，不弹窗；真打开时再走正常流程
#[tauri::command]
async fn host_preconnect(state: State<'_, AppState>, host_id: String) -> CmdResult<()> {
    if alive_conn(&state, &host_id).await.is_some() {
        return Ok(());
    }
    let gate = state.connecting.lock().unwrap().entry(host_id.clone()).or_default().clone();
    let _connecting = gate.lock().await;
    if alive_conn(&state, &host_id).await.is_some() {
        return Ok(());
    }
    let version = host_gen(&state, &host_id);
    let host = state.hosts.get(&host_id)?;
    match ssh::connect(&state.hosts, &state.known_hosts, &host, None, &Credentials::default(), None).await {
        Ok(c) => {
            let c = Arc::new(c);
            if pool_conn(&state, &host_id, version, &c).await {
                if host.mcp {
                    state.forwarders.ensure(&host_id);
                }
            } else {
                let _ = c.handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
            }
        }
        Err(e) => log::info!("预连 {} 跳过：{e:#}", host.name),
    }
    Ok(())
}

/// 主机用的工具；从没配过时只有内置工具
fn host_tools(host: &Host) -> Vec<HostTool> {
    host.tools.clone().unwrap_or_else(|| vec![HostTool { name: BUILTIN_NAME.into(), remote_port: None }])
}

/// 这台主机现在能不能用这个工具（内置服务按 BUILTIN_NAME 算）。经网关的映射都接到同一个本机端口，
/// 光靠映射挡不住：每个请求按发起主机的当前配置再查一次，取消共享后已开着的连接也立即生效
pub(crate) fn host_uses(host: &Host, name: &str) -> bool {
    host.mcp && host_tools(host).iter().any(|t| t.name == name)
}

/// 主机上某个工具实际转发用的云端端口：主机里改过的优先，否则用工具箱里的默认映射端口；工具已不在工具箱里时为 None
fn host_tool_port(s: &Settings, t: &HostTool) -> Option<u16> {
    let port = if t.name == BUILTIN_NAME {
        s.remote_port
    } else {
        s.toolbox.iter().find(|i| i.name == t.name)?.remote_port
    };
    Some(t.remote_port.unwrap_or(port))
}

/// 保存主机前校验：这台主机上转发的云端端口不能重复
fn check_host_tools(s: &Settings, host: &Host) -> anyhow::Result<()> {
    let mut ports = Vec::new();
    for t in host_tools(host) {
        let Some(port) = host_tool_port(s, &t) else { continue };
        anyhow::ensure!(port >= 1024, "「{}」的云端端口要在 1024–65535 之间", t.name);
        anyhow::ensure!(!ports.contains(&port), "云端端口 {port} 重复了");
        ports.push(port);
    }
    Ok(())
}

/// 全局端口、工具箱默认端口改了：按候选设置重查每台开了工具箱的主机（主机里单独改过端口的和新默认值可能撞上），落盘前就拦下
fn check_all_hosts(state: &AppState, next: &Settings) -> anyhow::Result<()> {
    for h in state.hosts.list()?.iter().filter(|h| h.mcp) {
        check_host_tools(next, h).map_err(|e| anyhow!("主机「{}」：{e:#}", h.name))?;
    }
    Ok(())
}
/// 启动时迁移早先没记登录身份的「总是允许」：补成主机此刻的身份（之前对这条记录的任何身份都生效，补上只会收窄）；
/// 主机已删除的去掉（宁可再问一次）。读不到主机列表（没权限、格式错误等）就整个跳过、什么都不改，下次启动再迁移，
/// 不会把读失败当成主机都删了而丢掉授权。没迁移、没存成都不影响：授权按身份精确匹配，空身份的主机授权不会放行；
/// 期间换身份保存会先把这台的空身份条目钉到旧身份并落盘（见 host_save）
fn migrate_grants(settings: &RwLock<Settings>, path: &std::path::Path, hosts: &HostStore) {
    let mut s = settings.write().unwrap();
    if !s.privacy.grants.iter().any(|g| !g.host.is_empty() && g.login.is_empty()) {
        return;
    }
    let list = match hosts.list() {
        Ok(list) => list,
        Err(e) => {
            log::warn!("读取主机列表失败，「总是允许」的登录身份迁移推迟到下次启动：{e:#}");
            return;
        }
    };
    s.privacy.grants.retain_mut(|g| {
        if g.host.is_empty() || !g.login.is_empty() {
            return true;
        }
        list.iter().find(|h| h.id == g.host).map(|h| g.login = h.login_key()).is_some()
    });
    if let Err(e) = s.save(path) {
        log::warn!("迁移「总是允许」的登录身份后保存设置失败：{e:#}");
    }
}

/// 主机用的工具各自的端口映射：内置工具和本机命令接到内置服务，HTTP 条目接到它自己的 host:port。
/// 未开启工具箱的主机、已停用或已删除的条目不建转发
fn host_forwards(state: &AppState, host: &Host) -> Vec<Forward> {
    if !host.mcp {
        return vec![];
    }
    let s = state.settings.read().unwrap();
    let local = |name: &str, remote_port: u16| Forward {
        name: name.to_string(),
        remote_port,
        target_host: "127.0.0.1".into(),
        target_port: state.mcp_forward_port,
    };
    let mut list = Vec::new();
    for t in host_tools(host) {
        let Some(port) = host_tool_port(&s, &t) else { continue };
        if t.name == BUILTIN_NAME {
            list.push(local(&t.name, port));
            continue;
        }
        let Some(item) = s.toolbox.iter().find(|i| i.enabled && i.name == t.name) else { continue };
        // 经隐私网关的映射到内置服务，由它转发；旧版 SSE 直接映射到服务自己的端口
        match &item.source {
            _ if mcp::via_gateway(item) => list.push(local(&t.name, port)),
            Source::Stdio { .. } => {}
            // 指向内置服务自己的不建：保存时已拦，这里防手改的配置
            Source::Http { url, .. } => match mcp::http_target(url) {
                Ok((target_host, target_port)) if !mcp::is_self(&target_host, target_port) => {
                    list.push(Forward { name: t.name, remote_port: port, target_host, target_port })
                }
                _ => {}
            },
        }
    }
    list
}
/// 会话名会拼进远端 shell 命令，只允许安全字符
fn check_session_name(name: &str) -> anyhow::Result<()> {
    let valid = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return Err(anyhow!("非法的 tmux 会话名: {name}"));
    }
    Ok(())
}

#[tauri::command]
fn hosts_list(state: State<AppState>) -> CmdResult<Vec<Host>> {
    Ok(state.hosts.list()?)
}

/// secret：None 不改；空串删除；否则写入系统凭据管理器（密码或私钥口令）。
/// 地址、端口、账号、认证方式或跳板改了才作废连接（新开的标签按新设置重连，已开的标签继续用旧连接直到关闭）；
/// 只改名字、分组、工具等的，池里的连接照常用。端口映射按新设置重建
#[tauri::command]
async fn host_save(state: State<'_, AppState>, host: Host, secret: Option<String>) -> CmdResult<Host> {
    // 落盘和作废旧连接在连接池锁里一起做（见 retire_locked）；主机的保存、删除都经这把锁，彼此也串行
    let mut conns = state.conns.lock().await;
    // 校验、授权清理和写入都在设置写锁里：全局端口、工具箱的保存（持写锁校验全部主机）只能整个排在前面或后面，不会各按旧配置通过。
    // 没落盘的失败（校验、读写配置）直接返回：主机配置没变、授权不缺，别的主机、这台的连接和转发都不动
    let saved = {
        let mut s = state.settings.write().unwrap();
        if host.mcp {
            check_host_tools(&s, &host)?;
        }
        // 要换登录身份：授权按登录身份精确匹配，记了旧身份的条目新身份本来就用不上；
        // 唯一的风险是磁盘上还留着没记身份的旧条目（启动迁移没存成），下次启动会被迁移给新身份。
        // 所以提交主机配置前只做不丢东西的一步：把这台主机没记身份的条目钉到旧身份并落盘（换身份就一定写，
        // 内存已迁移、磁盘没存成的借这次一并落盘），写不成就不保存主机。主机没保存成时旧身份照旧生效，
        // 这些授权本来就属于它，不用恢复；进程中途退出也不会丢授权。删掉旧身份的条目放到提交之后。
        // 旧记录用 HostStore::save 里读到、落盘时比对的同一份（读主机列表失败直接中止，不会当成新主机跳过）
        let s = &mut *s;
        // 新建的 id 由存储分配、已删除的记录不能按原 id 重新保存（见 HostStore::save），删除时留下的凭据、授权不会被新配置继承
        let saved = state.hosts.save(host, secret.as_deref(), |old, new| {
            if let Some(old) = old
                && !old.same_login(new)
            {
                let login = old.login_key();
                let mut next = s.clone();
                next.privacy.grants.iter_mut().filter(|g| g.host == new.id && g.login.is_empty()).for_each(|g| g.login = login.clone());
                next.save(&state.settings_path).context("写入这台主机旧登录身份的授权失败，主机没有保存")?;
                *s = next;
            }
            Ok(())
        })?;
        // 已换身份：旧身份的「总是允许」清掉（新身份匹配不上，留着只是换回旧身份时又生效）。
        // 先写副本、写成了才换进内存；没写成只记警告，留下的条目对新身份无效，之后可在列表里手动撤销
        if let Some(old) = saved.old.as_ref().filter(|o| !o.same_login(&saved.host)) {
            let login = saved.host.login_key();
            let mut next = s.clone();
            next.privacy.grants.retain(|g| g.host != old.id || g.login == login);
            if next.privacy.grants.len() != s.privacy.grants.len() {
                match next.save(&state.settings_path) {
                    Ok(()) => *s = next,
                    Err(e) => log::warn!("清除主机 {} 旧登录身份的授权失败（对新身份无效）：{e:#}", old.id),
                }
            }
        }
        saved
    };
    let host = saved.host;
    let reconnect = saved.old.as_ref().is_some_and(|o| !o.same_conn(&host));
    let (connected, downstream) =
        if reconnect { retire_locked(&state, &mut conns, &host.id, &saved.all) } else { (conns.contains_key(&host.id), vec![]) };
    // 收尾序号在连接池锁里领，先后和提交顺序一致：两次保存的收尾跑颠倒时，较早那次的发现自己过期就不动转发
    let ticket = state.forwarders.ticket();
    drop(conns);
    // 已落盘（新凭据没写成也算）：重建转发，独立转发不会还按旧配置跑（restart 现读最新配置，见 CCWS-045/052/054）。
    // 连接还在池里的（没改连接配置），借用连接的转发也能立刻起
    for (id, was) in downstream {
        state.forwarders.restart(&id, was, Some(ticket)).await;
    }
    state.forwarders.restart(&host.id, connected, Some(ticket)).await;
    if let Some(e) = saved.secret_err {
        // 带回已保存的主机：新建的拿到 id，表单重试时更新这一条，不会另建一条
        return Err(CmdError::PartlySaved {
            saved: host,
            message: format!("{:#}", e.context("主机配置已保存，但密码/口令没写进系统凭据管理器，可以重新保存再试，或下次连接时再输入")),
        });
    }
    Ok(host)
}

/// 批量导入：id 由存储分配，传入的 id 只是同批跳板引用的临时标记；整批一次落盘，失败什么都没写，重试不会重复。
/// 都是新主机，没有旧连接要作废；转发按新配置起（开了自动建立的才会马上建）
#[tauri::command]
async fn hosts_import(state: State<'_, AppState>, hosts: Vec<Host>) -> CmdResult<Vec<Host>> {
    let conns = state.conns.lock().await;
    let added = {
        let s = state.settings.read().unwrap();
        for h in hosts.iter().filter(|h| h.mcp) {
            check_host_tools(&s, h)?;
        }
        state.hosts.import(hosts)?
    };
    let ticket = state.forwarders.ticket();
    drop(conns);
    for h in &added {
        state.forwarders.restart(&h.id, false, Some(ticket)).await;
    }
    Ok(added)
}

/// 先删记录再作废连接（同在连接池锁里）：作废之后开始的连接读不到主机，之前开始的版本对不上，都入不了池。
/// 删成了才停转发：没删成什么都不动，转发不用恢复
#[tauri::command]
async fn host_delete(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let mut conns = state.conns.lock().await;
    let (all, secret_err) = state.hosts.delete(&id)?;
    let (_, downstream) = retire_locked(&state, &mut conns, &id, &all);
    let ticket = state.forwarders.ticket();
    drop(conns);
    // 带上删除的序号：删除前提交、收尾迟到的保存不会再把已删主机的转发起起来
    state.forwarders.halt_retired(&id, ticket).await;
    for (h, was) in downstream {
        state.forwarders.restart(&h, was, Some(ticket)).await;
    }
    // 命令任务、授权按 id + 登录身份认，删掉的主机不会再有来源能用上；授权条目留在列表里可手动撤销
    if let Some(e) = secret_err {
        return Err(e.context("主机已删除，但它保存的密码/口令没能从系统凭据管理器删掉").into());
    }
    Ok(())
}

/// secrets：弹窗里刚输入的密码/口令（按 NeedSecret 给的 secretKey）；remember 为 true 时认证成功后保存
#[tauri::command]
async fn terminal_open(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    cols: u32,
    rows: u32,
    trust: Option<TrustedKey>,
    secrets: Option<HashMap<String, String>>,
    remember: bool,
    session: Option<String>,
    on_data: Channel<InvokeResponseBody>,
) -> CmdResult<String> {
    if let Some(name) = &session {
        check_session_name(name)?;
    }
    let creds = Credentials { secrets: secrets.unwrap_or_default(), remember };
    let (conn, _) = get_or_connect(&state, &host_id, trust.as_ref(), &creds).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let dir = state.hosts.get(&host_id)?.dir;
    let tx = terminal::open(app, id.clone(), conn.clone(), cols, rows, session.as_deref(), dir.as_deref(), on_data).await?;
    add_terminal(&state, &id, TermHandle { tx, conn, session });
    Ok(id)
}

#[tauri::command]
async fn desktop_status(state: State<'_, AppState>, host_id: String) -> CmdResult<desktop::Status> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(desktop::status(&conn).await?)
}

#[tauri::command]
async fn desktop_start(state: State<'_, AppState>, host_id: String, width: u16, height: u16) -> CmdResult<()> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    if let Some(password) = desktop::start(&conn, width, height).await? {
        hosts::secret_set(&hosts::vnc_key(&host_id), &password)?;
    }
    Ok(())
}

#[tauri::command]
async fn desktop_stop(state: State<'_, AppState>, host_id: String, session: String) -> CmdResult<()> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(desktop::stop(&conn, &session).await?)
}

#[tauri::command]
fn desktop_password(host_id: String) -> CmdResult<Option<String>> {
    Ok(hosts::secret_get(&hosts::vnc_key(&host_id))?)
}

#[tauri::command]
fn desktop_password_save(host_id: String, password: String) -> CmdResult<()> {
    Ok(hosts::secret_set(&hosts::vnc_key(&host_id), &password)?)
}

#[tauri::command]
async fn desktop_reset_password(state: State<'_, AppState>, host_id: String, session: String) -> CmdResult<()> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let password = desktop::reset_password(&conn, &session).await?;
    Ok(hosts::secret_set(&hosts::vnc_key(&host_id), &password)?)
}

/// 连上主机的 VNC 会话；写入、关闭用 terminal_write / terminal_close
#[tauri::command]
async fn desktop_open(app: AppHandle, state: State<'_, AppState>, host_id: String, port: u16, on_data: Channel<InvokeResponseBody>) -> CmdResult<String> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let tx = desktop::open(app, id.clone(), conn.clone(), port, on_data).await?;
    add_terminal(&state, &id, TermHandle { tx, conn, session: None });
    Ok(id)
}

/// 登记刚连上的终端 / 桌面。转发任务可能在登记前就断开、已经做过移出：接收端关了就不留
fn add_terminal(state: &AppState, id: &str, handle: TermHandle) {
    let mut list = state.terminals.lock().unwrap();
    if !handle.tx.is_closed() {
        list.insert(id.to_string(), handle);
    }
}

/// 返回是否交给了还连着的终端 / 桌面
fn send(state: &AppState, id: &str, input: Input) -> bool {
    state.terminals.lock().unwrap().get(id).is_some_and(|t| t.tx.send(input).is_ok())
}

#[tauri::command]
fn terminal_write(state: State<AppState>, id: String, data: Vec<u8>) -> CmdResult<()> {
    if !send(&state, &id, Input::Data(data)) {
        return Err(anyhow!("连接已断开").into());
    }
    Ok(())
}

#[tauri::command]
fn terminal_resize(state: State<AppState>, id: String, cols: u32, rows: u32) {
    send(&state, &id, Input::Resize(cols, rows));
}

/// kill_session：用户主动关标签时为 true，顺带结束远端 tmux 会话，避免会话堆积。
/// 返回远端程序是否确认已结束（「在终端中继续」的会话据此决定能不能马上在别处打开）：
/// 普通终端看关闭后远端有没有报退出状态；tmux 终端关通道只是脱离，要 kill-session 成功才算
#[tauri::command]
async fn terminal_close(state: State<'_, AppState>, id: String, kill_session: bool) -> CmdResult<bool> {
    let Some(TermHandle { tx, conn, session }) = state.terminals.lock().unwrap().remove(&id) else {
        return Ok(false);
    };
    let (reply, exited) = tokio::sync::oneshot::channel();
    let _ = tx.send(Input::Close(Some(reply)));
    let confirm = async move {
        match session {
            Some(name) if kill_session => {
                // 先发出关闭再杀会话，两者并行；杀会话的结果才是准的
                let killed = conn.exec(&format!("tmux kill-session -t {name}"), None).await.is_ok_and(|o| o.code == 0);
                let _ = exited.await;
                killed
            }
            Some(_) => false,
            None => exited.await.unwrap_or(false),
        }
    };
    // 整个关闭限时：远端迟迟不回（如 kill-session 发出后通道既不报退出也不关）时按没确认返回，交接走「没能确认已退出」的提示
    Ok(tokio::time::timeout(std::time::Duration::from_secs(CLOSE_CONFIRM_SECS), confirm).await.unwrap_or(false))
}

/// 关闭终端时等远端确认退出的总时限（普通终端自身最多等 5 秒，留出余量）
const CLOSE_CONFIRM_SECS: u64 = 8;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TmuxSession {
    name: String,
    /// 是否有客户端正连着（可能是另一个标签或别的电脑）
    attached: bool,
    /// 最后活动时间，Unix 秒
    activity: u64,
}

/// 列出该主机上 cc-remote-station 建的 tmux 会话（ccws- 前缀），用于接回或清理
#[tauri::command]
async fn tmux_sessions(state: State<'_, AppState>, host_id: String) -> CmdResult<Vec<TmuxSession>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let out = conn
        .exec("tmux ls -F '#{session_name}|#{session_attached}|#{session_activity}' 2>/dev/null", None)
        .await?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut sessions = Vec::new();
    for line in text.lines().filter(|l| l.starts_with("ccws-")) {
        let mut parts = line.split('|');
        let (Some(name), Some(attached), Some(activity)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        sessions.push(TmuxSession {
            name: name.to_string(),
            attached: attached != "0",
            activity: activity.parse().unwrap_or(0),
        });
    }
    sessions.sort_by(|a, b| b.activity.cmp(&a.activity));
    Ok(sessions)
}

#[tauri::command]
async fn tmux_kill(state: State<'_, AppState>, host_id: String, name: String) -> CmdResult<()> {
    check_session_name(&name)?;
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    conn.exec(&format!("tmux kill-session -t {name}"), None).await?;
    Ok(())
}

/// 系统通知走 Rust 侧：JS 端的 Notification 会先查权限状态，启动初期未就绪时会静默丢弃
#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> CmdResult<()> {
    use tauri_plugin_notification::NotificationExt;
    app.notification().builder().title(title).body(body).show()?;
    Ok(())
}

/// 剪贴板里有图片就传到该终端所在主机，返回远端路径；没有图片返回 None
#[tauri::command]
async fn terminal_paste_image(app: AppHandle, state: State<'_, AppState>, id: String) -> CmdResult<Option<String>> {
    let Ok(image) = app.clipboard().read_image() else {
        return Ok(None);
    };
    let png = terminal::encode_png(image.rgba(), image.width(), image.height())?;
    let conn = state.terminals.lock().unwrap().get(&id).map(|t| t.conn.clone()).context("终端已关闭")?;
    Ok(Some(terminal::upload_clipboard_image(&conn, &png).await?))
}

#[tauri::command]
fn settings_get(state: State<AppState>) -> Settings {
    state.settings.read().unwrap().clone()
}

/// 只带改了的字段，没带的保持设置里的现值。都在设置写锁里合并：后台同时写入的（确认弹窗加的白名单规则、
/// 「总是允许」）不会被设置页上的旧快照盖掉。白名单只收增删，不收整份列表
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsPatch {
    roots: Option<Vec<String>>,
    command_mode: Option<settings::CommandMode>,
    #[serde(default)]
    allowlist_add: Vec<String>,
    #[serde(default)]
    allowlist_remove: Vec<String>,
    remote_port: Option<u16>,
    device: Option<String>,
    builtin_alias: Option<String>,
    disabled_tools: Option<Vec<String>>,
    privacy: Option<serde_json::Map<String, serde_json::Value>>,
}

#[tauri::command]
fn settings_save(state: State<AppState>, patch: SettingsPatch) -> CmdResult<Settings> {
    let mut s = state.settings.write().unwrap();
    let mut next = s.clone();
    if let Some(port) = patch.remote_port {
        if let Some(item) = s.toolbox.iter().find(|i| i.remote_port == port) {
            return Err(anyhow!("云端端口 {port} 已被工具箱里的「{}」占用", item.name).into());
        }
        next.remote_port = port;
    }
    if let Some(device) = patch.device {
        // 标识会拼进云端命令和 MCP 名字
        let device = device.trim().to_string();
        let valid = device.len() <= 16 && device.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        if !valid {
            return Err(anyhow!("电脑标识只能用英文字母、数字、- 和 _，最多 16 个字符").into());
        }
        next.device = device;
    }
    if let Some(roots) = patch.roots {
        next.roots = roots;
    }
    if let Some(mode) = patch.command_mode {
        next.command_mode = mode;
    }
    let norm = |r: &String| r.split_whitespace().collect::<Vec<_>>().join(" ");
    let remove: Vec<String> = patch.allowlist_remove.iter().map(norm).collect();
    next.command_allowlist.retain(|r| !remove.contains(r));
    for rule in patch.allowlist_add.iter().map(norm) {
        if !rule.is_empty() && !next.command_allowlist.contains(&rule) {
            next.command_allowlist.push(rule);
        }
    }
    if let Some(alias) = patch.builtin_alias {
        next.builtin_alias = alias.trim().to_string();
    }
    if let Some(tools) = patch.disabled_tools {
        next.disabled_tools = tools;
    }
    if let Some(changes) = patch.privacy {
        // 只合并页面改了的字段，且在设置锁里做：确认弹窗同时写入的「总是允许」不会被页面上的旧快照盖掉
        let mut merged = serde_json::to_value(&next.privacy)?;
        if let serde_json::Value::Object(m) = &mut merged {
            m.extend(changes);
        }
        let mut privacy: settings::Privacy = serde_json::from_value(merged)?;
        let mut rules: Vec<String> = Vec::new();
        for rule in privacy.protected_files {
            let rule = rule.trim().to_string();
            if !rule.is_empty() && !rules.contains(&rule) {
                rules.push(rule);
            }
        }
        privacy.protected_files = rules;
        next.privacy = privacy;
    }
    next.check_cloud_names()?;
    // 只在改了内置端口时重查主机：只改隐私开关等不该被已有的端口问题挡住
    if next.remote_port != s.remote_port {
        check_all_hosts(&state, &next)?;
    }
    next.save(&state.settings_path)?;
    // 内置工具的云端端口变了，端口映射要重建
    if next.remote_port != s.remote_port {
        state.forwarders.restart_all();
    }
    *s = next;
    Ok(s.clone())
}

/// 撤销一条「总是允许」：在设置锁里删，不会盖掉同时新增的。先改副本、写盘成功才换进内存：
/// 写失败时报错且授权照旧生效，不会出现「当前已撤销、重启后又恢复」
#[tauri::command]
fn privacy_revoke(state: State<AppState>, grant: settings::Grant) -> CmdResult<Settings> {
    let mut s = state.settings.write().unwrap();
    let mut next = s.clone();
    next.privacy.grants.retain(|g| *g != grant);
    next.save(&state.settings_path)?;
    *s = next;
    Ok(s.clone())
}

/// 隐私页「试一试」：一段文字当作命令输出过一遍网关，看发给云端时的样子
#[tauri::command]
fn privacy_preview(state: State<AppState>, text: String) -> mcp::PrivacyPreview {
    mcp::privacy_preview(&state.settings.read().unwrap(), &text)
}

/// 回答命令确认弹窗：decision 为 once / always / deny，always 时 rule 是要加进白名单的规则
#[tauri::command]
fn command_confirm_answer(state: State<AppState>, id: String, decision: String, rule: Option<String>) {
    let d = match (decision.as_str(), rule) {
        ("once", _) => mcp::Decision::Once,
        ("always", Some(r)) if !r.trim().is_empty() => mcp::Decision::Always(r),
        _ => mcp::Decision::Deny,
    };
    state.approvals.answer(&id, d);
}

/// 换新令牌后，已配置的云端 Claude Code 需要重新「一键配置」。
/// 先写副本、写盘成功才换进内存：写失败时报错，网关照旧认原令牌
#[tauri::command]
fn settings_regen_token(state: State<AppState>) -> CmdResult<Settings> {
    let mut s = state.settings.write().unwrap();
    let mut next = s.clone();
    next.token = settings::new_token();
    next.save(&state.settings_path)?;
    *s = next;
    Ok(s.clone())
}

/// 保存工具箱列表；删掉、停用或改了参数的本机命令会被结束，下次请求按新配置启动
#[tauri::command]
fn toolbox_save(state: State<AppState>, items: Vec<ToolboxItem>) -> CmdResult<Vec<ToolboxItem>> {
    {
        let mut s = state.settings.write().unwrap();
        mcp::validate_toolbox(&items, s.remote_port)?;
        let mut next = s.clone();
        next.toolbox = items.into_iter().map(|i| ToolboxItem { alias: i.alias.trim().to_string(), ..i }).collect();
        next.check_cloud_names()?;
        check_all_hosts(&state, &next)?;
        next.save(&state.settings_path)?;
        // 条目的端口、地址或启停变了，端口映射按新配置重建
        if next.toolbox != s.toolbox {
            state.forwarders.restart_all();
        }
        *s = next;
    }
    state.toolbox.prune();
    Ok(state.settings.read().unwrap().toolbox.clone())
}

/// 用当前配置试连一次（不必先保存），返回服务名和工具列表
#[tauri::command]
async fn toolbox_test(state: State<'_, AppState>, item: ToolboxItem) -> CmdResult<mcp::TestResult> {
    Ok(state.toolbox.test(&item).await?)
}

/// 扫本机 Claude Code / Claude Desktop / Cursor 里已配的 MCP，供工具箱导入
#[tauri::command]
fn toolbox_import_scan() -> Vec<mcp::ImportCandidate> {
    mcp::scan_imports()
}

/// 内置工具列表（name / description / inputSchema）
#[tauri::command]
fn toolbox_builtin() -> Value {
    mcp::builtin_tools()
}

/// 内置服务在本机监听的端口（内置工具和本机命令类工具的转发目标）
#[tauri::command]
fn mcp_local_port(state: State<AppState>) -> u16 {
    state.mcp_port
}

/// 界面偏好。只有文件不存在才按空配置（用默认值）；读不了、内容坏了都报错，前端在读到之前不写回
#[tauri::command]
fn ui_prefs_get(state: State<AppState>) -> CmdResult<serde_json::Map<String, Value>> {
    match std::fs::read_to_string(&state.ui_prefs_path) {
        Ok(text) => Ok(serde_json::from_str(&text).context("ui.json 内容损坏")?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Default::default()),
        Err(e) => Err(anyhow!("读取 ui.json 失败：{e}").into()),
    }
}

#[tauri::command]
fn ui_prefs_set(state: State<AppState>, prefs: Value) -> CmdResult<()> {
    write_replace(&state.ui_prefs_path, serde_json::to_string_pretty(&prefs)?.as_bytes())?;
    Ok(())
}

/// 界面偏好一直读不出来时恢复默认：原文件改名留着，不删
#[tauri::command]
fn ui_prefs_reset(state: State<AppState>) -> CmdResult<()> {
    let p = &state.ui_prefs_path;
    std::fs::rename(p, p.with_extension(format!("bad-{}.json", chrono::Local::now().format("%Y%m%d%H%M%S"))))?;
    Ok(())
}

/// 先写同目录的临时文件，写完整了再替换：中途失败（如磁盘满）时原文件不变，临时文件清掉
pub(crate) fn write_replace(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.part", uuid::Uuid::new_v4()));
    let tmp = path.with_file_name(name);
    let done = std::fs::File::create(&tmp)
        .and_then(|mut f| std::io::Write::write_all(&mut f, data).and_then(|_| f.sync_all()))
        .and_then(|_| std::fs::rename(&tmp, path));
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

#[tauri::command]
fn audit_days(state: State<AppState>) -> Vec<(String, usize)> {
    state.guard.audit_days()
}

#[tauri::command]
fn audit_entries(state: State<AppState>, day: String) -> Vec<Value> {
    state.guard.audit_entries(&day)
}

#[tauri::command]
fn backups_list(state: State<AppState>) -> Vec<mcp::BackupEntry> {
    state.guard.list_backups(500)
}

/// 把备份恢复到原位置，返回恢复到的路径
#[tauri::command]
fn backup_restore(state: State<AppState>, id: String) -> CmdResult<String> {
    Ok(state.guard.restore(&id)?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpHostStatus {
    host_id: String,
    #[serde(flatten)]
    status: forward::Status,
}

/// 各主机工具箱端口映射的状态；还没启动映射的主机不列出
#[tauri::command]
fn mcp_status(state: State<AppState>) -> Vec<McpHostStatus> {
    state.forwarders.status().into_iter().map(|(host_id, status)| McpHostStatus { host_id, status }).collect()
}

/// 读取 ~/.ssh/config（Include 已原地展开），由前端解析后让用户勾选导入。只有文件不存在才返回空串；
/// 权限、I/O、编码等错误报给界面（显示原因和重试），不当成「没有配置」
#[tauri::command]
fn ssh_config_read() -> CmdResult<String> {
    let home = dirs::home_dir().context("找不到用户目录")?;
    Ok(ssh_config::read(&home)?)
}

/// 一个工具在云端 claude mcp add 用的参数
struct McpSpec {
    transport: &'static str,
    url: String,
    headers: Vec<String>,
}

/// 算出这台主机每个工具在云端应配的地址；端口映射失败的给出原因
fn mcp_specs(state: &AppState, host: &Host) -> Vec<(String, Result<McpSpec, String>)> {
    let (token, items) = {
        let s = state.settings.read().unwrap();
        (s.token.clone(), s.toolbox.clone())
    };
    let auth = format!("Authorization: Bearer {token}");
    let spec = |name: &str, remote_port: u16| -> Result<McpSpec, String> {
        if name == BUILTIN_NAME {
            return Ok(McpSpec { transport: "http", url: format!("http://127.0.0.1:{remote_port}/mcp"), headers: vec![auth.clone()] });
        }
        let item = items.iter().find(|i| i.name == name).ok_or("工具箱里已没有这个工具")?;
        let url = mcp::cloud_url(item, remote_port).map_err(|e| format!("{e:#}"))?;
        // 经网关的只带内置服务的令牌，配置里的请求头（API Key 等）在本机转发时加上
        Ok(match &item.source {
            _ if mcp::via_gateway(item) => McpSpec { transport: "http", url, headers: vec![auth.clone()] },
            Source::Stdio { .. } => unreachable!(),
            Source::Http { headers, .. } => {
                McpSpec { transport: "sse", url, headers: headers.iter().map(|kv| format!("{}: {}", kv.key, kv.value)).collect() }
            }
        })
    };
    // 端口按当前配置算；端口映射申请失败的带上原因
    let status = state.forwarders.status().into_iter().find(|(id, _)| *id == host.id).map(|(_, s)| s.forwards).unwrap_or_default();
    host_forwards(state, host)
        .iter()
        .map(|f| {
            let error = status.iter().find(|s| s.remote_port == f.remote_port).and_then(|s| s.error.clone()).filter(|e| !e.is_empty());
            (f.name.clone(), error.map_or_else(|| spec(&f.name, f.remote_port), Err))
        })
        .collect()
}

/// 在云主机上跑一段脚本。不用交互 shell：.bashrc 里的自动 tmux / 提示等在无终端时会卡住
async fn run_remote(conn: &Arc<Conn>, script: &str) -> anyhow::Result<String> {
    let cmd = format!("bash -lc {} </dev/null", chat::shell_quote(script));
    let out = tokio::time::timeout(std::time::Duration::from_secs(30), conn.exec(&cmd, None))
        .await
        .context("云端命令 30 秒未返回，可能是登录脚本（~/.bash_profile 等）在等待输入")??;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.code != 0 {
        let stderr = String::from_utf8_lossy(&out.stderr);
        anyhow::bail!("退出码 {}：{stdout}\n{}", out.code, stderr.trim());
    }
    Ok(stdout)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WantedMcp {
    name: String,
    /// 工具箱里的默认映射名称（设了电脑标识时带后缀），注册时可以改；是否已注册按 url 匹配
    default_name: String,
    /// 应配的地址；转发没建立时为 None，原因在 error
    url: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeMcpState {
    /// 解析成绝对路径的项目目录；全局时为 None
    dir: Option<String>,
    /// ~/.claude.json 里记录过的项目目录，供选择
    projects: Vec<String>,
    /// 全局（user 作用域）已配置的 MCP：名字 → 地址（stdio 类为命令行）
    global: HashMap<String, String>,
    /// 所选项目（local 作用域）已配置的 MCP
    project: HashMap<String, String>,
    /// 这台主机勾选的工具应配的地址
    wanted: Vec<WantedMcp>,
}

fn server_map(v: &Value) -> HashMap<String, String> {
    let Some(map) = v.as_object() else { return HashMap::new() };
    map.iter()
        .map(|(name, s)| {
            let addr = s["url"].as_str().map(str::to_string).unwrap_or_else(|| {
                let args: Vec<&str> = s["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                format!("{} {}", s["command"].as_str().unwrap_or(""), args.join(" ")).trim().to_string()
            });
            (name.clone(), addr)
        })
        .collect()
}

/// 读云端 Claude Code 当前的 MCP 配置（~/.claude.json），和这台主机应配的对比用。
/// 没有连接时自动连上（顺便建立端口映射）；dir 为空表示只看全局
#[tauri::command]
async fn claude_mcp_state(state: State<'_, AppState>, host_id: String, dir: Option<String>) -> CmdResult<ClaudeMcpState> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let dir = match dir.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => Some(
            run_remote(&conn, &format!("cd {} && pwd -P", chat::cd_target(d)))
                .await
                .with_context(|| format!("云主机上找不到目录 {d}"))?,
        ),
        None => None,
    };
    let raw = conn.exec("cat ~/.claude.json 2>/dev/null", None).await?;
    let config: Value = serde_json::from_slice(&raw.stdout).unwrap_or_default();
    let mut projects: Vec<String> = config["projects"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default();
    projects.sort();
    let project = dir.as_ref().map(|d| server_map(&config["projects"][d]["mcpServers"])).unwrap_or_default();
    let settings = state.settings.read().unwrap().clone();
    let wanted = mcp_specs(&state, &state.hosts.get(&host_id)?)
        .into_iter()
        .map(|(name, spec)| {
            let default_name = settings.cloud_name(&name);
            match spec {
                Ok(s) => WantedMcp { name, default_name, url: Some(s.url), error: None },
                Err(e) => WantedMcp { name, default_name, url: None, error: Some(e) },
            }
        })
        .collect();
    Ok(ClaudeMcpState { dir, projects, global: server_map(&config["mcpServers"]), project, wanted })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpRegister {
    /// 工具箱里的名字
    name: String,
    /// 在 Claude 里的名字
    cloud_name: String,
}

/// 在云端注册（先删后加）或移除 MCP。dir 为空写全局（user），否则写该项目（local，仅在该目录下生效）。
/// remove 是 Claude 里已有的名字；只动传进来的名字，用户在云端自己加的其他 MCP 不碰
#[tauri::command]
async fn claude_mcp_apply(
    state: State<'_, AppState>,
    host_id: String,
    dir: Option<String>,
    add: Vec<McpRegister>,
    remove: Vec<String>,
) -> CmdResult<String> {
    if let Some(a) = add.iter().find(|a| {
        let n = &a.cloud_name;
        n.is_empty() || n.len() > 48 || !n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    }) {
        return Err(anyhow!("名字「{}」无效：只能用英文字母、数字、- 和 _", a.cloud_name).into());
    }
    // 配置和连接要对得上：先记版本、读配置再取连接，取完版本变了（等连接期间主机被改过），
    // 拿到的可能是按旧地址/账号连的、不入池的连接，新配置的 MCP 不能写过去
    let version = host_gen(&state, &host_id);
    let host = state.hosts.get(&host_id)?;
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    if host_gen(&state, &host_id) != version {
        return Err(anyhow!("主机配置刚被修改，请重试").into());
    }
    let scope = if dir.is_some() { "local" } else { "user" };
    let specs = mcp_specs(&state, &host);
    // 移除的名字来自云端已有配置，可能带任意字符，一律加引号
    let mut steps: Vec<String> = add
        .iter()
        .map(|a| &a.cloud_name)
        .chain(&remove)
        .map(|n| format!("claude mcp remove {} -s {scope} >/dev/null 2>&1", chat::shell_quote(n)))
        .collect();
    let mut adds = Vec::new();
    for a in &add {
        let name = &a.name;
        let spec = match specs.iter().find(|(n, _)| n == name) {
            Some((_, Ok(s))) => s,
            Some((_, Err(e))) => return Err(anyhow!("「{name}」的端口转发没有建立：{e}").into()),
            None => return Err(anyhow!("这台主机没有转发「{name}」").into()),
        };
        let headers: String = spec.headers.iter().map(|h| format!(" --header {}", chat::shell_quote(h))).collect();
        adds.push(format!(
            "claude mcp add --transport {} -s {scope} {} {}{headers}",
            spec.transport,
            a.cloud_name,
            chat::shell_quote(&spec.url)
        ));
    }
    if !adds.is_empty() {
        steps.push(adds.join(" && "));
    }
    let cd = dir.as_deref().map(|d| format!("cd {} && ", chat::cd_target(d))).unwrap_or_default();
    let script = format!("{}{cd}{{ {}; }}", chat::CLAUDE_PATH_SETUP, steps.join("; "));
    Ok(run_remote(&conn, &script).await.context("云端执行 claude mcp 失败")?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeConfig {
    /// `/config` 不带参数的用法说明：每行 key=可选值
    usage: String,
    /// ~/.claude/settings.json、<dir>/.claude/settings.json、<dir>/.claude/settings.local.json
    user: Value,
    project: Value,
    local: Value,
    /// ~/.claude.json 的顶层标量（部分 /config 项存在这里）
    global: Value,
}

const CONFIG_SEP: &str = "@@ccws-config@@";

/// 图形版 /config 的数据。-p 模式没有读配置的控制请求，这里用一次性的
/// `claude -p --no-session-persistence "/config"`（不留会话记录）取可设的键，再直接读几份配置文件拿当前值
#[tauri::command]
async fn claude_config_read(state: State<'_, AppState>, host_id: String, dir: String) -> CmdResult<ClaudeConfig> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let script = format!(
        "{}cd {} || exit 1; claude -p --no-session-persistence '/config'; \
         for f in ~/.claude/settings.json .claude/settings.json .claude/settings.local.json ~/.claude.json; do \
           echo {CONFIG_SEP}; cat \"$f\" 2>/dev/null; done",
        chat::CLAUDE_PATH_SETUP,
        chat::cd_target(&dir)
    );
    let out = run_remote(&conn, &script).await.context("云端读取 Claude Code 配置失败")?;
    let mut parts = out.split(CONFIG_SEP).map(str::trim);
    let usage = parts.next().unwrap_or_default().to_string();
    let mut json = || serde_json::from_str::<Value>(parts.next().unwrap_or_default()).unwrap_or(Value::Null);
    let (user, project, local) = (json(), json(), json());
    // ~/.claude.json 里有项目历史等大对象，只留标量
    let global = match json() {
        Value::Object(m) => Value::Object(m.into_iter().filter(|(_, v)| !v.is_object() && !v.is_array()).collect()),
        _ => Value::Null,
    };
    Ok(ClaudeConfig { usage, user, project, local, global })
}

/// 执行 `/config key=value`，返回 CLI 的说明（成功是 "Set …"，值不对也是退出码 0 加一句说明）
#[tauri::command]
async fn claude_config_set(state: State<'_, AppState>, host_id: String, dir: String, key: String, value: String) -> CmdResult<String> {
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(anyhow!("配置项名无效：{key}").into());
    }
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let script = format!(
        "{}cd {} || exit 1; claude -p --no-session-persistence {}",
        chat::CLAUDE_PATH_SETUP,
        chat::cd_target(&dir),
        chat::shell_quote(&format!("/config {key}={value}"))
    );
    Ok(run_remote(&conn, &script).await.context("云端执行 /config 失败")?)
}

/// 额度估算的埋点：追加到远端 ~/.cache/cc-workstation/quota.jsonl（一行一条 JSON），超过 1MB 只留后一半。
/// 放在云主机上，云端 Claude 排查估算问题时可以直接读
#[tauri::command]
async fn quota_log(state: State<'_, AppState>, host_id: String, lines: String) -> CmdResult<()> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let cmd = "f=\"$HOME/.cache/cc-workstation/quota.jsonl\"; mkdir -p \"${f%/*}\" && cat >> \"$f\" && \
               if [ \"$(wc -c < \"$f\")\" -gt 1048576 ]; then tail -c 524288 \"$f\" | tail -n +2 > \"$f.tmp\" && mv \"$f.tmp\" \"$f\"; fi";
    let out = conn.exec(cmd, Some(lines.as_bytes())).await?;
    if out.code != 0 {
        return Err(anyhow!("写额度埋点失败：{}", String::from_utf8_lossy(&out.stderr).trim()).into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostCheck {
    /// claude --version 的输出；没装为 None
    claude: Option<String>,
    /// 找到登录信息（OAuth 凭据、API Key 或 settings.json 里的 ANTHROPIC_* 环境变量）
    logged_in: bool,
    tmux: bool,
    /// 云主机 sshd 看到的来源地址（$SSH_CLIENT 第一段）：直连时是本机公网 IP，走代理时是代理出口
    seen_from: Option<String>,
}

/// 上手清单的「检查云主机环境」：claude 是否安装、是否登录过、有没有 tmux。没连接会自动连上
#[tauri::command]
async fn host_check(state: State<'_, AppState>, host_id: String) -> CmdResult<HostCheck> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let script = format!(
        "{}echo \"claude=$(claude --version 2>/dev/null | head -n 1)\"; \
         if [ -n \"$ANTHROPIC_API_KEY$ANTHROPIC_AUTH_TOKEN\" ] || [ -s ~/.claude/.credentials.json ] \
            || grep -q '\"oauthAccount\"' ~/.claude.json 2>/dev/null || grep -q 'ANTHROPIC_' ~/.claude/settings.json 2>/dev/null; \
         then echo login=1; else echo login=0; fi; \
         command -v tmux >/dev/null 2>&1 && echo tmux=1 || echo tmux=0; \
         echo \"from=${{SSH_CLIENT%% *}}\"",
        chat::CLAUDE_PATH
    );
    let out = run_remote(&conn, &script).await?;
    let get = |k: &str| out.lines().find_map(|l| l.strip_prefix(k)).map(str::trim).unwrap_or("");
    let claude = get("claude=");
    Ok(HostCheck {
        claude: (!claude.is_empty()).then(|| claude.to_string()),
        logged_in: get("login=") == "1",
        tmux: get("tmux=") == "1",
        seen_from: Some(get("from=")).filter(|s| !s.is_empty()).map(str::to_string),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatStartArgs {
    host_id: String,
    cwd: String,
    resume: Option<String>,
    #[serde(default)]
    fork: bool,
    resume_at: Option<String>,
    model: Option<String>,
    permission_mode: String,
    #[serde(default)]
    prompt_suggestions: bool,
}

/// 启动云端 claude（stream-json），返回 chat id；事件逐行推到 on_event
#[tauri::command]
async fn chat_start(
    app: AppHandle,
    state: State<'_, AppState>,
    args: ChatStartArgs,
    on_event: Channel<Value>,
) -> CmdResult<String> {
    let id = uuid::Uuid::new_v4().to_string();
    // 启动中的也登记（主机 + 会话），连接之前就登记：终端交接要等它起来再一起停掉，冷连接期间也算
    let resumes = args.resume.clone().filter(|_| !args.fork);
    state.chat_launching.lock().unwrap().insert(id.clone(), (args.host_id.clone(), resumes));
    let started = launch(app, &state, id.clone(), args, on_event).await;
    state.chat_launching.lock().unwrap().remove(&id);
    started?;
    Ok(id)
}

async fn launch(app: AppHandle, state: &AppState, id: String, args: ChatStartArgs, on_event: Channel<Value>) -> anyhow::Result<()> {
    let (conn, _) = get_or_connect(state, &args.host_id, None, &Credentials::default()).await?;
    let host_id = args.host_id.clone();
    let opts = chat::StartOptions {
        cwd: args.cwd,
        resume: args.resume,
        fork: args.fork,
        resume_at: args.resume_at,
        model: args.model,
        permission_mode: args.permission_mode,
        prompt_suggestions: args.prompt_suggestions,
    };
    let handle = chat::start(app, id.clone(), host_id, conn, opts, on_event).await?;
    state.chats.lock().unwrap().insert(id, handle);
    Ok(())
}

/// 向对话进程写一行 JSON（用户消息、审批回复、中断等控制请求都由前端组好）
#[tauri::command]
fn chat_send(state: State<AppState>, id: String, message: Value) -> CmdResult<()> {
    Ok(chat::send(&state, &id, message.to_string())?)
}

/// 丢掉写入端即停止：后台任务关 stdin、等进程退出再关通道（收完尾自己移出表）。返回时不等它收尾
#[tauri::command]
fn chat_stop(state: State<AppState>, id: String) {
    if let Some(h) = state.chats.lock().unwrap().get_mut(&id) {
        h.tx = None;
    }
}

/// 终端交接前调用：停掉这台主机上所有在写这个会话的对话进程（按它继续的、或新对话后来成了它的），
/// 正在启动的（含还在等连接的）等它起来再停，然后等它们都收完尾。不管是哪个窗格的、窗格关没关、
/// 前端拿没拿到进程 id 都算上。最多等 15 秒；超时或有进程没确认退出（远端没回应，只是本机关了通道）返回 false
#[tauri::command]
async fn chat_wait_session(state: State<'_, AppState>, host_id: String, session_id: String) -> CmdResult<bool> {
    let ours = |host: &str, session: Option<&str>| host == host_id && session == Some(session_id.as_str());
    let work = async {
        while state.chat_launching.lock().unwrap().values().any(|(h, s)| ours(h, s.as_deref())) {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let waits: Vec<_> = state
            .chats
            .lock()
            .unwrap()
            .values_mut()
            .filter(|h| ours(&h.host_id, h.session.lock().unwrap().as_deref()))
            .map(|h| {
                h.tx = None;
                h.done.clone()
            })
            .collect();
        let exits = futures_util::future::join_all(waits.into_iter().map(|mut d| async move {
            d.wait_for(Option::is_some).await.map(|v| *v == Some(true)).unwrap_or(false)
        }))
        .await;
        // 之前（多久以前都算）有写它的进程没确认退出、用户还没确认过的，也不算安全
        let earlier = state.chat_unconfirmed.lock().unwrap().contains(&(host_id.clone(), session_id.clone()));
        exits.into_iter().all(|confirmed| confirmed) && !earlier
    };
    Ok(tokio::time::timeout(std::time::Duration::from_secs(15), work).await.unwrap_or(false))
}

/// 交接时用户看过「没能确认已退出」的提示、仍选择打开终端：清掉这个会话没确认退出的记录
#[tauri::command]
fn chat_ack_session(state: State<AppState>, host_id: String, session_id: String) {
    state.chat_unconfirmed.lock().unwrap().remove(&(host_id, session_id));
}

/// dir 有值时只读这个工作目录的会话；为空时扫全部目录最近的会话
#[tauri::command]
async fn chat_sessions(state: State<'_, AppState>, host_id: String, dir: Option<String>) -> CmdResult<Vec<chat::SessionInfo>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let dir = dir.as_deref().map(str::trim).filter(|d| !d.is_empty());
    Ok(chat::list_sessions(&conn, dir).await?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostTimezone {
    /// IANA 时区名（如 America/Los_Angeles），拿不到为 None
    iana: Option<String>,
    /// 当前 UTC 偏移（分钟），没有 IANA 名时用它
    offset_min: i32,
}

/// 云主机的时区：对话里的时间（额度重置、历史会话）按 Claude 运行的地方显示。
/// 登录 shell 里的 TZ 优先，其次系统时区
#[tauri::command]
async fn host_timezone(state: State<'_, AppState>, host_id: String) -> CmdResult<HostTimezone> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    let out = run_remote(
        &conn,
        "tz=\"${TZ:-}\"; [ -z \"$tz\" ] && tz=$(timedatectl show -p Timezone --value 2>/dev/null); \
         [ -z \"$tz\" ] && [ -f /etc/timezone ] && tz=$(cat /etc/timezone); \
         [ -z \"$tz\" ] && tz=$(readlink /etc/localtime 2>/dev/null | sed 's|.*/zoneinfo/||'); \
         echo \"$tz\"; date +%z",
    )
    .await?;
    let mut lines = out.lines().map(str::trim);
    let iana = lines.next().filter(|s| !s.is_empty() && !s.starts_with(':')).map(str::to_string);
    // date +%z 形如 +0800 / -0700
    let offset_min = lines
        .next()
        .filter(|z| z.len() == 5)
        .and_then(|z| {
            let sign = if z.starts_with('-') { -1 } else { 1 };
            let h: i32 = z[1..3].parse().ok()?;
            let m: i32 = z[3..5].parse().ok()?;
            Some(sign * (h * 60 + m))
        })
        .unwrap_or(0);
    Ok(HostTimezone { iana, offset_min })
}

/// 云端 Claude 最近用过的工作目录（新的在前），供对话页选择目录
#[tauri::command]
async fn chat_dirs(state: State<'_, AppState>, host_id: String) -> CmdResult<Vec<String>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(chat::recent_dirs(&conn).await?)
}

impl AppState {
    fn cache_root(&self) -> PathBuf {
        self.settings.read().unwrap().chat_cache_dir.as_deref().map_or_else(|| self.cache_default.clone(), |d| chat::cache_root_in(d.as_ref()))
    }
}

/// 读历史会话：有本机缓存就只增量拉新增部分，读完更新缓存。
/// 网络抖一下连接断了（输出不完整）就重连再读一次，不用用户手动重试。
/// quick：没缓存时先显示用，只取最后 1MB、不碰缓存
#[tauri::command]
async fn chat_history(state: State<'_, AppState>, host_id: String, file: String, quick: bool) -> CmdResult<Vec<Value>> {
    read_history(&state, &host_id, &file, quick).await
}

/// 只把新增部分拉进本机缓存，不把内容交给界面：每轮回复结束都调，整份历史有十几 MB，传过去只是白占内存
#[tauri::command]
async fn chat_history_sync(state: State<'_, AppState>, host_id: String, file: String) -> CmdResult<()> {
    read_history(&state, &host_id, &file, false).await.map(drop)
}

async fn read_history(state: &AppState, host_id: &str, file: &str, quick: bool) -> CmdResult<Vec<Value>> {
    let root = state.cache_root();
    let cache = chat::cache_path(&root, host_id, file);
    let (cache, tail) = if quick { (None, chat::HISTORY_QUICK_TAIL) } else { (Some((cache.as_path(), chat::cache_epoch())), chat::HISTORY_TAIL) };
    let (conn, _) = get_or_connect(state, host_id, None, &Credentials::default()).await?;
    let lines = match chat::history(&conn, file, cache, tail).await {
        Ok(l) => l,
        Err(e) if conn.handle.is_closed() || conn.dead() => {
            log::warn!("读取会话时连接断开，重连重试：{e:#}");
            let (conn, _) = get_or_connect(state, host_id, None, &Credentials::default()).await?;
            chat::history(&conn, file, cache, tail).await?
        }
        Err(e) => return Err(e.into()),
    };
    tauri::async_runtime::spawn_blocking(move || chat::cache_prune(&root));
    Ok(lines)
}

/// 某次 Agent 调用的子代理对话：打开历史会话后点子代理卡片时按需读，不进缓存
#[tauri::command]
async fn chat_subagent(state: State<'_, AppState>, host_id: String, file: String, tool_use_id: String) -> CmdResult<Vec<Value>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(chat::subagent(&conn, &file, &tool_use_id).await?)
}

/// 只读本机缓存（不连云端）：打开会话时先显示，再用 chat_history 补上新增的部分；没缓存返回 None
#[tauri::command]
async fn chat_history_cached(state: State<'_, AppState>, host_id: String, file: String) -> CmdResult<Option<Vec<Value>>> {
    let path = chat::cache_path(&state.cache_root(), &host_id, &file);
    Ok(tauri::async_runtime::spawn_blocking(move || chat::cached_history(&path)).await.context("读取会话缓存失败")?)
}

#[tauri::command]
async fn chat_delete(state: State<'_, AppState>, host_id: String, file: String) -> CmdResult<()> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    chat::delete_session(&conn, &file).await?;
    chat::cache_forget(&chat::cache_path(&state.cache_root(), &host_id, &file));
    Ok(())
}

#[tauri::command]
fn chat_cache_info(state: State<AppState>) -> chat::CacheInfo {
    chat::cache_info(&state.cache_root(), &state.cache_default)
}

/// 换缓存目录（None 恢复默认）。原目录里的缓存留在原地，不搬也不删
#[tauri::command]
fn chat_cache_set_dir(state: State<AppState>, dir: Option<String>) -> CmdResult<chat::CacheInfo> {
    let dir = dir.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    if let Some(d) = &dir {
        let p = std::path::Path::new(d);
        if !p.is_absolute() {
            return Err(anyhow::anyhow!("请填写完整路径，如 D:\\cc-cache").into());
        }
        std::fs::create_dir_all(p).with_context(|| format!("无法创建目录 {d}"))?;
    }
    {
        let mut s = state.settings.write().unwrap();
        let mut next = s.clone();
        next.chat_cache_dir = dir;
        next.save(&state.settings_path)?;
        *s = next;
    }
    Ok(chat_cache_info(state))
}

#[tauri::command]
fn chat_cache_clear(state: State<AppState>) -> chat::CacheInfo {
    chat::cache_clear(&state.cache_root());
    chat_cache_info(state)
}

/// 剪贴板里复制的文件（资源管理器里 Ctrl+C）的本机路径；不是文件时返回空
#[tauri::command]
fn clipboard_files() -> Vec<String> {
    let files = arboard::Clipboard::new().and_then(|mut c| c.get().file_list());
    files.unwrap_or_default().iter().map(|p| p.to_string_lossy().into_owned()).collect()
}

/// 把用户选中、拖入或粘贴的本机文件传到云主机，返回远端路径（对话附件用，Claude 用 Read 读取）
#[tauri::command]
async fn chat_upload(state: State<'_, AppState>, host_id: String, path: String) -> CmdResult<String> {
    let local = std::path::Path::new(&path);
    let meta = std::fs::metadata(local)?;
    if meta.is_dir() {
        return Err(anyhow!("不支持上传文件夹").into());
    }
    let size = meta.len();
    if size > 50 * 1024 * 1024 {
        return Err(anyhow!("文件过大（{} MB），上限 50MB", size / 1024 / 1024).into());
    }
    let name = local.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "file".into());
    let data = std::fs::read(local)?;
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(terminal::upload(&conn, "uploads", &name, &data).await?)
}

/// 把文本写到用户在系统「另存为」对话框里选的路径（导出对话用）
#[tauri::command]
fn save_text(path: String, text: String) -> CmdResult<()> {
    write_replace(path.as_ref(), text.as_bytes())?;
    Ok(())
}

/// 把对话里的图片（data URL）另存到用户选的路径
#[tauri::command]
fn save_image(path: String, data_url: String) -> CmdResult<()> {
    use base64::Engine;
    let b64 = data_url.split_once("base64,").map_or(data_url.as_str(), |(_, d)| d);
    write_replace(path.as_ref(), &base64::engine::general_purpose::STANDARD.decode(b64)?)?;
    Ok(())
}

#[tauri::command]
async fn chat_files(state: State<'_, AppState>, host_id: String, cwd: String) -> CmdResult<Vec<String>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(chat::list_files(&conn, &cwd).await?)
}

/// 云端可用技能的 SKILL.md 位置（技能选择器的来源分组和详情预览用）
#[tauri::command]
async fn chat_skills(state: State<'_, AppState>, host_id: String, cwd: String) -> CmdResult<Vec<chat::SkillFile>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(chat::list_skills(&conn, &cwd).await?)
}

/// 预览云主机上的文件（相对路径按对话的工作目录解析）
#[tauri::command]
async fn file_preview(state: State<'_, AppState>, host_id: String, cwd: String, path: String) -> CmdResult<preview::FilePreview> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(preview::read(&conn, &cwd, &path).await?)
}

#[tauri::command]
async fn files_exist(state: State<'_, AppState>, host_id: String, cwd: String, paths: Vec<String>) -> CmdResult<Vec<bool>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(preview::exists(&conn, &cwd, &paths).await?)
}

/// 这些文件相对 git HEAD 的改动（对话里「本轮改动」审查用）
#[tauri::command]
async fn file_diffs(state: State<'_, AppState>, host_id: String, cwd: String, paths: Vec<String>) -> CmdResult<Vec<preview::FileDiff>> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(preview::diffs(&conn, &cwd, &paths).await?)
}

/// 同上，云端经 MCP 改的本机文件
#[tauri::command]
async fn local_diffs(state: State<'_, AppState>, paths: Vec<String>) -> CmdResult<Vec<preview::FileDiff>> {
    let guard = state.guard.clone();
    Ok(tokio::task::spawn_blocking(move || mcp::local_diffs(&guard, &paths)).await?)
}

/// 在资源管理器 / 访达里选中本机文件
#[tauri::command]
fn local_reveal(app: AppHandle, state: State<AppState>, path: String) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    Ok(app.opener().reveal_item_in_dir(mcp::local_path(&state.guard, &path)?)?)
}

/// 把云主机上的文件存到用户在「另存为」里选的本机路径
#[tauri::command]
async fn file_download(state: State<'_, AppState>, host_id: String, cwd: String, path: String, dest: String) -> CmdResult<()> {
    let (conn, _) = get_or_connect(&state, &host_id, None, &Credentials::default()).await?;
    Ok(preview::download(&conn, &cwd, &path, std::path::Path::new(&dest)).await?)
}

/// 回答登录中途的验证码弹窗；answers 为 null 表示取消
#[tauri::command]
fn ssh_prompt_answer(state: State<'_, AppState>, id: String, answers: Option<Vec<String>>) {
    state.prompter.answer(&id, answers);
}

/// 窗口（任务栏）和托盘图标跟随界面主题。macOS 的程序坞图标改不了，菜单栏是系统着色的单色图，都不用换
#[tauri::command]
fn theme_icon(app: AppHandle, theme: String) -> CmdResult<()> {
    if cfg!(target_os = "macos") {
        return Ok(());
    }
    let (icon, tray_icon) = if theme == "neon" {
        (tauri::include_image!("icons/neon.png"), tauri::include_image!("icons/tray.png"))
    } else {
        (tauri::include_image!("icons/minimal.png"), tauri::include_image!("icons/tray-minimal.png"))
    };
    if let Some(w) = app.get_webview_window("main") {
        w.set_icon(icon)?;
    }
    if let Some(tray) = app.tray_by_id("main") {
        tray.set_icon(Some(tray_icon))?;
    }
    Ok(())
}

/// 把主窗口从托盘里叫出来
fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// 系统托盘：左键显示主窗口，右键菜单「显示 / 退出」。只有「退出」会真正结束应用
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let show = MenuItem::with_id(app, "show", "显示 cc-remote-station", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &PredefinedMenuItem::separator(app)?, &quit])?;
    // 托盘用单独的透明底图标（icons/tray.png，由 tray-icon.svg 生成），比带底板的应用图标在 16px 下清爽。
    // macOS 菜单栏用单色模板图（只看透明度，系统按深浅色菜单栏自动着色），并按习惯左键弹菜单
    #[cfg(target_os = "macos")]
    let tray = TrayIconBuilder::with_id("main")
        .icon(tauri::include_image!("icons/tray-template.png"))
        .icon_as_template(true)
        .show_menu_on_left_click(true);
    #[cfg(not(target_os = "macos"))]
    let tray = TrayIconBuilder::with_id("main")
        .icon(tauri::include_image!("icons/tray-minimal.png")) // 默认主题；界面加载后由 theme_icon 按设置换
        .show_menu_on_left_click(false);
    tray.tooltip("cc-remote-station")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if cfg!(target_os = "macos") {
                return; // macOS 左键已经弹菜单
            }
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// 关闭窗口 = 缩到托盘；第一次这样做时弹一条通知告诉用户在哪里退出
fn hide_to_tray(window: &tauri::Window) {
    let _ = window.hide();
    let app = window.app_handle();
    let Ok(dir) = app.path().app_config_dir() else { return };
    let marker = dir.join("tray-hint-shown");
    if marker.exists() {
        return;
    }
    let _ = std::fs::write(&marker, "");
    use tauri_plugin_notification::NotificationExt;
    let (title, body) = if cfg!(target_os = "macos") {
        ("cc-remote-station 仍在后台运行", "点 Dock 图标或菜单栏图标可以重新打开，⌘Q 或菜单栏图标 → 退出。")
    } else {
        ("cc-remote-station 已最小化到托盘", "终端和对话仍在后台运行。点托盘图标打开，右键可以退出。")
    };
    let _ = app.notification().builder().title(title).body(body).show();
}

/// 从 Dock / Finder 启动的 macOS 应用只拿到 /usr/bin:/bin 这样的最小 PATH，
/// Homebrew、nvm 装的 node/npx 都找不到。启动时从用户的登录 shell 读一次完整 PATH（5 秒超时）
#[cfg(target_os = "macos")]
fn load_login_path() {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    const MARK: &str = "__CCWS_PATH__";
    let Ok(mut child) = Command::new(&shell)
        .args(["-ilc", &format!("printf '{MARK}%s{MARK}' \"$PATH\"")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                return;
            }
        }
    }
    let mut out = String::new();
    let _ = child.stdout.take().map(|mut s| s.read_to_string(&mut out));
    if let Some(path) = out.split(MARK).nth(1).filter(|p| !p.is_empty()) {
        // SAFETY: 启动时还没有其他线程读写环境变量
        unsafe { std::env::set_var("PATH", path) };
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::init();
    #[cfg(target_os = "macos")]
    load_login_path();
    let builder = tauri::Builder::default();
    // 再次打开时不起新实例，把已有窗口从托盘叫出来（须最先注册）。
    // 开发版和安装版标识相同，只在 release 启用，免得 tauri dev 被已安装的那份拦下
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| show_main(app)));
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::Pending::default())
        // 点关闭（标题栏 ✕、Alt+F4、任务栏关闭、macOS 红灯）不退出，缩到托盘；真正退出走托盘菜单（macOS 还有 ⌘Q）
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                hide_to_tray(window);
            }
        })
        .setup(|app| {
            setup_tray(app)?;
            let _ = theme_icon(app.handle().clone(), "minimal".into()); // 换不了图标不影响启动
            let dir = app.path().app_config_dir()?;
            std::fs::create_dir_all(&dir)?;
            // 本机标识放本机专用目录（Windows 是 Local，不随漫游配置、目录重定向跑到别的电脑）
            let local = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&local)?;
            forward::init_device(&local);
            let settings_path = dir.join("settings.json");
            let settings = Arc::new(RwLock::new(Settings::load_or_init(&settings_path)?));
            migrate_grants(&settings, &settings_path, &HostStore::new(dir.join("hosts.json")));
            let data_dir = app.path().app_data_dir()?;
            let guard = Arc::new(mcp::Guard::new(settings.clone(), &data_dir));
            let toolbox = Arc::new(mcp::Toolbox::new(settings.clone()));
            let approvals = Arc::new(mcp::Approvals::default());
            let (mcp_port, mcp_forward_port) = tauri::async_runtime::block_on(mcp::serve(
                app.handle().clone(),
                guard.clone(),
                toolbox.clone(),
                HostStore::new(dir.join("hosts.json")),
                approvals.clone(),
                settings_path.clone(),
            ))?;
            app.manage(AppState {
                approvals,
                hosts: HostStore::new(dir.join("hosts.json")),
                known_hosts: dir.join("known_hosts"),
                settings,
                settings_path,
                ui_prefs_path: dir.join("ui.json"),
                cache_default: app.path().app_local_data_dir()?.join("chat-cache"),
                mcp_port,
                mcp_forward_port,
                guard,
                toolbox,
                conns: Default::default(),
                forwarders: forward::Forwarders::new(app.handle().clone()),
                connecting: Default::default(),
                host_gen: Default::default(),
                prompter: ssh::Prompter::new(app.handle().clone()),
                terminals: Default::default(),
                chats: Default::default(),
                chat_launching: Default::default(),
            chat_unconfirmed: Default::default(),
            });
            // 设了「打开应用就建立」的主机，现在就把端口映射建起来
            let state = app.state::<AppState>();
            for h in state.hosts.list()?.into_iter().filter(|h| h.mcp && h.mcp_autostart) {
                state.forwarders.ensure(&h.id);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            hosts_list,
            host_save,
            hosts_import,
            host_delete,
            claude_mcp_state,
            claude_mcp_apply,
            claude_config_read,
            claude_config_set,
            quota_log,
            command_confirm_answer,
            privacy_preview,
            host_check,
            host_preconnect,
            update::update_check,
            update::update_install,
            terminal_open,
            desktop_status,
            desktop_start,
            desktop_stop,
            desktop_password,
            desktop_password_save,
            desktop_reset_password,
            desktop_open,
            ssh_prompt_answer,
            terminal_write,
            terminal_resize,
            terminal_close,
            terminal_paste_image,
            tmux_sessions,
            tmux_kill,
            notify,
            theme_icon,
            settings_get,
            settings_save,
            privacy_revoke,
            settings_regen_token,
            toolbox_save,
            toolbox_test,
            toolbox_builtin,
            toolbox_import_scan,
            mcp_local_port,
            ui_prefs_get,
            ui_prefs_set,
            ui_prefs_reset,
            ssh_config_read,
            audit_days,
            audit_entries,
            backups_list,
            backup_restore,
            mcp_status,
            chat_start,
            chat_send,
            chat_stop,
            chat_wait_session,
            chat_ack_session,
            chat_sessions,
            chat_dirs,
            host_timezone,
            chat_history,
            chat_history_sync,
            chat_history_cached,
            chat_subagent,
            chat_cache_info,
            chat_cache_set_dir,
            chat_cache_clear,
            chat_files,
            chat_skills,
            chat_delete,
            chat_upload,
            clipboard_files,
            file_preview,
            files_exist,
            file_diffs,
            local_diffs,
            local_reveal,
            file_download,
            save_text,
            save_image
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| match event {
            // 工具箱启动的本机命令不会随应用退出自动结束
            tauri::RunEvent::Exit => app.state::<AppState>().toolbox.shutdown(),
            // macOS：窗口藏起来后点 Dock 图标重新打开
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => show_main(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_replace_keeps_old_on_failure() {
        let dir = std::env::temp_dir().join(format!("ccws-write-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("taken")).unwrap();
        let f = dir.join("a.txt");
        std::fs::write(&f, "old, longer").unwrap();
        write_replace(&f, b"new").unwrap();
        assert_eq!(std::fs::read(&f).unwrap(), b"new");
        // 目标是目录，替换失败：临时文件清掉
        assert!(write_replace(&dir.join("taken"), b"x").is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        std::fs::remove_dir_all(&dir).ok();
    }
}
