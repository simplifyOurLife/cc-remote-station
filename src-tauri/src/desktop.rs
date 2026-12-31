//! 远程桌面：检测、启动、停止云主机上的 VNC 会话，并把它接到前端 noVNC。
//! 走已有 SSH 连接的 direct-tcpip 通道，本机和云主机都不对外开端口；VNC 协议全部由前端解析，这里只搬字节。

use anyhow::{Context, Result, ensure};
use russh::ChannelMsg;
use serde::Serialize;
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;

use crate::AppState;
use crate::ssh::Conn;
use crate::terminal::{ExitEvent, Input};

/// 当前用户的 Xvnc 进程，每行一个：`vnc 进程号 启动时间 命令行`。
/// 启动时间取 /proc 里的开机后滴答数：进程号会被重复使用，两样一起才认得准是不是同一个。读不到就空着，parse_session 会丢掉这一行
const SESSIONS: &str = r#"born() { cut -d' ' -f22 "/proc/$1/stat" 2>/dev/null; }
ps -u "$(id -un)" -o pid=,args= | grep -E '^ *[0-9]+ [^ ]*X(tiger)?vnc ' | while read -r p a; do echo "vnc $p $(born "$p") $a"; done"#;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// 正在运行的会话
    sessions: Vec<Session>,
    /// VNC 和桌面环境都装了
    installed: bool,
    apt: bool,
    free_mb: u64,
}

/// 从 SESSIONS 的一行认出的一个会话
#[derive(Serialize)]
pub struct Session {
    /// 「进程号-启动时间」，桌面重启过就会变
    id: String,
    port: u16,
    /// 如 :1
    display: String,
    /// 会话正在用的密码文件（每次登录都重新读）
    #[serde(skip)]
    password_file: Option<String>,
    #[serde(skip)]
    pid: u32,
    #[serde(skip)]
    born: u64,
}

fn parse_session(line: &str) -> Option<Session> {
    let words: Vec<&str> = line.strip_prefix("vnc ")?.split_whitespace().collect();
    // 启动时间读不到或是 0：认不准是哪个会话，不列出来，免得停错、改错
    let (pid, born) = (words.first()?.parse::<u32>().ok()?, words.get(1)?.parse::<u64>().ok().filter(|b| *b > 0)?);
    let after = |names: &[&str]| words.iter().position(|w| names.contains(w)).and_then(|i| words.get(i + 1));
    let display = words.iter().find(|w| w.strip_prefix(':').is_some_and(|n| n.parse::<u16>().is_ok()))?;
    Some(Session {
        id: format!("{pid}-{born}"),
        pid,
        born,
        port: after(&["-rfbport"])?.parse().ok()?,
        display: display.to_string(),
        password_file: after(&["-PasswordFile", "-passwordfile", "-rfbauth"]).map(|p| p.to_string()),
    })
}

