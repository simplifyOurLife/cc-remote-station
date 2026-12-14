//! MCP 工具箱：每个条目一条端口映射（云端 127.0.0.1:云端端口 → 本机目标），由 SSH 反向转发建立。
//! 本机命令（stdio）由这里启动并桥接成内置服务下的 /mcp/<name>（只做请求/响应，服务端主动发的通知不转发）；
//! HTTP 服务（Streamable HTTP）也经 /mcp/<name> 转发到它的地址。两者都过隐私网关（路径、身份）。
//! 旧版 SSE 协议的 HTTP 服务仍直接转发到它的 host:port，不过网关。

use anyhow::{Context, Result, anyhow, bail, ensure};
use axum::Json;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStderr, ChildStdout};
use tokio::sync::oneshot;

use super::McpState;
use super::gateway::{Relay, Stats};
use crate::settings::{BUILTIN_CLOUD_NAME, BUILTIN_NAME, KeyValue, Settings, Source, ToolboxItem};

/// 工具调用可能很长（浏览器操作、构建等）
const CALL_TIMEOUT: Duration = Duration::from_secs(600);
/// 首次 npx/uvx 可能要先下载包
const START_TIMEOUT: Duration = Duration::from_secs(120);
/// 转给进程的通知写不进去最多等这么久
const NOTIFY_TIMEOUT: Duration = Duration::from_secs(30);
/// 连接测试的整体期限；标准 HTTP 测试结束后另给关闭测试会话的时间
const TEST_TIMEOUT: Duration = Duration::from_secs(START_TIMEOUT.as_secs() + 10);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(10);

fn test_late() -> anyhow::Error {
    anyhow!("超过 {} 秒没有完成", TEST_TIMEOUT.as_secs())
}
const PROTOCOL_VERSION: &str = "2025-06-18";

type Slot = Arc<tokio::sync::Mutex<Option<Arc<StdioProc>>>>;

pub struct Toolbox {
    settings: Arc<RwLock<Settings>>,
    /// 每个本机命令一个槽；槽各自加锁，某个服务启动慢不会卡住别的
    slots: Mutex<HashMap<String, Slot>>,
    http: reqwest::Client,
}

#[derive(Serialize)]
pub struct TestResult {
    pub server: String,
    pub tools: Vec<ToolBrief>,
}

#[derive(Serialize)]
pub struct ToolBrief {
    pub name: String,
    pub description: String,
}

impl Toolbox {
    pub fn new(settings: Arc<RwLock<Settings>>) -> Self {
        // 局域网/本机服务不走系统代理；SSE 是长连接，不设整体超时
        let http = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("创建 HTTP 客户端");
        Self { settings, slots: Default::default(), http }
    }

    /// 已启用的条目；停用或不存在的一律拒绝
    pub fn enabled(&self, name: &str) -> Option<ToolboxItem> {
        self.settings.read().unwrap().toolbox.iter().find(|i| i.enabled && i.name == name).cloned()
    }

    /// 配置保存后调用：结束已删除、已停用或参数改过的进程，下次请求按新配置启动
    /// 正在启动的槽（锁被占着）等它启动完再按当时的配置查一次，免得停用、改参数前起的进程留下来
    pub fn prune(&self) {
        let items = self.settings.read().unwrap().toolbox.clone();
        for slot in self.slots.lock().unwrap().values() {
            match slot.try_lock() {
                Ok(mut slot) => prune_slot(&mut slot, &items),
                Err(_) => {
                    let (slot, settings) = (slot.clone(), self.settings.clone());
                    tauri::async_runtime::spawn(async move {
                        let mut slot = slot.lock().await;
                        let items = settings.read().unwrap().toolbox.clone();
                        prune_slot(&mut slot, &items);
                    });
                }
            }
        }
    }

    /// 应用退出时结束所有子进程（Windows 不会随父进程自动结束）
    pub fn shutdown(&self) {
        for slot in self.slots.lock().unwrap().values() {
            if let Some(p) = slot.try_lock().ok().and_then(|mut s| s.take()) {
                p.kill();
            }
        }
    }

    async fn proc(&self, item: &ToolboxItem) -> Result<Arc<StdioProc>> {
        let slot = self.slots.lock().unwrap().entry(item.name.clone()).or_default().clone();
        let mut slot = slot.lock().await;
        // 调用方拿配置快照到这里之间可能刚保存过：先确认快照还是当前配置，再复用或清理槽里的进程——
        // 过期的请求直接失败，不能按旧快照把别的请求按新配置起的进程当成不匹配结束掉。
        // 启动完发布前再查一次（保存后的 prune 可能在建槽之前就跑完了，看不到这个槽）
        let current = || self.enabled(&item.name).is_some_and(|i| i == *item);
        ensure!(current(), "「{}」的配置刚改过或已停用", item.name);
        if let Some(p) = slot.as_ref().filter(|p| p.alive() && p.item == *item) {
            return Ok(p.clone());
        }
        if let Some(old) = slot.take() {
            old.kill();
        }
        let p = StdioProc::spawn(item.clone()).await?;
        if !current() {
            p.kill();
            bail!("「{}」的配置刚改过或已停用", item.name);
        }
        *slot = Some(p.clone());
        Ok(p)
    }

