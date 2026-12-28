//! 内置 MCP 服务：只监听 127.0.0.1，经 SSH 反向转发给云端 Claude Code 使用。
//! 实现 Streamable HTTP 传输的最小子集：POST /mcp 收单条 JSON-RPC，直接返回 JSON（不开 SSE 流）。
//! /mcp/<name> 是工具箱里的本机命令（stdio，见 toolbox.rs），共用同一个令牌。

mod approval;
mod gateway;
mod guard;
mod import;
mod review;
mod tasks;
mod toolbox;
mod tools;

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::connect_info::Connected;
use axum::extract::{ConnectInfo, Path, State};
use axum::serve::IncomingStream;
use axum::http::{HeaderMap, Method, StatusCode, header::AUTHORIZATION};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter};

use crate::hosts::{Host, HostStore};
pub use approval::{Approvals, Decision};
pub use guard::{BackupEntry, Guard};
pub use import::{ImportCandidate, scan as scan_imports};
pub use review::{diffs as local_diffs, resolve as local_path};
pub use toolbox::{TestResult, Toolbox, cloud_url, http_target, validate as validate_toolbox, via_gateway};
use tasks::Tasks;
pub use gateway::{Preview as PrivacyPreview, preview as privacy_preview, set_host_offset};
use tools::ToolOut;

/// 省 token 的用法规则，两个平台共用
macro_rules! usage_rules {
    () => {
        "省 token 用法：① 文件读写/查找/列目录用专用工具，不要用 run_command 跑 type/cat/dir/findstr；\
② 超过约 500 行的文件先用 search_files 定位，再用 read_file 的 offset/limit 读需要的段；\
③ 只想知道哪些文件命中用 search_files 的 output_mode=files_with_matches 或 count，要看命中附近代码传 context（如 3），不必再读整个文件；\
④ 比较两个文件用 run_command 跑 git diff --no-index，不要把两份全文都读进来；\
⑤ 命令输出可能很大时（构建、测试、日志）传 include/exclude 正则或 tail_lines，只拿需要的行；\
⑥ 结果里出现【已截断】说明不完整，按提示缩小范围或继续读；\
⑦ edit_file 失败时会给出行号或最相似的行，按行号读那几行即可，不必重读整个文件；\
⑧ 互不依赖的多个读取/搜索在同一条消息里并行调用。"
    };
}

#[cfg(windows)]
const INSTRUCTIONS: &str = concat!(
    "这些工具操作的是用户本地的 Windows 电脑（经 cc-remote-station 的 SSH 隧道提供），不是当前这台云主机。\
先调用 list_allowed_roots 查看允许访问的目录；为保护隐私，目录显示为 [名字]（如 [project]\\src\\main.rs，用户目录为 [home]），用户名、计算机名、git 姓名邮箱显示为 [@user] [@pc] [@git-user] [@git-email]，都按这个写法传，本机会换成真实值。写入、修改、删除前会自动备份。\
构建、测试等长命令用 run_command 的 background=true，再用 command_output 取输出。\n",
    usage_rules!()
);
#[cfg(not(windows))]
const INSTRUCTIONS: &str = concat!(
    "这些工具操作的是用户本地的 Mac 电脑（经 cc-remote-station 的 SSH 隧道提供），不是当前这台云主机。\
先调用 list_allowed_roots 查看允许访问的目录；为保护隐私，目录显示为 [名字]（如 [project]/src/main.rs，用户目录为 [home]），用户名、计算机名、git 姓名邮箱显示为 [@user] [@pc] [@git-user] [@git-email]，都按这个写法传，本机会换成真实值。写入、修改、删除前会自动备份。\
构建、测试等长命令用 run_command 的 background=true，再用 command_output 取输出。\n",
    usage_rules!()
);

pub struct McpState {
    guard: Arc<Guard>,
    tasks: Tasks,
    toolbox: Arc<Toolbox>,
    app: AppHandle,
    /// 取发起请求的主机（名字、命令管控模式）
    hosts: HostStore,
    approvals: Arc<Approvals>,
    /// 确认弹窗里「总是允许」写白名单时保存设置
    settings_path: PathBuf,
}

