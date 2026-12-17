use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// 本机 MCP 服务的设置，存在应用配置目录 settings.json
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// 云端 Claude Code 访问本机 MCP 的令牌
    pub token: String,
    /// 允许云端访问的本机目录；为空时拒绝一切文件访问
    pub roots: Vec<String>,
    /// 云端在本机执行命令（run_command）的全局管控模式；主机可以单独设
    #[serde(default)]
    pub command_mode: CommandMode,
    /// 白名单模式下直接放行的命令前缀，如 git、npm run build（按词匹配，程序名不区分大小写和 .exe）
    #[serde(default = "default_allowlist")]
    pub command_allowlist: Vec<String>,
    /// 云主机上反向转发监听的端口（127.0.0.1），云端 CC 的 MCP 地址用它
    pub remote_port: u16,
    /// 这台电脑的标识（如 home / office）。多台电脑连同一台主机时，云端的 MCP 名字加上它以免互相覆盖；空表示不加
    #[serde(default)]
    pub device: String,
    /// 内置工具在云端的自定义名字；空表示用默认（ccws，设了标识则 ccws-标识）
    #[serde(default)]
    pub builtin_alias: String,
    /// 用户关掉的内置工具：tools/list 不再列出，调用直接拒绝
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    /// 隐私网关：云端拿到的结果里脱敏哪些、哪些访问要确认（见 mcp/gateway）
    #[serde(default)]
    pub privacy: Privacy,
    /// MCP 工具箱：本机其他 MCP 服务，挂在内置服务的 /mcp/<name> 下一起转发给云端
    #[serde(default)]
    pub toolbox: Vec<ToolboxItem>,
    /// 历史会话的本机缓存目录；None 用应用数据目录下的 chat-cache
    #[serde(default)]
    pub chat_cache_dir: Option<String>,
}

/// 云端执行本机命令的管控模式
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CommandMode {
    /// 不允许
    #[default]
    Off,
    /// 每条都在本机弹窗确认
    Confirm,
    /// 命中白名单直接执行，其余弹窗确认
    Allowlist,
    /// 全部直接执行
    All,
}

/// 新装时的白名单：只放只读的 git 查询，其余由用户在确认弹窗里「总是允许」逐步加
fn default_allowlist() -> Vec<String> {
    ["git status", "git diff", "git log", "git show"].map(String::from).to_vec()
}

/// 隐私网关的开关和规则；缺的字段取默认（除去掉文件大小外全部开启）
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Privacy {
    /// 授权目录、用户目录在云端显示为 [目录名] / [home]
    pub mask_paths: bool,
    /// 用户名、计算机名、域名、git 姓名/邮箱在云端显示为 [@user] 这类记号
    pub mask_identity: bool,
    /// 本机 IP、MAC、网关、DNS、网络域名、时区名在云端显示为 [@ip] 这类记号
    pub mask_machine: bool,
    /// 云端执行的命令拿不到公司域、处理器型号、OneDrive 和名字像密钥、令牌、密码的环境变量
    pub mask_env: bool,
    /// list_directory 不带文件大小
    pub hide_sizes: bool,
    /// 命令输出里的时间换算到云主机时区
    pub shift_time: bool,
    /// 命令的提示、报错用英文，不暗示本机系统语言（Windows）
    pub english_output: bool,
    /// 图片去掉 EXIF 等元数据再发
    pub strip_image_meta: bool,
    /// 读受保护文件前在本机确认
    pub protect: bool,
    /// 受保护文件规则（写法见 gateway::protect::rule_for）
    pub protected_files: Vec<String>,
    /// 确认弹窗里选过「总是允许」的受保护文件和剪贴板：按主机记，只对当时发起的那台生效
    pub grants: Vec<Grant>,
}

/// 一条「总是允许」
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    /// 主机 id；不是经转发来的（本机程序）为空
    pub host: String,
    /// 授权时那台主机的登录身份（Host::login_key）：同一条记录换了地址或账号就不再生效。
    /// 早先记的没有这一项（空），启动时按主机当时的身份补上（见 migrate_grants）
    #[serde(default)]
    pub login: String,
    /// 受保护文件的规范化绝对路径；None 为剪贴板
    pub file: Option<String>,
}

impl Default for Privacy {
    fn default() -> Self {
        Self {
            mask_paths: true,
            mask_identity: true,
            mask_machine: true,
            mask_env: true,
            hide_sizes: false,
            shift_time: true,
            english_output: true,
            strip_image_meta: true,
            protect: true,
            protected_files: default_protected(),
            grants: vec![],
        }
    }
}