    /// 用当前（可能未保存的）配置直接连一次服务，列出工具
    pub async fn test(&self, item: &ToolboxItem) -> Result<TestResult> {
        // 标准 HTTP 自己管期限：测试本身到点也要留出时间关掉已建立的会话
        if let Source::Http { url, headers, legacy_sse: false } = &item.source {
            return self.test_http(url, headers).await;
        }
        let run = async {
            match &item.source {
                Source::Stdio { .. } => {
                    let p = StdioProc::spawn(item.clone()).await?;
                    let _reaper = Reaper(Some(p.clone()));
                    let list = p.request("tools/list", Some(json!({})), Duration::from_secs(60)).await;
                    summarize(p.init.get().unwrap_or(&Value::Null), &rpc_result(list?)?)
                }
                Source::Http { url, headers, .. } => self.test_sse(url, headers).await,
            }
        };
        tokio::time::timeout(TEST_TIMEOUT, run).await.unwrap_or_else(|_| Err(test_late()))
    }

    fn post(&self, url: &str, headers: &[KeyValue], msg: &Value, session: Option<&str>) -> reqwest::RequestBuilder {
        let mut req = self
            .http
            .post(url)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", PROTOCOL_VERSION)
            .body(msg.to_string());
        for kv in headers {
            req = req.header(&kv.key, &kv.value);
        }
        if let Some(s) = session {
            req = req.header("mcp-session-id", s);
        }
        req
    }

    /// 测试步骤共用 TEST_TIMEOUT 的截止时间；拿到会话 id 后另给关闭会话 CLOSE_TIMEOUT，测试超时也照样关
    async fn test_http(&self, url: &str, headers: &[KeyValue]) -> Result<TestResult> {
        let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
        let init = async { ok_status(self.post(url, headers, &rpc(1, "initialize", init_params()), None).send().await?).await };
        let resp = tokio::time::timeout_at(deadline, init).await.unwrap_or_else(|_| Err(test_late()))?;
        let session = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_string);
        let steps = async {
            let init = rpc_result(read_rpc(resp, 1).await?)?;
            let initialized = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
            self.post(url, headers, &initialized, session.as_deref()).send().await?;
            let resp = self.post(url, headers, &rpc(2, "tools/list", json!({})), session.as_deref()).send().await?;
            let list = rpc_result(read_rpc(ok_status(resp).await?, 2).await?)?;
            summarize(&init, &list)
        };
        let result = tokio::time::timeout_at(deadline, steps).await.unwrap_or_else(|_| Err(test_late()));
        // 拿到会话 id 后无论成败（含超时）都关掉测试会话（带上配置的鉴权头）；服务支持关闭却关失败要报出来
        let Some(s) = &session else { return result };
        let close = tokio::time::timeout(CLOSE_TIMEOUT, self.close_session(url, headers, s))
            .await
            .unwrap_or_else(|_| Err(anyhow!("{} 秒内没有响应", CLOSE_TIMEOUT.as_secs())));
        match (result, close) {
            (r, Ok(())) => r,
            (Ok(t), Err(e)) => Err(e.context(format!("连接成功、列出 {} 个工具，但关闭测试会话失败", t.tools.len()))),
            (Err(e), Err(c)) => Err(anyhow!("{e:#}；关闭测试会话也失败：{c:#}")),
        }
    }

    /// 结束 Streamable HTTP 会话；405 表示服务不支持主动关闭，按规范不算失败
    async fn close_session(&self, url: &str, headers: &[KeyValue], session: &str) -> Result<()> {
        let mut req = self.http.delete(url).header("mcp-protocol-version", PROTOCOL_VERSION).header("mcp-session-id", session);
        for kv in headers {
            req = req.header(&kv.key, &kv.value);
        }
        let resp = req.send().await?;
        if resp.status().as_u16() == 405 {
            return Ok(());
        }
        ok_status(resp).await.map(drop)
    }

    async fn test_sse(&self, url: &str, headers: &[KeyValue]) -> Result<TestResult> {
        let mut req = self.http.get(url).header(header::ACCEPT, "text/event-stream");
        for kv in headers {
            req = req.header(&kv.key, &kv.value);
        }
        let mut events = SseReader::new(ok_status(req.send().await?).await?);
        let endpoint = loop {
            match events.next().await? {
                Some((event, data)) if event == "endpoint" => break data,
                Some(_) => continue,
                None => bail!("SSE 流没有给出 endpoint 事件，可能不是旧版 SSE 协议"),
            }
        };
        let endpoint = reqwest::Url::parse(url)?.join(&endpoint)?.to_string();
        ok_status(self.post(&endpoint, headers, &rpc(1, "initialize", init_params()), None).send().await?).await?;
        let init = rpc_result(events.wait_rpc(1).await?)?;
        let initialized = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        self.post(&endpoint, headers, &initialized, None).send().await?;
        ok_status(self.post(&endpoint, headers, &rpc(2, "tools/list", json!({})), None).send().await?).await?;
        let list = rpc_result(events.wait_rpc(2).await?)?;
        summarize(&init, &list)
    }
}

