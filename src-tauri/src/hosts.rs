use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// 改名 cc-remote-station 后仍用旧服务名：改了会读不到已保存的密码
const KEYRING_SERVICE: &str = "cc-workstation";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    /// 跳板机：引用另一台已保存主机的 id
    pub jump: Option<String>,
    /// 经代理连接：socks5://… 或 http://…（可带 user:pass@）；有跳板机时由跳板机自己的代理设置决定第一跳怎么连
    #[serde(default)]
    pub proxy: Option<String>,
    /// 用远端 tmux 托底：断线后会话不死，重连自动接回
    #[serde(default)]
    pub tmux: bool,
    /// 主机上装了 Claude Code；没装的只当 SSH 主机用，不提供对话和 MCP 转发
    #[serde(default = "yes")]
    pub claude: bool,
    /// 用远程桌面：主机菜单里才显示入口
    #[serde(default)]
    pub desktop: bool,
    /// 允许该主机上的 Claude Code 经反向转发使用本机 MCP 服务
    #[serde(default)]
    pub mcp: bool,
    /// 打开应用就建立端口映射；否则等第一次连这台主机时再建
    #[serde(default)]
    pub mcp_autostart: bool,
    /// 这台主机转发的工具箱条目（含内置的 ccws）及在这台主机上改过的云端端口；None 表示只转发内置工具
    #[serde(default)]
    pub tools: Option<Vec<HostTool>>,
    /// 这台主机上的 Claude 执行本机命令的管控模式；None 表示跟随全局
    #[serde(default)]
    pub command_mode: Option<crate::settings::CommandMode>,
    /// 侧栏分组名，空表示未分组
    #[serde(default)]
    pub group: Option<String>,
    /// 默认工作目录（云主机上的路径，可带 ~）：新终端和新对话都从这里开始。
    /// 主机配置存在本机，所以家里和公司的电脑可以对同一台云主机设不同目录
    #[serde(default)]
    pub dir: Option<String>,
}

fn yes() -> bool {
    true
}

impl Host {
    /// 登录身份相同（地址、端口、账号、认证方式及私钥）：保存的密码/口令才能沿用
    pub fn same_login(&self, o: &Host) -> bool {
        (&self.host, self.port, &self.user, &self.auth) == (&o.host, o.port, &o.user, &o.auth)
    }

    /// 连接相关的配置相同（登录身份、跳板机和代理）：只改了名字、分组、工具等，已建的连接照常可用
    pub fn same_conn(&self, o: &Host) -> bool {
        self.same_login(o) && self.jump == o.jump && self.proxy == o.proxy
    }

    /// 登录身份（与 same_login 比较的字段一致）
    pub fn login_key(&self) -> String {
        let auth = match &self.auth {
            Auth::Password => "password".to_string(),
            Auth::Key { path } => format!("key:{path}"),
            Auth::Agent => "agent".to_string(),
        };
        format!("{}@{}:{}/{auth}", self.user, self.host, self.port)
    }

    /// 授权主体：主机 id + 登录身份。命令任务、「总是允许」按它认，同一条记录换了地址或账号就不再继承
    pub fn principal(&self) -> String {
        format!("{}#{}", self.id, self.login_key())
    }

    /// 弹窗里临时输入的密码/口令的键：同授权主体。重连时配置改了身份，旧身份输入的就对不上，不会拿去登新身份
    pub fn secret_key(&self) -> String {
        self.principal()
    }
}

/// 主机转发的一个工具：名字指向工具箱条目，云端端口可在这台主机上单独改。
/// 在 Claude 里叫什么不存在这里，注册时决定（见 claude_mcp_apply）
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTool {
    pub name: String,
    /// None 表示用工具箱里的云端端口
    #[serde(default)]
    pub remote_port: Option<u16>,
}

/// 密码 / 私钥口令不在这里，存在系统凭据管理器（见 secret_*）
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Auth {
    Password,
    Key { path: String },
    Agent,
}

/// 已落盘的保存
pub struct Saved {
    pub host: Host,
    /// 此刻的完整列表：作废连接按它找经这台跳转的主机
    pub all: Vec<Host>,
    /// 保存前的配置；新建的为 None
    pub old: Option<Host>,
    /// 落盘后新凭据没写成：调用方照常按新配置收尾再报错
    pub secret_err: Option<anyhow::Error>,
}

