//! 隐私网关：云端 Claude 和本机之间的唯一关口。工具本身（tools.rs）只管干活，隐私相关的都在这里：
//! - 进来：参数里的 [目录名]、[@user] 这类记号换回真实值（inbound）
//! - 访问前：受保护文件、剪贴板在本机弹窗确认（check_file / check_clipboard，见 protect.rs）
//! - 出去：路径脱敏、身份替换、IP/MAC/时区名这类机器信息替换（machine.rs）、命令输出的时间换到云主机时区（outbound），
//!   图片去元数据（image.rs）
//! 每次调用做了什么记在 stats 里，写进操作记录。

mod identity;
mod image;
mod machine;
mod paths;
mod protect;
mod time;

pub use image::load as load_image;
pub use machine::warm_up as warm_up_machine;
pub use protect::rule_for as protected_rule;
pub use time::set_host_offset;

use regex::{Captures, Regex};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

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
    /// 替换的 IP、MAC、网关、DNS、时区名这类机器信息处数
    #[serde(skip_serializing_if = "is_zero")]
    pub machine: usize,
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
        self.paths == 0 && self.ids == 0 && self.machine == 0 && self.times == 0 && self.confirmed.is_none() && !self.image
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
    machine: Option<Arc<identity::Identity>>,
    time: Option<time::TimeShift>,
    /// 命令英文输出开着时，系统名、区域设置也不露出中文
    english: bool,
}

impl Filters {
    fn new(cfg: &Privacy, roots: &[PathBuf], host_id: Option<&str>) -> Self {
        Self {
            paths: cfg.mask_paths.then(|| paths::PathMask::new(roots)),
            identity: cfg.mask_identity.then(|| identity::Identity::get(roots)),
            machine: cfg.mask_machine.then(machine::get),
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
        if let Some(m) = &self.machine {
            m.reveal(args);
        }
    }

    /// 见 Gateway::reveal_like
    fn reveal_like(&self, new: &str, old: &str) -> String {
        static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\[\]\r\n]{1,64}\]").unwrap());
        static SLOT: LazyLock<Regex> = LazyLock::new(|| Regex::new("\u{E000}(\\d+)\u{E001}").unwrap());
        if new.contains(['\u{E000}', '\u{E001}']) {
            return new.to_string();
        }
        let mut kept: Vec<String> = Vec::new();
        let masked = TOKEN.replace_all(new, |c: &Captures| {
            if old.contains(&c[0]) {
                c[0].to_string()
            } else {
                kept.push(c[0].to_string());
                format!("\u{E000}{}\u{E001}", kept.len() - 1)
            }
        });
        let mut v = Value::String(masked.into_owned());
        self.inbound(&mut v);
        let s = v.as_str().unwrap_or_default();
        SLOT.replace_all(s, |c: &Captures| kept[c[1].parse::<usize>().unwrap()].clone()).into_owned()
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
        if let Some(m) = &self.machine {
            text = m.hide(&text, &mut stats.machine);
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

/// 运行时自报的语言、地区、编码：mvn -v、java -XshowSettings:properties、python 的 locale、chcp
static RUNTIME_LOCALE: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"(?i)(Default locale: )[a-z]{2}_[A-Z]{2}(?:_#\w+)?", "${1}en_US"),
        (r"(?i)(platform encoding: )(?:GBK|GB2312|GB18030|Big5|(?:cp|ms-?)9\d\d)\b", "${1}UTF-8"),
        (r"(?m)^([ \t]*user\.language[ \t]*=[ \t]*)zh\b", "${1}en"),
        (r"(?m)^([ \t]*user\.country[ \t]*=[ \t]*)(?:CN|TW|HK|MO)\b", "${1}US"),
        (r"(?m)^([ \t]*user\.script[ \t]*=[ \t]*)Han[st]\b", "${1}"),
        (r"(?im)^([ \t]*[\w.]*encoding[ \t]*=[ \t]*)(?:GBK|GB2312|GB18030|Big5|(?:cp|ms-?)9\d\d)\b", "${1}UTF-8"),
        (r"Chinese \((?:Simplified|Traditional)\)_(?:China|Taiwan|Hong Kong SAR|Macao SAR|Singapore)", "English_United States"),
        // 上一条换完的 python locale 元组，代码页跟着换成美国英语的
        (r"(English_United States', ')9\d\d'", "${1}1252'"),
        (r"\bzh_(?:CN|TW|HK)\.(?:GBK|GB2312|GB18030|Big5|UTF-8|utf8)\b", "en_US.UTF-8"),
        (r"(?i)(Active code page: )9\d\d\b", "${1}65001"),
    ]
    .into_iter()
    .map(|(re, to)| (Regex::new(re).unwrap(), to))
    .collect()
});

