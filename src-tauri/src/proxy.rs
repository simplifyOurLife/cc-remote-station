//! SSH 经代理连接：socks5://（socks5h:// 同义，域名都交给代理解析）或 http://（CONNECT），可带 user:pass@。
//! 云主机 sshd 看到的来源地址就是代理的出口，不是本机的公网 IP。

use anyhow::{Context, Result, bail, ensure};
use base64::Engine;
use reqwest::Url;
use std::net::IpAddr;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Debug, PartialEq)]
pub struct Proxy {
    socks: bool,
    host: String,
    port: u16,
    auth: Option<(String, String)>,
}

/// 解析代理地址；空的视为不用代理
pub fn parse(s: &str) -> Result<Option<Proxy>> {
    let s = s.trim();
    if s.is_empty() {
        return Ok(None);
    }
    let bad = || anyhow::anyhow!("代理地址格式不对，应类似 socks5://127.0.0.1:7890 或 http://127.0.0.1:7890");
    let url = Url::parse(s).map_err(|_| bad())?;
    let socks = match url.scheme() {
        "socks5" | "socks5h" => true,
        "http" => false,
        _ => bail!("只支持 socks5:// 和 http:// 代理"),
    };
    let host = url.host_str().filter(|h| !h.is_empty()).ok_or_else(bad)?;
    // Url 给 IPv6 带方括号，连接时要去掉
    let host = host.trim_start_matches('[').trim_end_matches(']').to_string();
    let port = url.port().ok_or_else(|| anyhow::anyhow!("代理地址要写端口，如 socks5://127.0.0.1:7890"))?;
    let auth = (!url.username().is_empty()).then(|| (unescape(url.username()), unescape(url.password().unwrap_or(""))));
    Ok(Some(Proxy { socks, host, port, auth }))
}

/// 用户名、密码里的 %xx
fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if let Some(v) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

impl Proxy {
    /// 连上代理并让它接到目标，返回的流之后就是和目标之间的直连
    pub async fn dial(&self, host: &str, port: u16) -> Result<TcpStream> {
        let mut s = TcpStream::connect((self.host.as_str(), self.port))
            .await
            .with_context(|| format!("连不上代理 {}:{}（代理软件没开或端口不对）", self.host, self.port))?;
        let _ = s.set_nodelay(true);
        self.handshake(&mut s, host, port).await?;
        Ok(s)
    }

    async fn handshake<S: AsyncRead + AsyncWrite + Unpin>(&self, s: &mut S, host: &str, port: u16) -> Result<()> {
        if self.socks { self.socks5(s, host, port).await } else { self.connect(s, host, port).await }
    }

