//! 受保护文件和剪贴板：.env、私钥这类文件、剪贴板里可能有密码，云端读之前在本机弹窗确认。
//! 本机程序自己读不受影响（让 Claude 跑项目照样能用里面的密码，密码不发到云端）。

use anyhow::Result;
use regex::Regex;
use std::path::Path;
use std::sync::LazyLock;

use super::Gateway;
use crate::settings::Grant;

impl Gateway<'_> {
    /// 读（或会回显内容的修改、改名）受保护文件前确认；这台主机「总是允许」过的直接放行
    pub async fn check_file(&mut self, path: &Path) -> Result<()> {
        let shown = path.display().to_string();
        if !self.cfg.protect || self.granted(Some(&shown)) {
            return Ok(());
        }
        let Some(rule) = rule_for(&self.cfg.protected_files, &shown).map(str::to_string) else { return Ok(()) };
        let reason = format!("命中受保护规则「{rule}」，内容可能含密码或密钥");
        let always = self.st.approvals.confirm_read(&self.st.app, "file", self.who(), &shown, reason).await?;
        self.stats.confirmed = Some(if always { "always" } else { "once" });
        if always {
            self.grant(Some(shown))?;
        }
        Ok(())
    }

    /// 读剪贴板前确认，除非这台主机选过「总是允许」
    pub async fn check_clipboard(&mut self) -> Result<()> {
        if self.granted(None) {
            return Ok(());
        }
        let reason = "剪贴板里可能有刚复制的密码或密钥".to_string();
        let always = self.st.approvals.confirm_read(&self.st.app, "clipboard", self.who(), "剪贴板", reason).await?;
        self.stats.confirmed = Some(if always { "always" } else { "once" });
        if always {
            self.grant(None)?;
        }
        Ok(())
    }

    /// 按内容搜索时要跳过的规则；关掉保护时为空
    pub fn search_skip_rules(&self) -> Vec<String> {
        if self.cfg.protect { self.cfg.protected_files.clone() } else { vec![] }
    }

    /// 白名单不自动放行的命令及原因：参数里有受保护文件（type .env、git show HEAD:.env），
    /// 或在查本机时区、网卡这类机器信息
    pub fn command_sensitive(&self, command: &str) -> Option<String> {
        if !self.cfg.protect {
            return None;
        }
        static MACHINE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?i)\b(systeminfo|tzutil|w32tm|get-timezone|timezoneinformation|getmac|ipconfig|route\s+print|arp\s+-a|netstat|nslookup|nbtstat|netsh|tracert|pathping|resolve-dnsname|get-net\w+|get-dnsclient\w*|get-computerinfo|get-ciminstance|get-wmiobject|wmic|whoami\s+/all|networkinterfaces|getnode)\b",
            )
            .unwrap()
        });
        // 直接下载 / 发请求的命令：对方服务器能看到本机公网 IP
        static FETCH: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|start-bitstransfer|bitsadmin|certutil\s+-urlcache|test-netconnection)\b").unwrap()
        });
        if let Some(m) = MACHINE.find(command) {
            return Some(format!("命令（{}）会查看本机时区、网卡等机器信息", m.as_str()));
        }
        if let Some(m) = FETCH.find(command) {
            return Some(format!("命令（{}）会从本机访问网络，对方服务器能看到本机的公网 IP", m.as_str()));
        }
        command
            .split(|c: char| c.is_whitespace() || "\"'=".contains(c))
            .find_map(|t| rule_for(&self.cfg.protected_files, t))
            .map(|rule| format!("命令涉及受保护文件（规则「{rule}」）"))
    }

    /// 这台主机（按当前登录身份）对这个文件（None 为剪贴板）选过「总是允许」
    fn granted(&self, file: Option<&str>) -> bool {
        let (host, login) = self.subject();
        // 身份要完全一致：早先没记身份的旧条目启动时已按主机当时的身份补上（migrate_grants），空身份只剩本机程序的
        self.cfg.grants.iter().any(|g| g.host == host && g.login == login && g.file.as_deref() == file)
    }

    /// 授权主体：主机 id 和登录身份，本机程序都为空
    fn subject(&self) -> (String, String) {
        self.host.map_or_else(Default::default, |h| (h.id.clone(), h.login_key()))
    }

    /// 记下「总是允许」：只对发起的这台主机、当前登录身份生效
    fn grant(&self, file: Option<String>) -> Result<()> {
        let (host, login) = self.subject();
        let g = Grant { host, login, file };
        self.save(|p| {
            if !p.grants.contains(&g) {
                p.grants.push(g);
            }
        })
    }

    /// 改隐私设置并保存：持写锁改副本，写盘成功才换进内存。写失败时这次的授权不生效（报错的授权当前进程也不认），
    /// 当前进程的判断和重启后从磁盘读到的一致
    fn save(&self, change: impl FnOnce(&mut crate::settings::Privacy)) -> Result<()> {
        let mut s = self.st.guard.settings.write().unwrap();
        let mut next = s.clone();
        change(&mut next.privacy);
        next.save(&self.st.settings_path)?;
        *s = next;
        Ok(())
    }
}

