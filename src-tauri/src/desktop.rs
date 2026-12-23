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

/// 当前用户的 Xvnc 进程命令行，每行一个
const SESSIONS: &str = "ps -u \"$(id -un)\" -o args= | grep -E '^[^ ]*X(tiger)?vnc '";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// 正在运行的会话端口（有多个取第一个）；没有运行为 None
    port: Option<u16>,
    /// VNC 和桌面环境都装了
    installed: bool,
    apt: bool,
    free_mb: u64,
}

/// 从 Xvnc 命令行认出的一个会话
struct Session {
    port: u16,
    /// 如 :1
    display: String,
    /// 会话正在用的密码文件（每次登录都重新读）
    password_file: Option<String>,
}

fn parse_session(args: &str) -> Option<Session> {
    let words: Vec<&str> = args.split_whitespace().collect();
    let after = |names: &[&str]| words.iter().position(|w| names.contains(w)).and_then(|i| words.get(i + 1));
    let display = words.iter().find(|w| w.strip_prefix(':').is_some_and(|n| n.parse::<u16>().is_ok()))?;
    Some(Session {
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

async fn session(conn: &Arc<Conn>) -> Result<Option<Session>> {
    Ok(sh(conn, &format!("{SESSIONS}\ntrue\n")).await?.lines().find_map(parse_session))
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
        port: out.lines().find_map(parse_session).map(|s| s.port),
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
    if session(conn).await?.is_some() {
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
    ensure!(session(conn).await?.is_some(), "桌面启动后马上退出了，日志在云主机的 ~/.config/cc-workstation/vnc.log");
    Ok(Some(password))
}

/// 给正在运行的会话换密码，返回新密码。改的是会话自己的那份密码文件，不用重启
pub async fn reset_password(conn: &Arc<Conn>) -> Result<String> {
    let s = session(conn).await?.context("桌面没有在运行")?;
    let file = s.password_file.filter(|p| !p.contains('\'')).context("这个会话不是用密码文件启动的，没法重设")?;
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
    sh(conn, &script).await?;
    Ok(password)
}

pub async fn stop(conn: &Arc<Conn>) -> Result<()> {
    let Some(s) = session(conn).await? else { return Ok(()) };
    sh(conn, &format!("vncserver -kill {} < /dev/null\n", s.display)).await?;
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
        let s = parse_session("/usr/bin/Xtigervnc :1 -localhost=1 -desktop box:1 (me) -rfbport 5901 -PasswordFile /tmp/tigervnc.x/passwd -depth 24").unwrap();
        assert_eq!((s.port, s.display.as_str(), s.password_file.as_deref()), (5901, ":1", Some("/tmp/tigervnc.x/passwd")));
        assert!(parse_session("has=vncserver").is_none());
    }

    #[test]
    fn password_is_eight_safe_chars() {
        let p = new_password();
        assert!(p.len() == 8 && p.chars().all(|c| c.is_ascii_alphanumeric()));
    }
}