/// HTTP 条目在本机一侧的转发目标 host:port
pub fn http_target(url: &str) -> Result<(String, u16)> {
    let u = reqwest::Url::parse(url).with_context(|| format!("地址无效：{url}"))?;
    let host = u.host_str().context("地址里没有主机")?.trim_matches(['[', ']']).to_string();
    Ok((host, u.port_or_known_default().context("地址里没有端口")?))
}

/// 经内置服务 /mcp/<name> 转发（过隐私网关）；只有旧版 SSE 直接转发到服务自己的端口
pub fn via_gateway(item: &ToolboxItem) -> bool {
    !matches!(item.source, Source::Http { legacy_sse: true, .. })
}

/// 云端 Claude Code 用的地址：经网关的是内置服务下的 /mcp/<name>；
/// 旧版 SSE 把本机地址的 host:port 换成云端 127.0.0.1:云端端口，路径不变
pub fn cloud_url(item: &ToolboxItem, remote_port: u16) -> Result<String> {
    match &item.source {
        _ if via_gateway(item) => Ok(format!("http://127.0.0.1:{remote_port}/mcp/{}", item.name)),
        Source::Stdio { .. } => unreachable!(),
        Source::Http { url, .. } => {
            let mut u = reqwest::Url::parse(url)?;
            u.set_host(Some("127.0.0.1"))?;
            u.set_port(Some(remote_port)).map_err(|_| anyhow!("无法设置端口"))?;
            Ok(u.to_string())
        }
    }
}

/// 校验工具箱配置：名字要拼进云端命令和 URL 路径，只允许安全字符；云端端口不能重复
pub fn validate(items: &[ToolboxItem], builtin_port: u16) -> Result<()> {
    for (i, item) in items.iter().enumerate() {
        let n = &item.name;
        let p = item.remote_port;
        ensure!(p >= 1024, "「{n}」的云端端口要在 1024–65535 之间");
        ensure!(p != builtin_port, "「{n}」的云端端口 {p} 已被内置工具占用");
        ensure!(!items[..i].iter().any(|o| o.remote_port == p), "云端端口 {p} 重复");
        ensure!(
            !n.is_empty() && n.len() <= 32 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "名字「{n}」无效：只能用英文字母、数字、- 和 _，最多 32 个字符"
        );
        ensure!(n != BUILTIN_NAME && n != BUILTIN_CLOUD_NAME, "名字「{n}」已被内置工具占用");
        ensure!(!items[..i].iter().any(|o| o.name == *n), "名字「{n}」重复");
        match &item.source {
            Source::Stdio { command, .. } => ensure!(!command.trim().is_empty(), "「{n}」没有填启动命令"),
            Source::Http { url, .. } => {
                ensure!(url.starts_with("http://") || url.starts_with("https://"), "「{n}」的地址要以 http:// 或 https:// 开头");
                let (host, port) = http_target(url).with_context(|| format!("「{n}」"))?;
                ensure!(via_gateway(item) || !super::is_self(&host, port), "「{n}」的地址指向本应用的内置服务，旧版 SSE 不能这样映射");
            }
        }
    }
    Ok(())
}