/// 内置工具列表（界面展示用）
pub fn builtin_tools() -> Value {
    tools::list()
}

/// 内置服务优先用的本机端口：固定下来界面上的「本机 127.0.0.1:端口」才不会每次启动都变
pub const PREFERRED_PORT: u16 = 47800;

/// 只收 SSH 反向转发连接的端口（启动时系统分配）：从这里进来的一定是转发来的，认不出主机就拒绝
static FORWARD_PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();
/// 本机程序用的端口
static LOCAL_PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();

/// host:port 是不是内置服务自己（旧版 SSE 直连映射不能指过来：那样绕开按主机的授权）
pub fn is_self(host: &str, port: u16) -> bool {
    let ours = LOCAL_PORT.get() == Some(&port) || FORWARD_PORT.get() == Some(&port);
    ours && (host.eq_ignore_ascii_case("localhost") || host.parse().is_ok_and(reaches_us))
}

/// 连这个地址能不能到内置服务：服务只听 127.0.0.1（0.0.0.0 在 Linux 上连的也是它）；
/// 127.0.0.2 等其他回环地址、::1 上同端口可以是别的独立服务，不算
fn reaches_us(ip: std::net::IpAddr) -> bool {
    match ip.to_canonical() {
        std::net::IpAddr::V4(v4) => v4 == std::net::Ipv4Addr::LOCALHOST || v4.is_unspecified(),
        std::net::IpAddr::V6(_) => false,
    }
}

/// 转发拨号的实际地址是不是本机程序用的固定端口。配置里的名字可能解析到这里（is_self 只认字面地址），
/// 转发连接到了固定端口、登记又过期的话会被当成本机程序，所以拨号时按解析结果再拦一次。
/// 转发进来的连接只该接到转发端口
pub fn is_local_entry(addr: std::net::SocketAddr) -> bool {
    LOCAL_PORT.get() == Some(&addr.port()) && reaches_us(addr.ip())
}

/// 启动服务（只听 127.0.0.1），返回（本机程序用的端口，SSH 反向转发用的端口）。
/// 本机程序用的端口固定，被占用时退回系统分配；转发用的另开一个，两类连接靠端口区分
pub async fn serve(
    app: AppHandle,
    guard: Arc<Guard>,
    toolbox: Arc<Toolbox>,
    hosts: HostStore,
    approvals: Arc<Approvals>,
    settings_path: PathBuf,
) -> Result<(u16, u16)> {
    // 网卡、时区要起 PowerShell 取，约 1 秒，先在后台取好
    gateway::warm_up_machine();
    let state = Arc::new(McpState { guard, tasks: Tasks::default(), toolbox, app, hosts, approvals, settings_path });
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", PREFERRED_PORT)).await {
        Ok(l) => l,
        Err(e) => {
            log::warn!("本机端口 {PREFERRED_PORT} 不可用（{e}），改用随机端口");
            tokio::net::TcpListener::bind("127.0.0.1:0").await?
        }
    };
    let forwarded = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let (port, fwd_port) = (listener.local_addr()?.port(), forwarded.local_addr()?.port());
    let _ = FORWARD_PORT.set(fwd_port);
    let _ = LOCAL_PORT.set(port);
    let router = Router::new()
        .route("/mcp", post(handle).get(|| async { StatusCode::METHOD_NOT_ALLOWED }))
        .route("/mcp/{name}", any(proxy))
        .with_state(state);
    for l in [listener, forwarded] {
        let router = router.clone();
        tauri::async_runtime::spawn(async move {
            // 接受连接时认出经反向转发进来的是哪台主机
            if let Err(e) = axum::serve(l, router.into_make_service_with_connect_info::<Peer>()).await {
                log::error!("MCP 服务退出: {e}");
            }
        });
    }
    Ok((port, fwd_port))
}

fn authorized(st: &McpState, headers: &HeaderMap) -> bool {
    let expected = format!("Bearer {}", st.guard.settings.read().unwrap().token);
    headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) == Some(expected.as_str())
}