/// 路径命中的受保护规则。规则不区分大小写，* 通配：
/// 不带 / 的按文件名匹配（.env、*.pem）；以 / 结尾的按路径里任一目录匹配（.ssh/）；中间带 / 的按路径结尾匹配（.git/config）。
/// path 也可以是命令里的一个参数，按 / \ : 拆段
pub fn rule_for<'a>(rules: &'a [String], path: &str) -> Option<&'a str> {
    let parts: Vec<String> = path.split(['/', '\\', ':']).filter(|p| !p.is_empty()).map(str::to_lowercase).collect();
    let name = parts.last()?;
    rules.iter().map(String::as_str).find(|rule| {
        let rule = rule.trim().to_lowercase();
        if let Some(dir) = rule.strip_suffix('/') {
            parts.iter().any(|p| wild(dir, p))
        } else if rule.contains('/') {
            let segs: Vec<&str> = rule.split('/').collect();
            parts.len() >= segs.len() && parts[parts.len() - segs.len()..].iter().zip(&segs).all(|(p, s)| wild(s, p))
        } else {
            wild(&rule, name)
        }
    })
}

/// 只支持 * 的通配
fn wild(pat: &str, s: &str) -> bool {
    let mut pieces = pat.split('*');
    let Some(mut rest) = s.strip_prefix(pieces.next().unwrap_or("")) else { return false };
    let pieces: Vec<&str> = pieces.collect();
    let Some((last, mid)) = pieces.split_last() else { return rest.is_empty() };
    for p in mid {
        let Some(i) = rest.find(p) else { return false };
        rest = &rest[i + p.len()..];
    }
    rest.ends_with(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules() {
        let rules = crate::settings::Privacy::default().protected_files;
        let hit = |p: &str| rule_for(&rules, p);
        assert_eq!(hit(r"D:\proj\.env"), Some(".env"));
        assert_eq!(hit(r"D:\proj\.ENV.local"), Some(".env.*"));
        assert_eq!(hit(r"C:\Users\me\.ssh\config"), Some(".ssh/"));
        assert_eq!(hit(r"C:\Users\me\.ssh"), Some(".ssh/"));
        assert_eq!(hit(r"D:\proj\.git\config"), Some(".git/config"));
        assert_eq!(hit("HEAD:.env"), Some(".env"));
        assert_eq!(hit(r"D:\keys\server.pem"), Some("*.pem"));
        assert_eq!(hit(r"D:\keys\id_rsa.pub"), Some("id_rsa*"));
        assert_eq!(hit(r"D:\proj\src\env.ts"), None);
        assert_eq!(hit(r"D:\proj\config"), None);
        assert_eq!(hit("status"), None);
        assert!(wild("a*b*c", "axxbyyc") && !wild("a*b*c", "axxc") && !wild("a*a", "a"));
    }
}