/// 本机命令：把云端发来的 JSON-RPC 转给进程，换回原始 id 后返回
/// host：发起请求的主机名（按转发源端口认出），记进审计；本机其他程序直连时为 None
pub async fn stdio(st: &McpState, item: &ToolboxItem, host: Option<&str>, method: Method, body: Bytes) -> Response {
    match method {
        Method::POST => {}
        // 桥接不分会话，结束会话无事可做
        Method::DELETE => return StatusCode::OK.into_response(),
        _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
    let Ok(mut req) = serde_json::from_slice::<Value>(&body) else {
        return (StatusCode::BAD_REQUEST, "需要单条 JSON-RPC 消息").into_response();
    };
    let mut relay = Relay::new(st);
    relay.inbound(&mut req);
    let rpc_method = req["method"].as_str().unwrap_or("").to_string();
    let Some(id) = req.get("id").cloned() else {
        // 通知：initialized 在启动握手时已经发过，其余原样转给进程
        if rpc_method != "notifications/initialized" {
            if let Ok(p) = st.toolbox.proc(item).await {
                // 进程不读输入时别让这个请求一直挂着（也就一直占着 stdin 锁）
                if tokio::time::timeout(NOTIFY_TIMEOUT, p.write(&req)).await.is_err() {
                    p.kill();
                }
            }
        }
        return StatusCode::ACCEPTED.into_response();
    };
    let started = Instant::now();
    let outcome = async {
        let p = st.toolbox.proc(item).await?;
        // 进程在启动时已由网关握手，多个云端会话共用同一个进程，各自的 initialize 都回缓存的结果
        if rpc_method == "initialize" {
            return Ok(json!({ "result": p.init.get().cloned().unwrap_or_default() }));
        }
        p.request(&rpc_method, req.get("params").cloned(), CALL_TIMEOUT).await
    }
    .await;
    let mut resp = outcome
        .unwrap_or_else(|e| json!({ "error": { "code": -32000, "message": format!("{}：{e:#}", item.name) } }));
    relay.outbound(&mut resp);
    resp["jsonrpc"] = json!("2.0");
    resp["id"] = id;
    if rpc_method == "tools/call" {
        audit_call(st, &item.name, host, &req, &resp, &relay.stats, started);
    }
    Json(resp).into_response()
}

/// 转发 HTTP 服务时保留的请求头（其余如云端的 Authorization 不往外发）
const PASS_REQUEST: [&str; 5] = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];

/// HTTP 服务（Streamable HTTP）：云端经这里访问，配置里的请求头（API Key 等）在本机加上，不发到云端。
/// 请求还原参数，JSON 响应整条脱敏；SSE 响应逐行改写 data 后照样流式返回
pub async fn http(st: Arc<McpState>, item: &ToolboxItem, host: Option<String>, method: Method, headers: &HeaderMap, body: Bytes) -> Response {
    let Source::Http { url, headers: extra, .. } = &item.source else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut relay = Relay::new(&st);
    let mut msg = serde_json::from_slice::<Value>(&body).ok();
    let body = match &mut msg {
        Some(m) => {
            relay.inbound(m);
            Bytes::from(m.to_string())
        }
        None => body,
    };
    let mut req = st.toolbox.http.request(method, url).body(body);
    for name in PASS_REQUEST {
        if let Some(v) = headers.get(name) {
            req = req.header(name, v);
        }
    }
    for kv in extra {
        req = req.header(&kv.key, &kv.value);
    }
    let started = Instant::now();
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => return (StatusCode::BAD_GATEWAY, format!("{}：{e}", item.name)).into_response(),
    };
    let mut out = Response::builder().status(resp.status());
    for name in [header::CONTENT_TYPE.as_str(), "mcp-session-id"] {
        if let Some(v) = resp.headers().get(name) {
            out = out.header(name, v);
        }
    }
    // 要记审计的工具调用
    let call = msg.filter(|m| m["method"] == "tools/call");
    let is_stream = resp.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("text/event-stream"));
    if !is_stream {
        // 正文中途读失败（上游断开等）：不能沿用上游的成功状态回空正文，报网关错误并记进审计
        let bytes = match resp.bytes().await {
            Ok(b) => b,
            Err(e) => {
                let mut msg = Value::String(format!("{}：读取上游响应失败：{e}", item.name));
                relay.outbound(&mut msg);
                let msg = msg.as_str().unwrap_or_default().to_string();
                if let Some(c) = &call {
                    let err = json!({ "jsonrpc": "2.0", "id": c["id"], "error": { "code": -32000, "message": msg } });
                    audit_call(&st, &item.name, host.as_deref(), c, &err, &relay.stats, started);
                }
                return (StatusCode::BAD_GATEWAY, msg).into_response();
            }
        };
        let body = match serde_json::from_slice::<Value>(&bytes) {
            Ok(mut v) => {
                relay.outbound(&mut v);
                if let Some(c) = &call {
                    audit_call(&st, &item.name, host.as_deref(), c, &v, &relay.stats, started);
                }
                Bytes::from(v.to_string())
            }
            Err(_) if bytes.is_empty() => bytes,
            // 纯文本错误等非 JSON 正文也当文字过网关，不原样带出本机路径、身份
            Err(_) => {
                let mut v = Value::String(String::from_utf8_lossy(&bytes).into_owned());
                relay.outbound(&mut v);
                Bytes::from(v.as_str().unwrap_or_default().to_string())
            }
        };
        return out.body(Body::from(body)).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }
    let server = item.name.clone();
    let state = (resp, SseBuf::default(), relay, call, false);
    let stream = futures_util::stream::unfold(state, move |(mut resp, mut buf, mut relay, mut call, ended)| {
        let (st, server, host) = (st.clone(), server.clone(), host.clone());
        async move {
            if ended {
                return None;
            }
            loop {
                // 按完整事件处理（空行结束）：一个事件可以有多条 data，拼起来才是完整的 JSON
                let event = match buf.take_event() {
                    Ok(e) => e,
                    // 单个事件超过上限（收完的或还在收的）：回一条 JSON-RPC 错误后结束流，不交出、不无限缓冲
                    Err(e) => {
                        let id = call.as_ref().map_or(Value::Null, |c| c["id"].clone());
                        let err = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": format!("{server}：上游{e}，已中断") } });
                        if let Some(c) = call.take() {
                            audit_call(&st, &server, host.as_deref(), &c, &err, &relay.stats, started);
                        }
                        let out = Bytes::from(format!("data: {err}\n\n"));
                        return Some((Ok::<_, std::convert::Infallible>(out), (resp, buf, relay, call, true)));
                    }
                };
                let Some(block) = event else {
                    match resp.chunk().await {
                        Ok(Some(c)) => {
                            buf.push(&c);
                            continue;
                        }
                        // 流结束：没收完的半个事件按规范丢弃，不发出去
                        _ => return None,
                    }
                };
                let (out, msg) = relay_event(&String::from_utf8_lossy(&block), &mut relay);
                if let Some(v) = msg.filter(|v| call.as_ref().is_some_and(|c| c["id"] == v["id"] && v.get("method").is_none())) {
                    audit_call(&st, &server, host.as_deref(), &call.take().unwrap(), &v, &relay.stats, started);
                }
                return Some((Ok::<_, std::convert::Infallible>(Bytes::from(out)), (resp, buf, relay, call, false)));
            }
        }
    });
    out.body(Body::from_stream(stream)).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