pub struct HostStore {
    path: PathBuf,
    /// 读、改、写整份列表的互斥：并发保存不互相覆盖，也不抢同一个临时文件。
    /// 锁里放每台主机的凭据版本：用户显式写入、清除凭据（或换身份删掉旧凭据）时加一，
    /// 在途认证开始时记下的版本对不上，就不再把弹窗里的旧输入写回（见 remember）
    lock: std::sync::Mutex<std::collections::HashMap<String, u64>>,
}

impl HostStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path, lock: Default::default() }
    }

    /// 只有文件明确不存在才算空列表；没权限、被占用等访问错误和解析错误都返回 Err，保存、删除随之中止，
    /// 不会在空列表上改完再把原列表覆盖掉（Path::exists 会把这类错误当成不存在）
    pub fn list(&self) -> Result<Vec<Host>> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(anyhow::Error::new(e).context(format!("读取主机配置 {} 失败", self.path.display()))),
        };
        Ok(serde_json::from_str(&text).with_context(|| format!("主机配置 {} 格式有误", self.path.display()))?)
    }

    /// 持着列表锁读出当前列表并执行 f：期间保存、导入、删除都排在外面，f 里的判断到它返回都成立
    pub fn with_locked<R>(&self, f: impl FnOnce(&[Host]) -> Result<R>) -> Result<R> {
        let _lock = self.lock.lock().unwrap();
        f(&self.list()?)
    }

    pub fn get(&self, id: &str) -> Result<Host> {
        self.list()?
            .into_iter()
            .find(|h| h.id == id)
            .with_context(|| format!("主机不存在: {id}"))
    }

    /// 保存主机及凭据。secret：None 不改；空串删除；否则写入。
    /// 凭据按主机 id 存：登录身份（same_login）变了时旧密码/口令先删掉再落盘配置，删不掉就不保存，
    /// 不会出现「新身份已落盘、旧凭据还在」；配置没写成就把删掉的放回（旧配置仍生效）。新填的凭据在配置落盘后写入。
    /// 整个过程和 remember 共用一把锁：在途的旧认证不会在两步之间把旧凭据写回去
    /// before_commit：读到旧记录后、动凭据和落盘前调用（旧记录、新记录），返回 Err 就什么都不改直接返回。
    /// 调用方按这里读到的同一份旧记录做提交前的清理（如换身份清授权），不会和落盘时的旧记录不一致；
    /// 读主机列表失败直接返回 Err，不会当成「新主机」调用它
    /// id 为空是新建，id 一律在这里新分配（批量新建见 import），从不沿用调用方给的 id；
    /// 否则是更新，找不到这条（已被删除，如旧标签里打开的编辑）就报错，不会按旧 id 重建——
    /// 删除时没清掉的凭据、留在列表里的授权都挂在旧 id 上，重建会被新配置继承。
    /// 返回 Err 时配置没落盘（什么都没改，连接、转发不用动）；Ok 时已落盘，见 Saved
    pub fn save(
        &self,
        mut host: Host,
        secret: Option<&str>,
        before_commit: impl FnOnce(Option<&Host>, &Host) -> Result<()>,
    ) -> Result<Saved> {
        let mut gens = self.lock.lock().unwrap();
        let create = host.id.is_empty();
        if create {
            host.id = uuid::Uuid::new_v4().to_string();
        }
        let mut hosts = self.list()?;
        let old = hosts.iter().find(|h| h.id == host.id).cloned();
        if old.is_none() && !create {
            anyhow::bail!("主机「{}」已被删除，不能再按原记录保存；需要的话请重新新建", host.name);
        }
        check_jump_chain(&hosts, &host)?;
        // 代理地址写错了保存时就说，别等连接失败；空的存成 None
        if crate::proxy::parse(host.proxy.as_deref().unwrap_or(""))?.is_none() {
            host.proxy = None;
        }
        before_commit(old.as_ref(), &host)?;
        let relogin = old.as_ref().is_some_and(|o| !o.same_login(&host));
        // 这次会动凭据（写新的、清空、换身份删旧的）：先作废在途认证的写回，不管后面成没成，
        // 宁可让在途认证少记一次，也不让它盖掉用户刚保存的
        if relogin || secret.is_some() {
            *gens.entry(host.id.clone()).or_default() += 1;
        }
        // 删之前留一份：配置没写成（旧配置照旧生效）时放回去，旧记录不会无故丢了凭据
        let removed = if relogin || secret == Some("") {
            let prev = secret_get(&host.id)?;
            secret_delete(&host.id)?;
            prev
        } else {
            None
        };
        match hosts.iter_mut().find(|h| h.id == host.id) {
            Some(h) => *h = host.clone(),
            None => hosts.push(host.clone()),
        }
        if let Err(e) = self.write(&hosts) {
            if let Some(prev) = removed
                && let Err(re) = secret_set(&host.id, &prev)
            {
                return Err(e.context(format!("原来保存的密码/口令也没能放回：{re:#}")));
            }
            return Err(e);
        }
        let secret_err = secret.filter(|s| !s.is_empty()).and_then(|s| secret_set(&host.id, s).err());
        Ok(Saved { host, all: hosts, old, secret_err })
    }

    /// 批量新建（导入）：id 一律在这里新分配，传入的 id 只是同批内跳板引用的临时标记——jump 指向同批的临时 id 就换成新 id，
    /// 否则原样保留（应是已有主机的 id）。整批一次写入：要么全部落盘、要么都没写，失败后重试不会留下重复记录
    pub fn import(&self, batch: Vec<Host>) -> Result<Vec<Host>> {
        let _lock = self.lock.lock().unwrap();
        let mut hosts = self.list()?;
        let ids: std::collections::HashMap<String, String> =
            batch.iter().map(|h| (h.id.clone(), uuid::Uuid::new_v4().to_string())).collect();
        // 临时标记重复：会分到同一个 id、跳板引用也分不清，整批拒绝
        if ids.len() != batch.len() {
            anyhow::bail!("导入的主机里有重复的临时 id，没有导入");
        }
        let added: Vec<Host> = batch
            .into_iter()
            .map(|mut h| {
                h.id = ids[&h.id].clone();
                h.jump = h.jump.map(|j| ids.get(&j).cloned().unwrap_or(j));
                h
            })
            .collect();
        hosts.extend(added.iter().cloned());
        for h in &added {
            check_jump_chain(&hosts, h)?;
        }
        self.write(&hosts)?;
        Ok(added)
    }

    /// 认证要用的已保存密码/口令：保存的配置还是这次连接用的登录身份才给（握手期间主机被改了的，
    /// 不会拿新身份的凭据去登旧身份）。和 save 共用锁，读到的凭据和配置是同一次保存的
    pub fn secret_for(&self, host: &Host) -> Result<Option<String>> {
        let _lock = self.lock.lock().unwrap();
        if !self.get(&host.id).is_ok_and(|h| h.same_login(host)) {
            return Ok(None);
        }
        secret_get(&host.id)
    }

    /// 这台主机此刻的凭据版本：认证开始时记下，记住凭据时传回 remember
    pub fn secret_gen(&self, id: &str) -> u64 {
        self.lock.lock().unwrap().get(id).copied().unwrap_or(0)
    }

    /// 认证成功后记住弹窗里输入的密码/口令：保存的配置还是这次认证用的登录身份、且认证期间用户没显式改过凭据
    /// （version 是认证开始时的 secret_gen）才写。认证期间主机被改了身份、或用户刚保存了新密码的，旧输入都不写回
    pub fn remember(&self, host: &Host, secret: &str, version: u64) -> Result<()> {
        let gens = self.lock.lock().unwrap();
        if gens.get(&host.id).copied().unwrap_or(0) == version && self.get(&host.id).is_ok_and(|h| h.same_login(host)) {
            secret_set(&host.id, secret)?;
        }
        Ok(())
    }

    /// 返回 Err 时没删（配置没动）；Ok 时已从配置删掉，带删除前的完整列表（经这台跳转的主机还在里面，
    /// 作废连接用）和凭据没删成的错误
    pub fn delete(&self, id: &str) -> Result<(Vec<Host>, Option<anyhow::Error>)> {
        let _lock = self.lock.lock().unwrap();
        let before = self.list()?;
        let rest: Vec<Host> = before.iter().filter(|h| h.id != id).cloned().collect();
        self.write(&rest)?;
        let _ = secret_delete(&vnc_key(id));
        Ok((before, secret_delete(id).err()))
    }

    fn write(&self, hosts: &[Host]) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        // 先写临时文件再 rename，避免写一半崩溃把主机列表清空
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(hosts)?)?;
        std::fs::rename(tmp, &self.path)?;
        Ok(())
    }
}