/// 连接从哪来：接受连接时认定，整条连接上的请求都沿用，不受转发登记后来删除的影响。
/// 先按（源端口，本服务端口）查转发登记：查到就是那台主机，哪个端口进来的都一样（防转发映射直接指到本机程序用的端口）；
/// 查不到时，转发端口进来的为 Forwarded(None)（登记已失效，拒绝），本机程序用的端口进来的才是 Local
#[derive(Clone)]
enum Peer {
    Local,
    Forwarded(Option<String>),
}

impl Connected<IncomingStream<'_, tokio::net::TcpListener>> for Peer {
    fn connect_info(s: IncomingStream<'_, tokio::net::TcpListener>) -> Self {
        let local = s.io().local_addr().map_or(0, |a| a.port());
        match crate::ssh::peer_host(s.remote_addr().port(), local) {
            Some(principal) => Peer::Forwarded(Some(principal)),
            None if FORWARD_PORT.get() == Some(&local) => Peer::Forwarded(None),
            None => Peer::Local,
        }
    }
}

/// 请求来自哪台主机：本机程序为 None。从转发端口进来却认不出主机（登记已失效）或读不到主机配置（刚删除等）的拒绝，
/// 不能当本机程序放行
fn peer_of(st: &McpState, peer: &Peer) -> Result<Option<Host>, Response> {
    match peer {
        Peer::Local => Ok(None),
        Peer::Forwarded(None) => Err((StatusCode::FORBIDDEN, "认不出发起请求的主机（转发连接的来源登记已失效），请重试").into_response()),
        // 登记的是建 SSH 连接时的 id + 登录身份：主机记录换了地址或账号后，旧连接上的请求不算新身份的
        Peer::Forwarded(Some(principal)) => {
            let id = principal.split('#').next().unwrap_or_default();
            let host = st.hosts.get(id).map_err(|_| (StatusCode::FORBIDDEN, "发起请求的主机已不在主机列表里").into_response())?;
            if host.principal() != *principal {
                return Err((StatusCode::FORBIDDEN, "这台主机的登录身份已更改，旧连接上的请求被拒绝").into_response());
            }
            Ok(Some(host))
        }
    }
}

/// 工具箱里的本机命令和 HTTP 服务；旧版 SSE 走自己的端口映射，不经过这里
async fn proxy(
    State(st): State<Arc<McpState>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Path(name): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !authorized(&st, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(item) = st.toolbox.enabled(&name).filter(toolbox::via_gateway) else {
        return (StatusCode::NOT_FOUND, format!("MCP 工具箱里没有已启用的「{name}」")).into_response();
    };
    let host = match peer_of(&st, &peer) {
        Ok(h) => h,
        Err(r) => return r,
    };
    if let Some(h) = host.as_ref().filter(|h| !crate::host_uses(h, &name)) {
        return (StatusCode::FORBIDDEN, format!("主机「{}」没有共享「{name}」", h.name)).into_response();
    }
    let host = host.map(|h| h.name);
    match item.source {
        crate::settings::Source::Stdio { .. } => toolbox::stdio(&st, &item, host.as_deref(), method, body).await,
        crate::settings::Source::Http { .. } => toolbox::http(st.clone(), &item, host, method, &headers, body).await,
    }
}

/// 写审计并通知前端「最近活动」
fn record(st: &McpState, entry: &Value) {
    st.guard.audit(entry);
    let _ = st.app.emit("mcp-activity", entry);
}

async fn handle(
    State(st): State<Arc<McpState>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Json(req): Json<Value>,
) -> Response {
    if !authorized(&st, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let host = match peer_of(&st, &peer) {
        Ok(h) => h,
        Err(r) => return r,
    };
    // 经转发进来的：这台主机得选了内置工具（本机程序直连不受限）
    if let Some(h) = host.as_ref().filter(|h| !crate::host_uses(h, crate::settings::BUILTIN_NAME)) {
        return (StatusCode::FORBIDDEN, format!("主机「{}」没有共享内置工具", h.name)).into_response();
    }
    // 没有 id 的是通知（如 notifications/initialized），按协议回 202 且无内容
    let Some(id) = req.get("id").cloned() else {
        return StatusCode::ACCEPTED.into_response();
    };
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
    let result = match req["method"].as_str().unwrap_or("") {
        "initialize" => Ok(json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "cc-remote-station", "version": env!("CARGO_PKG_VERSION") },
            "instructions": INSTRUCTIONS,
        })),
        "ping" => Ok(json!({})),
        "tools/list" => {
            // 关掉的工具不列：Claude Code 只在连接时拉一次，已开着的会话靠 call_tool 拒绝
            let off = st.guard.settings.read().unwrap().disabled_tools.clone();
            let mut list = tools::list();
            if let Some(a) = list.as_array_mut() {
                a.retain(|t| !off.iter().any(|n| t["name"] == n.as_str()));
            }
            Ok(json!({ "tools": list }))
        }
        "tools/call" => Ok(call_tool(&st, &params, host.as_ref()).await),
        other => Err(json!({ "code": -32601, "message": format!("未知方法：{other}") })),
    };
    let body = match result {
        Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
        Err(e) => json!({ "jsonrpc": "2.0", "id": id, "error": e }),
    };
    Json(body).into_response()
}