/// 单个 SSE 事件最多缓冲这么多，超过就报错，不无限累积
const SSE_EVENT_LIMIT: usize = 16 << 20;

/// SSE 字节缓冲：CRLF、LF、单独的 CR 三种换行（规范都允许）统一成 LF，跨数据块的 CRLF 也只算一个
#[derive(Default)]
struct SseBuf {
    buf: Vec<u8>,
    /// 上一块以 CR 结尾：下一块开头的 LF 是同一个换行
    cr: bool,
    /// buf 里这个位置之前已确认没有事件分隔（空行），下次从这里接着找，不从头重扫
    scanned: usize,
}

impl SseBuf {
    fn push(&mut self, chunk: &[u8]) {
        for &b in chunk {
            if std::mem::take(&mut self.cr) && b == b'\n' {
                continue;
            }
            if b == b'\r' {
                self.cr = true;
                self.buf.push(b'\n');
            } else {
                self.buf.push(b);
            }
        }
    }

    /// 取出下一个完整事件（含结尾空行）；还没收完返回 Ok(None)。
    /// 单个事件（收完的或还在收的）超过上限都报错，调用方据此中断，不交出也不继续缓冲
    fn take_event(&mut self) -> Result<Option<Vec<u8>>> {
        let from = self.scanned;
        let Some(pos) = self.buf[from..].windows(2).position(|w| w == b"\n\n") else {
            ensure!(self.buf.len() <= SSE_EVENT_LIMIT, "单个 SSE 事件超过 {} MB", SSE_EVENT_LIMIT >> 20);
            // 最后一个字节可能是分隔的前半个换行，留着下次一起看
            self.scanned = self.buf.len().saturating_sub(1);
            return Ok(None);
        };
        let end = from + pos + 2;
        ensure!(end <= SSE_EVENT_LIMIT, "单个 SSE 事件超过 {} MB", SSE_EVENT_LIMIT >> 20);
        self.scanned = 0;
        Ok(Some(self.buf.drain(..end).collect()))
    }
}