/// 跳板链不能成环（含指向自己）：保存时拒绝，建连时对已有配置兜底，否则递归建连停不下来。
/// host 按传入的（可能是还没落盘的新配置）算，往上各级按 all 里的记录走；引用的跳板不存在时到此为止（建连时再报）
pub fn check_jump_chain(all: &[Host], host: &Host) -> Result<()> {
    let mut seen = vec![host.id.as_str()];
    let mut next = host.jump.as_deref();
    while let Some(id) = next {
        if seen.contains(&id) {
            anyhow::bail!("主机「{}」的跳板机配置成环了（跳板链最终又绕回链上的主机），请检查跳板机设置", host.name);
        }
        seen.push(id);
        next = all.iter().find(|h| h.id == id).and_then(|h| h.jump.as_deref());
    }
    Ok(())
}

/// 这台主机的 VNC 密码在凭据管理器里的键
pub fn vnc_key(id: &str) -> String {
    format!("vnc:{id}")
}

fn entry(id: &str) -> Result<keyring::Entry> {
    Ok(keyring::Entry::new(KEYRING_SERVICE, id)?)
}

pub fn secret_get(id: &str) -> Result<Option<String>> {
    match entry(id)?.get_password() {
        Ok(s) => Ok(Some(s)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn secret_set(id: &str, secret: &str) -> Result<()> {
    Ok(entry(id)?.set_password(secret)?)
}

pub fn secret_delete(id: &str) -> Result<()> {
    match entry(id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host() -> Host {
        serde_json::from_value(serde_json::json!({
            "id": "h1", "name": "测试机", "host": "example.test", "port": 22, "user": "demo",
            "auth": { "kind": "password" }, "jump": null
        }))
        .unwrap()
    }

    #[test]
    fn identity_and_connection() {
        let a = host();
        // 改名字、分组、工具：同一授权主体，连接照常用
        let renamed = Host { name: "改名".into(), group: Some("g".into()), mcp: true, ..a.clone() };
        assert!(renamed.same_conn(&a));
        assert_eq!(renamed.principal(), a.principal());
        // 换账号：另一授权主体，连接作废
        let other_user = Host { user: "other".into(), ..a.clone() };
        assert!(!other_user.same_conn(&a));
        assert_ne!(other_user.principal(), a.principal());
        // 只换跳板：身份不变，但连接要重建
        let jumped = Host { jump: Some("j1".into()), ..a.clone() };
        assert!(jumped.same_login(&a) && !jumped.same_conn(&a));
        assert_eq!(jumped.principal(), a.principal());
    }

    fn named(id: &str, jump: Option<&str>) -> Host {
        Host { id: id.into(), name: id.into(), jump: jump.map(Into::into), ..host() }
    }

    #[test]
    fn jump_cycle_rejected() {
        let all = vec![named("a", None), named("b", Some("a")), named("c", Some("b"))];
        // 合法链、引用不存在的跳板都放行
        assert!(check_jump_chain(&all, &all[2]).is_ok());
        assert!(check_jump_chain(&all, &named("d", Some("missing"))).is_ok());
        // 指向自己、改成绕回链上的主机都拒绝
        assert!(check_jump_chain(&all, &named("a", Some("a"))).is_err());
        assert!(check_jump_chain(&all, &named("a", Some("c"))).is_err());
        // 链上游已有环（旧配置）：从下游连也拒绝
        let looped = vec![named("x", Some("y")), named("y", Some("x"))];
        assert!(check_jump_chain(&looped, &named("z", Some("x"))).is_err());
    }

    #[test]
    fn ids_allocated_by_store() {
        let dir = std::env::temp_dir().join(format!("ccws-hosts-test-{}", uuid::Uuid::new_v4()));
        let store = HostStore::new(dir.join("hosts.json"));
        // 导入：临时 id 全部换新，同批跳板引用跟着换
        let added = store.import(vec![named("tmp-a", None), named("tmp-b", Some("tmp-a"))]).unwrap();
        assert!(added.iter().all(|h| !h.id.starts_with("tmp-")));
        assert_eq!(added[1].jump.as_deref(), Some(added[0].id.as_str()));
        // 成环的整批不写入
        assert!(store.import(vec![named("p", Some("q")), named("q", Some("p"))]).is_err());
        // 同批临时 id 重复的整批不写入
        assert!(store.import(vec![named("dup", None), named("dup", None)]).is_err());
        assert_eq!(store.list().unwrap().len(), 2);
        // 新建由存储分配 id；不存在的 id 不能按更新保存
        let created = store.save(named("", None), None, |_, _| Ok(())).unwrap();
        assert!(!created.host.id.is_empty() && created.old.is_none());
        assert!(store.save(named("gone", None), None, |_, _| Ok(())).is_err());
        assert_eq!(store.list().unwrap().len(), 3);
        let _ = std::fs::remove_dir_all(dir);
    }
}
