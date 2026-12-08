//! 隐私网关：云端 Claude 和本机之间的唯一关口。工具本身（tools.rs）只管干活，隐私相关的都在这里：
//! - 进来：参数里的 [目录名]、[@user] 这类记号换回真实值（inbound）
//! - 访问前：受保护文件、剪贴板在本机弹窗确认（check_file / check_clipboard，见 protect.rs）
//! - 出去：路径脱敏、身份替换、命令输出的时间换到云主机时区（outbound），图片去元数据（image.rs）
//! 每次调用做了什么记在 stats 里，写进操作记录。

mod identity;
mod image;
mod paths;
mod protect;
mod time;

pub use image::load as load_image;
pub use protect::rule_for as protected_rule;
pub use time::set_host_offset;

use regex::{Captures, Regex};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::LazyLock;

use super::McpState;
use crate::hosts::Host;
use crate::settings::{Privacy, Settings};

/// 这次调用网关做了什么，写进操作记录（没做任何事的项不写）
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    /// 脱敏的路径处数
    #[serde(skip_serializing_if = "is_zero")]
    pub paths: usize,
    /// 替换的用户名、计算机名、git 姓名邮箱处数
    #[serde(skip_serializing_if = "is_zero")]
    pub ids: usize,
    /// 换算的时间处数
    #[serde(skip_serializing_if = "is_zero")]
    pub times: usize,
    /// 受保护文件 / 剪贴板的确认结果：once / always
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<&'static str>,
    /// 图片去掉了元数据
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub image: bool,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

impl Stats {
    pub fn is_empty(&self) -> bool {
        self.paths == 0 && self.ids == 0 && self.times == 0 && self.confirmed.is_none() && !self.image
    }
}

/// 参数里所有字符串（含嵌套）逐个交给 f
fn strings_mut(v: &mut Value, f: &mut impl FnMut(&mut String)) {
    match v {
        Value::String(s) => f(s),
        Value::Array(a) => a.iter_mut().for_each(|x| strings_mut(x, f)),
        Value::Object(m) => m.values_mut().for_each(|x| strings_mut(x, f)),
        _ => {}
    }
}

/// 发出去的文字怎么处理：路径脱敏、身份替换、时间换算。「试一试」预览也用它
struct Filters {
    paths: Option<paths::PathMask>,
    identity: Option<&'static identity::Identity>,
    time: Option<time::TimeShift>,
    /// 命令英文输出开着时，系统名、区域设置也不露出中文
    english: bool,
}

impl Filters {
    fn new(cfg: &Privacy, roots: &[PathBuf], host_id: Option<&str>) -> Self {
        Self {
            paths: cfg.mask_paths.then(|| paths::PathMask::new(roots)),
            identity: cfg.mask_identity.then(|| identity::Identity::get(roots)),
            time: host_id.filter(|_| cfg.shift_time).and_then(time::TimeShift::for_host),
            english: cfg.english_output,
        }
    }

    fn inbound(&self, args: &mut Value) {
        if let Some(p) = &self.paths {
            p.reveal(args);
        }
        if let Some(id) = self.identity {
            id.reveal(args);
        }
    }

    /// 时间只换命令输出：文件内容换了，读出来再改时就对不上原文
    fn outbound(&self, tool: &str, text: &str, stats: &mut Stats) -> String {
        let mut text = match &self.paths {
            Some(p) => p.hide(text, &mut stats.paths),
            None => text.to_string(),
        };
        if let Some(id) = self.identity {
            text = id.hide(&text, &mut stats.ids);
        }
        if matches!(tool, "run_command" | "command_output") {
            if let Some(t) = &self.time {
                text = t.apply(&text, &mut stats.times);
            }
            if self.english {
                text = hide_locale(&text);
            }
        }
        text
    }
}

/// systeminfo / Get-ComputerInfo / wmic 里的系统名带着「家庭版 中文版」，只留英文部分
static OS_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?mi)^([ \t]*(?:OS Name|OsName|Caption)[ \t]*:[ \t]*)([^\r\n]*[^\x00-\x7f][^\r\n]*)").unwrap());
/// systeminfo 的区域设置（zh-cn;Chinese (China)）换成和云端一致的英文，和时区换到云主机一个道理
static LOCALE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?mi)^([ \t]*(?:System|Input) Locale:[ \t]*)\S[^\r\n]*").unwrap());

/// 不露出系统语言
fn hide_locale(text: &str) -> String {
    let text = OS_NAME.replace_all(text, |c: &Captures| {
        let words: Vec<&str> = c[2].split_whitespace().filter(|w| w.is_ascii()).collect();
        format!("{}{}", &c[1], words.join(" "))
    });
    LOCALE.replace_all(&text, "${1}en-us;English (United States)").into_owned()
}