/// 一个 SSE 事件（不含 \r）过网关：各条 data 拼成一段，是 JSON 就整条脱敏后单行发出（返回它，供审计），
/// 不是 JSON 也当文字脱敏，按原来的行数发出；event / id / 注释等其他行原样保留
fn relay_event(block: &str, relay: &mut Relay) -> (String, Option<Value>) {
    let (mut other, mut data) = (String::new(), Vec::new());
    for line in block.lines() {
        match line.strip_prefix("data:") {
            Some(d) => data.push(d.strip_prefix(' ').unwrap_or(d)),
            None if !line.is_empty() => other += &format!("{line}\n"),
            None => {}
        }
    }
    if data.is_empty() {
        return (if other.is_empty() { String::new() } else { other + "\n" }, None);
    }
    let joined = data.join("\n");
    let (lines, msg) = match serde_json::from_str::<Value>(&joined) {
        Ok(mut v) => {
            relay.outbound(&mut v);
            (format!("data: {v}\n"), Some(v))
        }
        Err(_) => {
            let mut v = Value::String(joined);
            relay.outbound(&mut v);
            (v.as_str().unwrap_or_default().split('\n').map(|l| format!("data: {l}\n")).collect(), None)
        }
    };
    (format!("{other}{lines}\n"), msg)
}

/// 工具失败的原因：JSON-RPC 错误或 isError 的第一段文字；成功返回 None
fn call_error(resp: &Value) -> Option<String> {
    if let Some(e) = resp.get("error") {
        return Some(e["message"].as_str().map(str::to_string).unwrap_or_else(|| e.to_string()));
    }
    (resp["result"]["isError"] == true)
        .then(|| resp["result"]["content"][0]["text"].as_str().unwrap_or("工具返回失败").to_string())
}

fn audit_call(st: &McpState, server: &str, host: Option<&str>, req: &Value, resp: &Value, privacy: &Stats, started: Instant) {
    let params = &req["params"];
    let error = call_error(resp);
    let entry = json!({
        "ts": chrono::Local::now().to_rfc3339(),
        "server": server,
        "host": host,
        "tool": format!("{server}/{}", params["name"].as_str().unwrap_or("")),
        "args": super::abbreviate(params.get("arguments").unwrap_or(&json!({}))),
        "ok": error.is_none(),
        "error": error,
        "ms": started.elapsed().as_millis() as u64,
        "privacy": (!privacy.is_empty()).then_some(privacy),
    });
    super::record(st, &entry);
}

/// 槽里的进程已删除、停用或参数改过就结束
fn prune_slot(slot: &mut Option<Arc<StdioProc>>, items: &[ToolboxItem]) {
    if slot.as_ref().is_some_and(|p| !items.iter().any(|i| i.enabled && *i == p.item)) {
        slot.take().unwrap().kill();
    }
}

/// 丢掉时结束进程：启动、测试被超时丢掉时也要结束（读输出的任务还持着 Arc，进程不会自己退）
struct Reaper(Option<Arc<StdioProc>>);

impl Drop for Reaper {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            p.kill();
        }
    }
}

/// 一个本机 stdio MCP 进程。云端各会话的请求 id 会撞，转发时换成这里自增的 id
struct StdioProc {
    item: ToolboxItem,
    stdin: tokio::sync::Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    next_id: AtomicU64,
    alive: AtomicBool,
    /// 最近的 stderr，进程异常退出时告诉用户原因
    stderr: Mutex<VecDeque<String>>,
    /// initialize 的结果，云端每次 initialize 都回它
    init: OnceLock<Value>,
    pid: Option<u32>,
    child: Mutex<Child>,
}