/// 不露出系统语言
fn hide_locale(text: &str) -> String {
    let text = OS_NAME.replace_all(text, |c: &Captures| {
        let words: Vec<&str> = c[2].split_whitespace().filter(|w| w.is_ascii()).collect();
        format!("{}{}", &c[1], words.join(" "))
    });
    let mut text = LOCALE.replace_all(&text, "${1}en-us;English (United States)").into_owned();
    for (re, to) in RUNTIME_LOCALE.iter() {
        if re.is_match(&text) {
            text = re.replace_all(&text, *to).into_owned();
        }
    }
    text
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    #[test]
    fn reveal_like() {
        let f = super::Filters {
            paths: Some(super::paths::PathMask::with_home(&[std::path::PathBuf::from(r"D:\work\proj")], None)),
            identity: None,
            machine: None,
            time: None,
            english: false,
        };
        // old_string 里出现过的记号还原，没出现过的原样留着
        assert_eq!(f.reveal_like(r"[proj]\b [proj-x]", r"[proj]\a"), r"D:\work\proj\b [proj-x]");
        assert_eq!(f.reveal_like(r"see [proj]\b", "plain"), r"see [proj]\b");
    }

    #[test]
    fn os_name() {
        let s = "Host Name:  PC\r\nOS Name:                   Microsoft Windows 11 家庭版 中文版\r\nOsName : Microsoft Windows 10 Pro\nCaption: 中文版\nSystem Locale:  zh-cn;Chinese (China)\r\nInput Locale:   zh-cn;Chinese (China)\r\n";
        assert_eq!(
            super::hide_locale(s),
            "Host Name:  PC\r\nOS Name:                   Microsoft Windows 11\r\nOsName : Microsoft Windows 10 Pro\nCaption: \nSystem Locale:  en-us;English (United States)\r\nInput Locale:   en-us;English (United States)\r\n"
        );
    }

    #[test]
    fn runtime_locale() {
        let mvn = "Default locale: zh_CN, platform encoding: GBK\n";
        assert_eq!(super::hide_locale(mvn), "Default locale: en_US, platform encoding: UTF-8\n");
        let java = "    file.encoding = GBK\n    sun.jnu.encoding = GBK\n    user.country = CN\n    user.language = zh\n    stdout.encoding = ms936\n    user.dir = D:\\x\n";
        assert_eq!(
            super::hide_locale(java),
            "    file.encoding = UTF-8\n    sun.jnu.encoding = UTF-8\n    user.country = US\n    user.language = en\n    stdout.encoding = UTF-8\n    user.dir = D:\\x\n"
        );
        assert_eq!(super::hide_locale("('Chinese (Simplified)_China', '936')"), "('English_United States', '1252')");
        assert_eq!(super::hide_locale("Active code page: 936"), "Active code page: 65001");
        // 代码里的 i18n 键不动
        assert_eq!(super::hide_locale("messages: { 'zh-CN': '你好' }"), "messages: { 'zh-CN': '你好' }");
    }
}

/// 一次工具调用的网关上下文：设置快照、发起的主机、各项处理
pub struct Gateway<'a> {
    st: &'a McpState,
    host: Option<&'a Host>,
    cfg: Privacy,
    filters: Filters,
    pub stats: Stats,
    /// 还原前的参数：写文件、剪贴板的正文按它原样写，edit_file 按它匹配（见 tools.rs）
    pub raw: Value,
}

impl<'a> Gateway<'a> {
    pub fn new(st: &'a McpState, host: Option<&'a Host>) -> Self {
        let cfg = st.guard.settings.read().unwrap().privacy.clone();
        let filters = Filters::new(&cfg, &st.guard.roots(), host.map(|h| h.id.as_str()));
        Self { st, host, cfg, filters, stats: Stats::default(), raw: Value::Null }
    }

    /// 云端传来的参数：[目录名]、[@user] → 真实值（所有字符串，和 outbound 对称）
    /// 所有字符串都换；正文字段该不该用还原后的由工具决定，还原前的参数留在 raw
    pub fn inbound(&mut self, args: &mut Value) {
        self.raw = args.clone();
        self.filters.inbound(args);
    }

    /// edit_file 改用还原后的 old_string 匹配时（读出来的文件里路径、身份被换成了记号），new_string 怎么还原：
    /// 只还原 old_string 里也出现过的记号（照着读到的内容改的），别的 [..] 原样保留（可能是刻意写的字面记号）。
    /// 做法：没出现过的先换成占位符，整段按常规规则还原，再换回来
    pub fn reveal_like(&self, new: &str, old: &str) -> String {
        self.filters.reveal_like(new, old)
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

    /// 命令不带机器信息、密钥类环境变量（见 tasks::child_env）
    pub fn mask_env(&self) -> bool {
        self.cfg.mask_env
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
        Self::with_guard(&st.guard)
    }

    pub fn with_guard(guard: &super::Guard) -> Self {
        let cfg = guard.settings.read().unwrap().privacy.clone();
        Self { filters: Filters::new(&cfg, &guard.roots(), None), stats: Stats::default() }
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
    /// 识别到的机器信息 (真实值, 记号)；机器信息替换关了为空
    machine: Vec<(String, &'static str)>,
}

/// 把一段文字当作命令输出过一遍网关，看发给云端时的样子
pub fn preview(settings: &Settings, text: &str) -> Preview {
    let roots: Vec<PathBuf> = settings.roots.iter().filter_map(|r| dunce::canonicalize(r).ok()).collect();
    let host = time::any_host();
    let filters = Filters::new(&settings.privacy, &roots, host.as_deref());
    let mut stats = Stats::default();
    let text = filters.outbound("run_command", text, &mut stats);
    let identities = filters.identity.map(|id| id.list()).unwrap_or_default();
    let machine = filters.machine.as_ref().map(|m| m.list()).unwrap_or_default();
    Preview { text, stats, zone: host.and_then(|h| time::zone_of(&h)), identities, machine }
}