#[cfg(test)]
mod tests {
    #[test]
    fn os_name() {
        let s = "Host Name:  PC\r\nOS Name:                   Microsoft Windows 11 家庭版 中文版\r\nOsName : Microsoft Windows 10 Pro\nCaption: 中文版\nSystem Locale:  zh-cn;Chinese (China)\r\nInput Locale:   zh-cn;Chinese (China)\r\n";
        assert_eq!(
            super::hide_locale(s),
            "Host Name:  PC\r\nOS Name:                   Microsoft Windows 11\r\nOsName : Microsoft Windows 10 Pro\nCaption: \nSystem Locale:  en-us;English (United States)\r\nInput Locale:   en-us;English (United States)\r\n"
        );
    }
}

/// 一次工具调用的网关上下文：设置快照、发起的主机、各项处理
pub struct Gateway<'a> {
    st: &'a McpState,
    host: Option<&'a Host>,
    cfg: Privacy,
    filters: Filters,
    pub stats: Stats,
}

impl<'a> Gateway<'a> {
    pub fn new(st: &'a McpState, host: Option<&'a Host>) -> Self {
        let cfg = st.guard.settings.read().unwrap().privacy.clone();
        let filters = Filters::new(&cfg, &st.guard.roots(), host.map(|h| h.id.as_str()));
        Self { st, host, cfg, filters, stats: Stats::default() }
    }

    /// 云端传来的参数：[目录名]、[@user] → 真实值（所有字符串，和 outbound 对称）
    pub fn inbound(&self, args: &mut Value) {
        self.filters.inbound(args);
    }

    /// 发给云端的文字
    pub fn outbound(&mut self, tool: &str, text: &str) -> String {
        self.filters.outbound(tool, text, &mut self.stats)
    }

    /// 图片要不要去元数据；去了记一笔
    pub fn strip_image(&mut self) -> bool {
        self.stats.image = self.cfg.strip_image_meta;
        self.cfg.strip_image_meta
    }

    /// 命令用英文输出（Windows 先切 UTF-8 代码页，见 tasks::shell_command）
    pub fn english_output(&self) -> bool {
        self.cfg.english_output
    }

    /// list_directory 要不要带文件大小
    pub fn show_sizes(&self) -> bool {
        !self.cfg.hide_sizes
    }

    fn who(&self) -> &str {
        self.host.map_or("本机程序", |h| h.name.as_str())
    }
}

/// 工具箱里接入的 MCP（本机命令、HTTP 服务）：参数还原、结果脱敏。
/// 只做路径和身份；不知道哪些是命令输出，时间不换。不借用 McpState，能放进 SSE 流里长期使用
pub struct Relay {
    filters: Filters,
    pub stats: Stats,
}

impl Relay {
    pub fn new(st: &McpState) -> Self {
        let cfg = st.guard.settings.read().unwrap().privacy.clone();
        Self { filters: Filters::new(&cfg, &st.guard.roots(), None), stats: Stats::default() }
    }

    /// 云端发来的整条 JSON-RPC 消息
    pub fn inbound(&self, msg: &mut Value) {
        self.filters.inbound(msg);
    }

    /// 发给云端的整条消息：所有文字（工具说明、结果、资源内容），图片和二进制的 data / blob 不动
    pub fn outbound(&mut self, msg: &mut Value) {
        match msg {
            Value::String(s) => *s = self.filters.outbound("", s, &mut self.stats),
            Value::Array(a) => a.iter_mut().for_each(|x| self.outbound(x)),
            Value::Object(m) => m.iter_mut().filter(|(k, _)| !matches!(k.as_str(), "data" | "blob")).for_each(|(_, x)| self.outbound(x)),
            _ => {}
        }
    }
}

/// 「试一试」的结果
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    text: String,
    stats: Stats,
    /// 按哪个时区换算的（如 +0000）；还不知道任何云主机的时区为 None
    zone: Option<String>,
    /// 识别到的身份 (真实值, 记号)；身份替换关了为空
    identities: Vec<(String, &'static str)>,
}

/// 把一段文字当作命令输出过一遍网关，看发给云端时的样子
pub fn preview(settings: &Settings, text: &str) -> Preview {
    let roots: Vec<PathBuf> = settings.roots.iter().filter_map(|r| dunce::canonicalize(r).ok()).collect();
    let host = time::any_host();
    let filters = Filters::new(&settings.privacy, &roots, host.as_deref());
    let mut stats = Stats::default();
    let text = filters.outbound("run_command", text, &mut stats);
    let identities = filters.identity.map(|id| id.list()).unwrap_or_default();
    Preview { text, stats, zone: host.and_then(|h| time::zone_of(&h)), identities }
}