impl StdioProc {
    async fn spawn(item: ToolboxItem) -> Result<Arc<Self>> {
        let Source::Stdio { command, args, env, cwd } = &item.source else {
            bail!("不是本机命令");
        };
        let mut cmd = tokio::process::Command::new(resolve_program(command.trim()));
        cmd.args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        for kv in env.iter().filter(|kv| !kv.key.is_empty()) {
            cmd.env(&kv.key, &kv.value);
        }
        if let Some(dir) = cwd.as_deref().filter(|d| !d.trim().is_empty()) {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        cmd.creation_flags(super::tasks::CREATE_NO_WINDOW);
        // 自成进程组：npx 会再起 node，结束时整组一起结束
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn().with_context(|| format!("启动「{command}」失败"))?;
        let stdin = child.stdin.take().context("没有 stdin")?;
        let stdout = child.stdout.take().context("没有 stdout")?;
        let stderr = child.stderr.take().context("没有 stderr")?;
        let p = Arc::new(Self {
            item,
            stdin: tokio::sync::Mutex::new(stdin),
            pending: Default::default(),
            next_id: AtomicU64::new(1),
            alive: AtomicBool::new(true),
            stderr: Default::default(),
            init: OnceLock::new(),
            pid: child.id(),
            child: Mutex::new(child),
        });
        tokio::spawn(p.clone().read_stdout(stdout));
        tokio::spawn(p.clone().read_stderr(stderr));
        let mut guard = Reaper(Some(p.clone()));
        let init = rpc_result(p.request("initialize", Some(init_params()), START_TIMEOUT).await.context("握手失败")?).context("握手失败")?;
        let _ = p.init.set(init);
        p.write(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await.context("握手失败")?;
        guard.0 = None;
        Ok(p)
    }

    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    async fn read_stdout(self: Arc<Self>, out: ChildStdout) {
        let mut lines = BufReader::new(out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            // 有的服务会往 stdout 打日志，不是 JSON 的行跳过
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            if msg.get("method").is_some() {
                // 服务端反向请求（roots/sampling 等）转不到云端，直接回不支持，免得它一直等；通知忽略
                if let Some(id) = msg.get("id") {
                    let reply = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "cc-remote-station 工具箱不支持此请求" } });
                    let _ = self.write(&reply).await;
                }
                continue;
            }
            if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
                    let _ = tx.send(msg);
                }
            }
        }
        self.alive.store(false, Ordering::SeqCst);
        // 丢掉发送端，等待中的请求立即收到“进程已退出”
        self.pending.lock().unwrap().clear();
    }

    async fn read_stderr(self: Arc<Self>, err: ChildStderr) {
        // 中文 Windows 上的程序可能输出 GBK，按字节读再解码
        let mut reader = BufReader::new(err);
        let mut buf = Vec::new();
        while reader.read_until(b'\n', &mut buf).await.is_ok_and(|n| n > 0) {
            let line = super::tasks::decode_console(&buf).trim_end().to_string();
            buf.clear();
            let mut tail = self.stderr.lock().unwrap();
            tail.push_back(line);
            if tail.len() > 20 {
                tail.pop_front();
            }
        }
    }

    async fn write(&self, msg: &Value) -> Result<()> {
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(format!("{msg}\n").as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    /// 发请求并等响应，返回完整的 JSON-RPC 响应消息。期限从排队等 stdin 起算，覆盖写入和等响应：
    /// 进程不读输入、写不进去时也会到点返回，并结束这个进程（可能只写了半条，后续请求要换新进程，下次调用自动重启）
    async fn request(&self, method: &str, params: Option<Value>, timeout: Duration) -> Result<Value> {
        let deadline = tokio::time::Instant::now() + timeout;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let mut msg = json!({ "jsonrpc": "2.0", "id": id, "method": method });
        if let Some(p) = params {
            msg["params"] = p;
        }
        let written = if self.alive() { tokio::time::timeout_at(deadline, self.write(&msg)).await } else { Ok(Err(anyhow!("进程已退出"))) };
        match written {
            Ok(Ok(())) => {}
            Ok(Err(_)) => {
                self.pending.lock().unwrap().remove(&id);
                bail!("{}", self.exited());
            }
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                self.kill();
                bail!("{} 秒内没能把请求写给进程（进程不读输入），已结束它，下次调用会重新启动", timeout.as_secs());
            }
        }
        match tokio::time::timeout_at(deadline, rx).await {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(_)) => bail!("{}", self.exited()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                bail!("{} 秒内没有响应", timeout.as_secs())
            }
        }
    }

    fn exited(&self) -> String {
        let tail: Vec<String> = self.stderr.lock().unwrap().iter().cloned().collect();
        if tail.is_empty() {
            "进程已退出".into()
        } else {
            format!("进程已退出，最后的错误输出：\n{}", tail.join("\n"))
        }
    }

    /// npx 会先起 cmd.exe（Windows）或 shell 再起 node，要按进程树/进程组结束
    fn kill(&self) {
        self.alive.store(false, Ordering::SeqCst);
        if let Some(pid) = self.pid {
            let _ = super::tasks::kill_tree(pid);
        }
        let _ = self.child.lock().unwrap().start_kill();
    }
}

/// Windows 创建进程不会按 PATHEXT 找 npx.cmd 这类脚本，自己在 PATH 里找一遍；
/// Rust 标准库能直接启动 .cmd/.bat 并正确转义参数
fn resolve_program(command: &str) -> PathBuf {
    let given = PathBuf::from(command);
    if !cfg!(windows) || given.components().count() > 1 || given.extension().is_some() {
        return given;
    }
    let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let dirs = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect::<Vec<_>>()).unwrap_or_default();
    for dir in dirs {
        for ext in exts.split(';').filter(|e| !e.is_empty()) {
            let candidate = dir.join(format!("{command}{}", ext.to_lowercase()));
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    given
}

fn init_params() -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {},
        "clientInfo": { "name": "cc-remote-station", "version": env!("CARGO_PKG_VERSION") },
    })
}