/// 默认受保护：环境变量文件、私钥证书、密码库、各种登录凭据
fn default_protected() -> Vec<String> {
    [
        ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx", "id_rsa*", "id_ed25519*", "id_ecdsa*", "id_dsa*",
        ".ssh/", ".aws/", ".git/config", ".git-credentials", ".netrc", ".npmrc", ".pypirc", "credentials.json",
    ]
    .map(String::from)
    .to_vec()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolboxItem {
    /// 云端 claude mcp add 用的名字，也是路径段；只允许字母数字 - _
    pub name: String,
    /// 关闭后不再建立转发（本机命令立即拒绝访问）
    pub enabled: bool,
    /// 云主机上监听的端口（127.0.0.1），反向转发到本机目标
    #[serde(default)]
    pub remote_port: u16,
    /// 在云端 Claude Code 里的自定义名字；空表示用默认（名字，设了标识则 名字-标识）
    #[serde(default)]
    pub alias: String,
    #[serde(flatten)]
    pub source: Source,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Source {
    /// 本机命令（stdio），由 cc-remote-station 启动并桥接成 HTTP
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: Vec<KeyValue>,
        #[serde(default)]
        cwd: Option<String>,
    },
    /// 本机或局域网的 HTTP MCP，原样转发；legacy_sse 为旧版 HTTP+SSE 协议
    Http {
        url: String,
        #[serde(default)]
        headers: Vec<KeyValue>,
        #[serde(default)]
        legacy_sse: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct KeyValue {
    pub key: String,
    pub value: String,
}

/// 内置工具的内部 id（主机保存的工具列表里用它指代内置工具），工具箱条目不能重名
pub const BUILTIN_NAME: &str = "ccws";
/// 内置工具显示的名字，也是它默认的云端名字
pub const BUILTIN_CLOUD_NAME: &str = "cc-remote-station";

impl Settings {
    /// 工具在云端 Claude Code 里的名字：有自定义名字就用它，否则设了电脑标识就加后缀，如 ccws-home
    pub fn cloud_name(&self, name: &str) -> String {
        let alias = if name == BUILTIN_NAME {
            self.builtin_alias.as_str()
        } else {
            self.toolbox.iter().find(|i| i.name == name).map_or("", |i| i.alias.as_str())
        };
        let base = if name == BUILTIN_NAME { BUILTIN_CLOUD_NAME } else { name };
        if !alias.is_empty() {
            alias.to_string()
        } else if self.device.is_empty() {
            base.to_string()
        } else {
            format!("{base}-{}", self.device)
        }
    }

    /// 所有工具的云端名字不能重复（否则写进云端会互相覆盖），且只含安全字符（会拼进云端命令）
    pub fn check_cloud_names(&self) -> Result<()> {
        let names: Vec<String> =
            std::iter::once(BUILTIN_NAME).chain(self.toolbox.iter().map(|i| i.name.as_str())).map(|n| self.cloud_name(n)).collect();
        for (i, n) in names.iter().enumerate() {
            anyhow::ensure!(
                !n.is_empty() && n.len() <= 48 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
                "云端名字「{n}」无效：只能用英文字母、数字、- 和 _"
            );
            anyhow::ensure!(!names[..i].contains(n), "云端名字「{n}」重复了");
        }
        Ok(())
    }

    /// 只有文件明确不存在才初始化；访问出错不当成不存在，免得用默认设置覆盖掉原有的令牌、授权
    pub fn load_or_init(path: &Path) -> Result<Self> {
        match std::fs::read_to_string(path) {
            Ok(text) => return Ok(serde_json::from_str(&text)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let settings = Settings {
            token: new_token(),
            roots: vec![],
            command_mode: CommandMode::Off,
            command_allowlist: default_allowlist(),
            remote_port: 47823,
            device: String::new(),
            builtin_alias: String::new(),
            disabled_tools: vec![],
            privacy: Privacy::default(),
            toolbox: vec![],
            chat_cache_dir: None,
        };
        settings.save(path)?;
        Ok(settings)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp: PathBuf = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(self)?)?;
        std::fs::rename(tmp, path)?;
        Ok(())
    }
}

/// uuid v4 含 122 位系统随机数，去掉连字符后做令牌足够
pub fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
