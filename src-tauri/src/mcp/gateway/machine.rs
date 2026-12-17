//! 网络与机器信息：本机各网卡的 IP、MAC、网关、DNS 服务器、网络域名后缀、时区名在云端显示为
//! [@ip] [@mac] [@gateway] [@dns] [@dns-domain] [@timezone] 这类记号，云端传回来再换回。
//! 只换本机自己的值，项目配置里写的服务器地址不动，Claude 照样能改配置。和身份替换同一套机制（Identity）。
//! 换了网络 IP 会变：取到的值缓存 5 分钟，过期后先用旧的、后台重取。

use super::identity::Identity;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(300);

static CACHE: Mutex<Option<(Instant, Arc<Identity>)>> = Mutex::new(None);
static REFRESHING: AtomicBool = AtomicBool::new(false);

/// 当前的机器信息；第一次调用会等取值（Windows 上约 1 秒），启动时已在后台预取
pub fn get() -> Arc<Identity> {
    let mut cache = CACHE.lock().unwrap();
    match &*cache {
        Some((at, id)) => {
            if at.elapsed() > TTL && !REFRESHING.swap(true, Ordering::SeqCst) {
                std::thread::spawn(|| {
                    let id = Arc::new(Identity::new(detect()));
                    *CACHE.lock().unwrap() = Some((Instant::now(), id));
                    REFRESHING.store(false, Ordering::SeqCst);
                });
            }
            id.clone()
        }
        None => {
            let id = Arc::new(Identity::new(detect()));
            *cache = Some((Instant::now(), id.clone()));
            id
        }
    }
}

/// 启动时后台取一次，第一次工具调用不用等
pub fn warm_up() {
    std::thread::spawn(|| drop(get()));
}

/// UTC 本身不说明任何事，不换
const NEUTRAL_ZONES: &[&str] = &["UTC", "Etc/UTC", "Etc/GMT", "GMT", "Coordinated Universal Time", "Greenwich Standard Time"];

fn detect() -> Vec<(&'static str, String)> {
    let mut found = vec![];
    #[cfg(windows)]
    if let Some(v) = query() {
        found.extend(from_query(&v));
    }
    if let Some(d) = std::env::var("USERDNSDOMAIN").ok().filter(|d| !d.trim().is_empty()) {
        found.push(("[@dns-domain]", d.trim().to_string()));
    }
    if let Ok(z) = iana_time_zone::get_timezone() {
        found.push(("[@timezone]", z));
    }
    found.retain(|(t, v)| *t != "[@timezone]" || !NEUTRAL_ZONES.iter().any(|n| n.eq_ignore_ascii_case(v)));
    found
}

/// 一次 PowerShell 取全部网卡和时区（CIM 返回的字段名不随系统语言变，比解析 ipconfig 可靠）
#[cfg(windows)]
fn query() -> Option<serde_json::Value> {
    use std::os::windows::process::CommandExt;
    const SCRIPT: &str = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;\
        $n=@(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=True' | Select-Object IPAddress,MACAddress,DefaultIPGateway,DNSServerSearchOrder,DNSDomain);\
        $t=[TimeZoneInfo]::Local;\
        ConvertTo-Json -Compress -Depth 4 -InputObject @{nics=$n;tz=@($t.Id,$t.StandardName,$t.DaylightName)}";
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .creation_flags(super::super::tasks::CREATE_NO_WINDOW)
        .output()
        .ok()?;
    serde_json::from_slice(&out.stdout).ok()
}

/// 查询结果 → (记号, 值)；字段可能是字符串、数组或 null
fn from_query(v: &serde_json::Value) -> Vec<(&'static str, String)> {
    fn strs(v: &serde_json::Value) -> Vec<String> {
        match v {
            serde_json::Value::String(s) if !s.trim().is_empty() => vec![s.trim().to_string()],
            serde_json::Value::Array(a) => a.iter().flat_map(strs).collect(),
            _ => vec![],
        }
    }
    let mut found = vec![];
    let nics = v["nics"].as_array().map(Vec::as_slice).unwrap_or_default();
    for (field, token) in [("IPAddress", "[@ip]"), ("MACAddress", "[@mac]"), ("DefaultIPGateway", "[@gateway]"), ("DNSServerSearchOrder", "[@dns]"), ("DNSDomain", "[@dns-domain]")] {
        for nic in nics {
            found.extend(strs(&nic[field]).into_iter().filter(|s| !is_neutral_ip(s)).map(|s| (token, s)));
        }
    }
    found.extend(strs(&v["tz"]).into_iter().map(|s| ("[@timezone]", s)));
    found
}

/// 回环、未指定地址到处都一样，不换
fn is_neutral_ip(s: &str) -> bool {
    s.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hide_machine() {
        let q = json!({
            "nics": [{
                "IPAddress": ["192.168.1.10", "fe80::1c2d:3e4f:5a6b:7c8d"],
                "MACAddress": "A4:5E:60:12:AB:CD",
                "DefaultIPGateway": ["192.168.1.1"],
                "DNSServerSearchOrder": ["114.114.114.114", "127.0.0.1"],
                "DNSDomain": "corp.example.cn"
            }],
            "tz": ["China Standard Time", "中国标准时间", "中国夏令时"]
        });
        let mut found = from_query(&q);
        found.push(("[@timezone]", "Asia/Shanghai".into()));
        let id = Identity::new(found);
        let mut n = 0;
        let text = "IPv4 192.168.1.10 / 192.168.1.100 gw 192.168.1.1 dns 114.114.114.114 127.0.0.1\n\
            fe80::1c2d:3e4f:5a6b:7c8d%12 mac a4-5e-60-12-ab-cd A45E6012ABCD\n\
            host.corp.example.cn China Standard Time 中国标准时间 TZ=Asia/Shanghai";
        assert_eq!(
            id.hide(text, &mut n),
            "IPv4 [@ip] / 192.168.1.100 gw [@gateway] dns [@dns] 127.0.0.1\n\
            [@ip-2]%12 mac [@mac] [@mac]\n\
            host.[@dns-domain] [@timezone] [@timezone-2] TZ=[@timezone-4]"
        );
        assert_eq!(n, 10);
        let mut args = json!({ "command": "ping [@gateway] && ping [@ip-2]" });
        id.reveal(&mut args);
        assert_eq!(args["command"], "ping 192.168.1.1 && ping fe80::1c2d:3e4f:5a6b:7c8d");
    }
}