/// 执行工具、写审计并通知前端；工具失败按 MCP 约定放在 isError 里返回，让 Claude 看到原因
/// host：发起请求的主机；本机其他程序直连时为 None
async fn call_tool(st: &McpState, params: &Value, host: Option<&Host>) -> Value {
    let name = params["name"].as_str().unwrap_or("");
    let mut args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    // 隐私网关：进来还原参数（审计记的是真实路径），出去脱敏
    let mut gw = gateway::Gateway::new(st, host);
    gw.inbound(&mut args);
    let started = Instant::now();
    let off = st.guard.settings.read().unwrap().disabled_tools.iter().any(|n| n == name);
    let result = if off {
        Err(anyhow::anyhow!("工具 {name} 已被用户在 cc-remote-station 里关闭（内置能力 → 权限）"))
    } else {
        tools::call(st, &mut gw, name, &args, host).await
    };
    let error = result.as_ref().err().map(|e| format!("{e:#}"));
    let content = match result {
        Ok(ToolOut::Text(text)) => json!([{ "type": "text", "text": gw.outbound(name, &text) }]),
        Ok(ToolOut::Image { data, mime }) => json!([{ "type": "image", "data": data, "mimeType": mime }]),
        Err(_) => json!([{ "type": "text", "text": gw.outbound(name, error.as_deref().unwrap_or_default()) }]),
    };
    // 返回给模型的字节数和是否触顶，用来看哪些调用最费 token
    let sent = content[0]["text"].as_str().or(content[0]["data"].as_str()).unwrap_or_default();
    let entry = json!({
        "bytes": sent.len(),
        "capped": sent.contains(tools::CAPPED),
        "ts": chrono::Local::now().to_rfc3339(),
        "tool": name,
        "host": host.map(|h| h.name.as_str()),
        "args": abbreviate(&args),
        "ok": error.is_none(),
        "error": error,
        "ms": started.elapsed().as_millis() as u64,
        "privacy": (!gw.stats.is_empty()).then_some(&gw.stats),
    });
    record(st, &entry);
    if entry["ok"] == true {
        json!({ "content": content })
    } else {
        json!({ "content": content, "isError": true })
    }
}

/// 审计里只记大字段的开头，避免日志被文件内容撑爆
fn abbreviate(args: &Value) -> Value {
    let mut args = args.clone();
    if let Some(map) = args.as_object_mut() {
        for v in map.values_mut() {
            let short = v.as_str().filter(|s| s.chars().count() > 200).map(|s| {
                format!("{}…（共 {} 字符）", s.chars().take(200).collect::<String>(), s.chars().count())
            });
            if let Some(short) = short {
                *v = json!(short);
            }
        }
    }
    args
}