/// 脚本从 stdin 喂给 sh：不受登录 shell 影响，密码也不会出现在进程参数里
async fn sh(conn: &Arc<Conn>, script: &str) -> Result<String> {
    let out = conn.exec("sh -s", Some(script.as_bytes())).await?;
    ensure!(out.code == 0, "{}", String::from_utf8_lossy(&out.stderr).trim());
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn sessions(conn: &Arc<Conn>) -> Result<Vec<Session>> {
    Ok(sh(conn, &format!("{SESSIONS}\ntrue\n")).await?.lines().filter_map(parse_session).collect())
}

/// 找到连接时记下的那个会话；它不在了就报错，绝不换成别的会话
fn pick(list: Vec<Session>, id: &str) -> Result<Session> {
    list.into_iter().find(|s| s.id == id).context("原来连的那个桌面已经退出或重启过，这次没有做任何改动。请重新连接后再操作")
}

/// 对这个会话执行的脚本：动手前在云主机上再核对一次，查完到执行之间换了进程、或读不到启动时间就不做
fn guarded(s: &Session, script: &str) -> String {
    let Session { pid, born, .. } = s;
    format!(
        "b=$(cut -d' ' -f22 /proc/{pid}/stat 2>/dev/null)\n\
         [ \"$b\" = {born} ] || {{ echo '桌面刚刚退出或重启过，没有做任何改动' >&2; exit 1; }}\n\
         {script}"
    )
}

pub async fn status(conn: &Arc<Conn>) -> Result<Status> {
    let script = format!(
        "for c in vncserver vncpasswd startxfce4 apt-get; do command -v $c >/dev/null 2>&1 && echo \"has=$c\"; done\n\
         df -Pm / | awk 'NR==2{{print \"free=\"$4}}'\n\
         {SESSIONS}\ntrue\n"
    );
    let out = sh(conn, &script).await?;
    let has = |c: &str| out.lines().any(|l| l.strip_prefix("has=") == Some(c));
    Ok(Status {
        sessions: out.lines().filter_map(parse_session).collect(),
        installed: ["vncserver", "vncpasswd", "startxfce4"].into_iter().all(has),
        apt: has("apt-get"),
        free_mb: out.lines().find_map(|l| l.strip_prefix("free=")?.parse().ok()).unwrap_or(0),
    })
}

/// VNC 密码只认前 8 位
fn new_password() -> String {
    const CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
    let b = uuid::Uuid::new_v4().into_bytes();
    // 第 6、8 字节带固定的版本位，跳过
    [0, 1, 2, 3, 4, 5, 10, 11].iter().map(|&i| CHARS[b[i] as usize % CHARS.len()] as char).collect()
}

/// 启动一个只监听本机的 XFCE 会话，返回生成的密码；已经有会话在跑就不重复启动，返回 None
pub async fn start(conn: &Arc<Conn>, width: u16, height: u16) -> Result<Option<String>> {
    if !sessions(conn).await?.is_empty() {
        return Ok(None);
    }
    let password = new_password();
    // 密码文件由 vncserver 复制一份自己用，启动后就删掉。
    // GNOME 终端等由 systemd 用户服务拉起，不把 DISPLAY 传过去就打不开窗口；没有这个命令时照常启动桌面
    let script = format!(
        "umask 077\n\
         d=\"$HOME/.config/cc-workstation\"\n\
         mkdir -p \"$d\" || exit 1\n\
         printf '%s\\n' '{password}' | vncpasswd -f > \"$d/vnc-passwd\" || exit 1\n\
         printf '%s\\n' '#!/bin/sh' 'unset SESSION_MANAGER DBUS_SESSION_BUS_ADDRESS' \
         'dbus-update-activation-environment --systemd DISPLAY XAUTHORITY' 'exec startxfce4' > \"$d/vnc-session\"\n\
         chmod +x \"$d/vnc-session\"\n\
         vncserver -localhost yes -SecurityTypes VncAuth -PasswordFile \"$d/vnc-passwd\" -geometry {width}x{height} -depth 24 \
         -xstartup \"$d/vnc-session\" > \"$d/vnc.log\" 2>&1 < /dev/null\n\
         code=$?\n\
         rm -f \"$d/vnc-passwd\"\n\
         [ $code = 0 ] || {{ tail -n 15 \"$d/vnc.log\" >&2; exit 1; }}\n"
    );
    sh(conn, &script).await.context("桌面没能启动")?;
    ensure!(!sessions(conn).await?.is_empty(), "桌面启动后马上退出了，日志在云主机的 ~/.config/cc-workstation/vnc.log");
    Ok(Some(password))
}

/// 给指定的会话换密码，返回新密码。改的是会话自己的那份密码文件，不用重启
pub async fn reset_password(conn: &Arc<Conn>, id: &str) -> Result<String> {
    let s = pick(sessions(conn).await?, id)?;
    let file = s.password_file.as_deref().filter(|p| !p.contains('\'')).context("这个会话不是用密码文件启动的，没法重设")?;
    let password = new_password();
    // 先生成再覆盖：vncpasswd 失败时不会把原密码清空
    let script = format!(
        "umask 077\n\
         t=$(mktemp) || exit 1\n\
         printf '%s\\n' '{password}' | vncpasswd -f > \"$t\" && cat \"$t\" > '{file}'\n\
         code=$?\n\
         rm -f \"$t\"\n\
         exit $code\n"
    );
    sh(conn, &guarded(&s, &script)).await?;
    Ok(password)
}

/// 停止指定的会话，不碰同一用户的其他会话
pub async fn stop(conn: &Arc<Conn>, id: &str) -> Result<()> {
    let s = pick(sessions(conn).await?, id)?;
    sh(conn, &guarded(&s, &format!("vncserver -kill {} < /dev/null\n", s.display))).await?;
    Ok(())
}

/// 写入、关闭和终端共用 AppState.terminals 与 Input；断开时同样发 terminal-exit
pub async fn open(app: AppHandle, id: String, conn: Arc<Conn>, port: u16, output: Channel<InvokeResponseBody>) -> Result<mpsc::UnboundedSender<Input>> {
    let mut channel = conn.open_tcp(port).await?;
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let _conn = conn;
        loop {
            tokio::select! {
                msg = channel.wait() => match msg {
                    Some(ChannelMsg::Data { data }) => {
                        let _ = output.send(InvokeResponseBody::Raw(data.to_vec()));
                    }
                    Some(ChannelMsg::Eof | ChannelMsg::Close) | None => break,
                    _ => {}
                },
                input = rx.recv() => match input {
                    Some(Input::Data(data)) => {
                        if channel.data(&data[..]).await.is_err() {
                            break;
                        }
                    }
                    Some(Input::Resize(..)) => {}
                    Some(Input::Close(_)) | None => break,
                },
            }
        }
        let _ = channel.close().await;
        // 先关接收端再移出：lib.rs 的 add_terminal 靠它认出「还没登记就已经断开」
        drop(rx);
        app.state::<AppState>().terminals.lock().unwrap().remove(&id);
        let _ = app.emit("terminal-exit", ExitEvent { id, exit_code: None });
    });
    Ok(tx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_running_session() {
        let s = parse_session(A).unwrap();
        assert_eq!((s.id.as_str(), s.port, s.display.as_str(), s.password_file.as_deref()), ("410-9001", 5901, ":1", Some("/tmp/tigervnc.x/passwd")));
        assert!(parse_session("has=vncserver").is_none());
        // 启动时间读不到、是 0、不是数字：都不认
        for born in ["", "0", "x"] {
            assert!(parse_session(&A.replace("9001", born)).is_none(), "{born}");
        }
    }

    #[test]
    fn guard_has_no_fallback_identity() {
        let script = guarded(&parse_session(A).unwrap(), "true\n");
        assert!(script.contains("= 9001 ]") && !script.contains("echo 0"));
        assert!(!SESSIONS.contains("echo 0"));
    }

    const A: &str = "vnc 410 9001 /usr/bin/Xtigervnc :1 -localhost=1 -desktop box:1 (me) -rfbport 5901 -PasswordFile /tmp/tigervnc.x/passwd -depth 24";
    const B: &str = "vnc 520 9555 /usr/bin/Xtigervnc :2 -rfbport 5902 -PasswordFile /tmp/tigervnc.y/passwd";

    #[test]
    fn picks_only_the_connected_session() {
        let list = |lines: &[&str]| lines.iter().filter_map(|l| parse_session(l)).collect::<Vec<_>>();
        // 枚举顺序变了照样找到原来那个
        for order in [[A, B], [B, A]] {
            assert_eq!(pick(list(&order), "410-9001").unwrap().display, ":1");
        }
        // 原来那个退出了：不能落到剩下的那个上
        assert!(pick(list(&[B]), "410-9001").is_err());
        // 同一个进程号、显示号，但重启过
        assert!(pick(list(&[&A.replace("9001", "9777")]), "410-9001").is_err());
    }

    #[test]
    fn password_is_eight_safe_chars() {
        let p = new_password();
        assert!(p.len() == 8 && p.chars().all(|c| c.is_ascii_alphanumeric()));
    }
}