    async fn socks5<S: AsyncRead + AsyncWrite + Unpin>(&self, s: &mut S, host: &str, port: u16) -> Result<()> {
        s.write_all(if self.auth.is_some() { &[5, 2, 0, 2] } else { &[5, 1, 0] }).await?;
        let mut r = [0u8; 2];
        s.read_exact(&mut r).await.context("代理没有响应 SOCKS5 握手（是不是 HTTP 代理？）")?;
        ensure!(r[0] == 5, "代理不是 SOCKS5（是不是 HTTP 代理？换成 http:// 试试）");
        match (r[1], &self.auth) {
            (0, _) => {}
            (2, Some((u, p))) => {
                ensure!(u.len() <= 255 && p.len() <= 255, "代理用户名或密码太长");
                let mut m = vec![1, u.len() as u8];
                m.extend(u.as_bytes());
                m.push(p.len() as u8);
                m.extend(p.as_bytes());
                s.write_all(&m).await?;
                s.read_exact(&mut r).await?;
                ensure!(r[1] == 0, "代理拒绝了用户名或密码");
            }
            (2, None) => bail!("代理要求用户名和密码，请写成 socks5://用户名:密码@地址:端口"),
            _ => bail!("代理不接受这种认证方式"),
        }
        let mut req = vec![5, 1, 0];
        match host.parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => {
                req.push(1);
                req.extend(ip.octets());
            }
            Ok(IpAddr::V6(ip)) => {
                req.push(4);
                req.extend(ip.octets());
            }
            Err(_) => {
                ensure!(host.len() <= 255, "主机名太长");
                req.extend([3, host.len() as u8]);
                req.extend(host.as_bytes());
            }
        }
        req.extend(port.to_be_bytes());
        s.write_all(&req).await?;
        let mut head = [0u8; 4];
        s.read_exact(&mut head).await?;
        if head[1] != 0 {
            let why = match head[1] {
                2 => "代理规则不允许",
                3 => "网络不可达",
                4 => "主机不可达",
                5 => "目标拒绝连接",
                6 => "超时",
                _ => "连接失败",
            };
            bail!("代理连不到 {host}:{port}：{why}");
        }
        // 跳过代理回报的绑定地址
        let skip = match head[3] {
            1 => 4,
            4 => 16,
            3 => s.read_u8().await? as usize,
            _ => bail!("代理回复格式不对"),
        };
        let mut rest = vec![0u8; skip + 2];
        s.read_exact(&mut rest).await?;
        Ok(())
    }

    async fn connect<S: AsyncRead + AsyncWrite + Unpin>(&self, s: &mut S, host: &str, port: u16) -> Result<()> {
        let target = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
        let mut req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
        if let Some((u, p)) = &self.auth {
            let token = base64::engine::general_purpose::STANDARD.encode(format!("{u}:{p}"));
            req += &format!("Proxy-Authorization: Basic {token}\r\n");
        }
        req += "\r\n";
        s.write_all(req.as_bytes()).await?;
        // 逐字节读到空行为止：多读一个字节就吃掉了 SSH 的版本行
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            ensure!(head.len() < 16 * 1024, "代理回复头太长");
            let b = s.read_u8().await.context("代理在回复前断开了（是不是 SOCKS5 代理？换成 socks5:// 试试）")?;
            head.push(b);
        }
        let line = String::from_utf8_lossy(&head);
        let status = line.lines().next().unwrap_or("");
        let code = status.split_whitespace().nth(1).unwrap_or("");
        match code {
            "200" => Ok(()),
            "407" => bail!("代理要求用户名和密码，请写成 http://用户名:密码@地址:端口"),
            _ => bail!("代理拒绝连接 {target}：{status}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_forms() {
        assert_eq!(parse(" ").unwrap(), None);
        let p = parse("socks5://u%40x:p%3Aw@127.0.0.1:7890").unwrap().unwrap();
        assert_eq!(p, Proxy { socks: true, host: "127.0.0.1".into(), port: 7890, auth: Some(("u@x".into(), "p:w".into())) });
        let p = parse("http://[::1]:8080").unwrap().unwrap();
        assert_eq!((p.socks, p.host.as_str(), p.port, p.auth), (false, "::1", 8080, None));
        assert!(parse("socks5://127.0.0.1").is_err());
        assert!(parse("https://127.0.0.1:443").is_err());
        assert!(parse("127.0.0.1:7890").is_err());
    }

    #[tokio::test]
    async fn socks5_with_auth() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        let fake = tokio::spawn(async move {
            let mut b = [0u8; 4];
            server.read_exact(&mut b).await.unwrap();
            assert_eq!(b, [5, 2, 0, 2]);
            server.write_all(&[5, 2]).await.unwrap();
            let mut a = [0u8; 7];
            server.read_exact(&mut a).await.unwrap();
            assert_eq!(&a, b"\x01\x01u\x03pwd");
            server.write_all(&[1, 0]).await.unwrap();
            let mut r = vec![0u8; 5 + 11 + 2];
            server.read_exact(&mut r).await.unwrap();
            assert_eq!(&r[..5], &[5, 1, 0, 3, 11]);
            assert_eq!(&r[5..16], b"example.com");
            assert_eq!(&r[16..], &22u16.to_be_bytes());
            server.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0, b'S']).await.unwrap();
        });
        let p = Proxy { socks: true, host: String::new(), port: 0, auth: Some(("u".into(), "pwd".into())) };
        p.handshake(&mut client, "example.com", 22).await.unwrap();
        fake.await.unwrap();
        // 握手后剩下的字节属于目标（这里是 SSH 版本行的开头）
        assert_eq!(client.read_u8().await.unwrap(), b'S');
    }

    #[tokio::test]
    async fn http_connect() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        let fake = tokio::spawn(async move {
            let mut req = Vec::new();
            while !req.ends_with(b"\r\n\r\n") {
                req.push(server.read_u8().await.unwrap());
            }
            assert!(String::from_utf8(req).unwrap().starts_with("CONNECT 10.0.0.1:2222 HTTP/1.1\r\n"));
            server.write_all(b"HTTP/1.1 200 Connection established\r\n\r\nSSH-2.0").await.unwrap();
        });
        let p = Proxy { socks: false, host: String::new(), port: 0, auth: None };
        p.handshake(&mut client, "10.0.0.1", 2222).await.unwrap();
        fake.await.unwrap();
        let mut rest = [0u8; 7];
        client.read_exact(&mut rest).await.unwrap();
        assert_eq!(&rest, b"SSH-2.0");

        let (mut client, mut server) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            let mut b = [0u8; 64];
            let _ = server.read(&mut b).await;
            server.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await.unwrap();
        });
        let err = p.handshake(&mut client, "h", 22).await.unwrap_err().to_string();
        assert!(err.contains("用户名和密码"), "{err}");
    }
}