fn rpc(id: u64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

fn rpc_result(msg: Value) -> Result<Value> {
    if let Some(e) = msg.get("error") {
        bail!("服务返回错误：{}", e["message"].as_str().map(str::to_string).unwrap_or_else(|| e.to_string()));
    }
    Ok(msg["result"].clone())
}

fn summarize(init: &Value, list: &Value) -> Result<TestResult> {
    let info = &init["serverInfo"];
    let server = format!("{} {}", info["name"].as_str().unwrap_or(""), info["version"].as_str().unwrap_or("")).trim().to_string();
    let tools = list["tools"]
        .as_array()
        .context("tools/list 的结果里没有 tools")?
        .iter()
        .map(|t| ToolBrief {
            name: t["name"].as_str().unwrap_or("").to_string(),
            description: t["description"].as_str().unwrap_or("").to_string(),
        })
        .collect();
    Ok(TestResult { server, tools })
}

async fn ok_status(resp: reqwest::Response) -> Result<reqwest::Response> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let text = resp.text().await.unwrap_or_default();
    bail!("HTTP {status}：{}", text.chars().take(300).collect::<String>())
}

/// Streamable HTTP 的响应可能是 JSON，也可能是 SSE 流（结果在某个 message 事件里）
async fn read_rpc(resp: reqwest::Response, id: u64) -> Result<Value> {
    let is_stream = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream"));
    if is_stream {
        return SseReader::new(resp).wait_rpc(id).await;
    }
    Ok(serde_json::from_slice(&resp.bytes().await?).context("响应不是 JSON")?)
}

/// 连接测试用的 SSE 读取：和代理共用 SseBuf 的事件边界
struct SseReader {
    resp: reqwest::Response,
    buf: SseBuf,
}

impl SseReader {
    fn new(resp: reqwest::Response) -> Self {
        Self { resp, buf: SseBuf::default() }
    }

    /// 下一个事件 (event, data)；流结束返回 None
    async fn next(&mut self) -> Result<Option<(String, String)>> {
        loop {
            if let Some(block) = self.buf.take_event()? {
                let block = String::from_utf8_lossy(&block);
                let (mut event, mut data) = (String::new(), Vec::new());
                for line in block.lines() {
                    if let Some(v) = line.strip_prefix("event:") {
                        event = v.trim().to_string();
                    } else if let Some(v) = line.strip_prefix("data:") {
                        data.push(v.strip_prefix(' ').unwrap_or(v).to_string());
                    }
                }
                if event.is_empty() && data.is_empty() {
                    continue;
                }
                return Ok(Some((event, data.join("\n"))));
            }
            match self.resp.chunk().await? {
                Some(chunk) => self.buf.push(&chunk),
                None => return Ok(None),
            }
        }
    }

    async fn wait_rpc(&mut self, id: u64) -> Result<Value> {
        while let Some((_, data)) = self.next().await? {
            if let Ok(v) = serde_json::from_str::<Value>(&data) {
                if v["id"] == id && v.get("method").is_none() {
                    return Ok(v);
                }
            }
        }
        bail!("连接已关闭，没有收到响应")
    }
}

#[cfg(test)]
mod tests {
    use super::SseBuf;

    #[test]
    fn sse_line_endings() {
        let mut b = SseBuf::default();
        // CRLF 跨块、单独的 CR 也算换行；没收完的事件不交出
        b.push(b"data: a\r");
        b.push(b"\ndata: b\r\rdata: c\n");
        assert_eq!(b.take_event().unwrap().as_deref(), Some(&b"data: a\ndata: b\n\n"[..]));
        assert_eq!(b.take_event().unwrap(), None);
        b.push(b"\n");
        assert_eq!(b.take_event().unwrap().as_deref(), Some(&b"data: c\n\n"[..]));
    }

    #[test]
    fn sse_event_limit() {
        let big = vec![b'x'; super::SSE_EVENT_LIMIT];
        // 还没收完就超过上限
        let mut b = SseBuf::default();
        b.push(b"data: ");
        b.push(&big);
        assert!(b.take_event().is_err());
        // 收完的大事件同样拒绝，不交出
        let mut b = SseBuf::default();
        b.push(b"data: ");
        b.push(&big);
        b.push(b"\n\n");
        assert!(b.take_event().is_err());
        // 分隔符跨块、增量扫描仍能找到
        let mut b = SseBuf::default();
        b.push(b"data: a\n");
        assert_eq!(b.take_event().unwrap(), None);
        b.push(b"\ndata: b\n\n");
        assert_eq!(b.take_event().unwrap().as_deref(), Some(&b"data: a\n\n"[..]));
        assert_eq!(b.take_event().unwrap().as_deref(), Some(&b"data: b\n\n"[..]));
    }
}
