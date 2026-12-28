<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="112" alt="cc-remote-station">
</p>

<h1 align="center">cc-remote-station</h1>

<p align="center">
  <b>让云端 Claude 操作你的电脑</b>
</p>

<p align="center">
  Claude Code 跑在云主机上，照样能读写本机文件、执行命令、用剪贴板和你本机的 MCP。<br>
  全程走 SSH，不用公网 IP，权限由你决定。
</p>

<p align="center">
  <a href="https://github.com/simplifyOurLife/cc-remote-station/releases/latest"><img src="https://img.shields.io/github/v/release/simplifyOurLife/cc-remote-station?color=ff3d9a&label=release" alt="release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-2de2ff" alt="platform">
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/license-MIT-5cf2b0" alt="license"></a>
</p>

<p align="center">
  <a href="https://simplifyourlife.github.io/cc-remote-station/">官网</a> ·
  <a href="https://github.com/simplifyOurLife/cc-remote-station/releases/latest">下载</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#从源码构建">从源码构建</a>
</p>

---

## 对云端 Claude 说

> - 「读一下我桌面上的需求文档.docx，按它改代码」
> - 「看看 D:\screenshots 里最新那张截图哪里报错」
> - 「在我本机的项目里跑一下 npm test」
> - 「把结果复制到我的剪贴板」

Claude Code 放在云主机上跑有很多好处：网络稳、机器强、合上笔记本任务也不断。代价是它碰不到你**本机**的文件、剪贴板和工具。cc-remote-station 把这条路打通，顺带把 SSH 终端、图形对话、远程桌面、多主机多会话也放进了同一个窗口。

## 特性

### 内置能力：云端 Claude 直接操作这台电脑

应用在本机起一个 MCP 服务，通过 SSH **反向端口转发**提供给云主机，再一键写进云端 Claude Code 的配置。不用公网 IP、不开防火墙，流量全部走你已有的 SSH 连接：

```mermaid
flowchart LR
  subgraph cloud["云主机"]
    cc["Claude Code"]
  end
  subgraph local["你的电脑 · cc-remote-station"]
    builtin["内置能力<br/>文件 / 命令 / 剪贴板 / 通知"]
    other["本机 / 局域网的<br/>其他 MCP 服务"]
  end
  cc -- "127.0.0.1:47823 → SSH 反向转发" --> builtin
  cc -- "127.0.0.1:7824 → SSH 反向转发" --> other
```

- **17 个内置工具**：读写 / 编辑 / 搜索文件、看图片、执行命令、读写剪贴板、桌面通知、用默认程序打开文件；每个工具都能单独关掉
- **按主机控制**：每台主机单独决定转发哪些工具、用什么端口；「端口转发」和「Claude 注册」分开管理，注册可选全局或指定项目

### 安全边界：权限由你决定

- **文件**：只限你勾选的目录，默认什么都不开；写入、修改、删除前自动备份，可一键恢复；删除或移动文件时弹桌面通知
- **命令**：四档管控——不允许 / 每条确认 / 白名单放行其余确认 / 全部放行，可按主机单独设置；链式、重定向等写法总要确认，60 秒无人处理就拒绝
- **留痕**：访问令牌校验，每次工具调用都记入操作记录，可按日期、主机、类型筛选

### 隐私网关：发给云端之前先脱敏

云端 Claude 经内置能力拿到的结果，先在本机过一遍再发出去；云端传回的代号在本机自动换回真实值，不影响干活。默认开启，每一项都能单独关，还能贴一段文字看发出去是什么样。

| 你电脑上 | 发给云端 |
|---|---|
| `D:\work\shop\src\a.ts` | `[shop]\src\a.ts` |
| `DESKTOP-8F2K\zhangsan` | `[@pc]\[@user]` |
| `IPv4 192.168.1.23` | `IPv4 [@ip]` |

- **身份与机器信息**：路径、用户名、计算机名、git 姓名邮箱、IP、MAC、时区名都换成代号；命令输出里的时间换算到云主机时区
- **受保护文件**：读 `.env`、私钥这类文件前要在本机确认，规则可以自己加
- **环境变量过滤**：云端执行的命令拿不到名字里带 `TOKEN`、`PASSWORD`、`API_KEY` 这类的环境变量
- **图片去元数据**：看图前去掉拍摄时间、设备型号和 GPS 定位

工具箱里接入的其他 MCP 只做路径和身份替换，旧版 SSE 协议的不经过隐私网关。

### 共享其他 MCP

- 本机 stdio 命令、本机 HTTP、局域网 HTTP 三种来源，和内置能力走同一条 SSH 转发给云端
- 可从本机 Claude Code / Claude Desktop / Cursor 的配置一键导入，比如让云端 Claude 用 Playwright 操作你本机的浏览器

### 图形对话

用聊天界面和云端 Claude Code 对话：Markdown 渲染、工具调用卡片、权限审批、历史会话续聊，本机文件拖进来或 Ctrl+V 粘贴就上传。

- **子代理看得见**：卡片上实时显示调用次数和用时，点开看它做的每一步
- **插话与排队**：回答到一半可以直接插话，不打断；也可以先排着队，答完按顺序发
- **引用**：选中对话或文件里的几行，带着路径和行号去追问
- **本轮改动审查**：每轮回复下面列出改过的文件（本机和云主机分开），逐个看改动、按行写意见，整理好发回给 Claude
- **文件预览**：点对话里的文件路径，右侧直接打开云主机上的文件，带语法高亮
- **分叉与技能**：从当前对话另开一个会话接着聊；技能可以搜索、预览后选用

### 额度

- **随时可见**：5 小时 / 7 天额度和上下文占用一直显示，点开看明细
- **冷启动提醒**：隔久了再接着聊会多耗额度，发送前先告诉你大约多少，可以先压缩再发
- **恢复后自动继续**：额度用完可以选等恢复后接着做、停下，或者当场问你

### 远程桌面

在标签页里直接打开云主机的图形桌面，和终端、对话放在一起，不用另装 VNC 客户端。适合在云主机上开浏览器、看网页效果，或者用只有图形界面的工具。

- **不开端口**：桌面只监听云主机本机，画面走 SSH 加密通道
- **引导安装**：没装过的主机会带你装好 TigerVNC、XFCE 桌面和中文字体（自动安装支持 Ubuntu / Debian，全新系统约占 650 MB）
- **跟随窗口**：分辨率随窗口大小调整，不留黑边；也可以固定分辨率，或按 `Ctrl+Alt+Enter` 全屏
- **关掉不中断**：关标签只是断开，桌面里的程序继续跑；断线后自动重连
- **按主机开通**：默认关闭，编辑主机 → 选项里打开「远程桌面」，之后在主机列表点显示器图标进入

<details>
<summary>让远程桌面更流畅（可选，在云主机上自己调）</summary>

应用不会自动改这些设置，启动桌面的窗口里点「流畅度建议」也能看到。

1. **换成纯色壁纸**：桌面右键 → 桌面设置，样式选「无」，颜色选「纯色」
2. **关掉窗口特效**：设置 → 窗口管理器微调 → 合成器，取消「启用显示合成」
3. **线路经常丢包时开启 BBR**：在云主机上执行下面的命令，再完全退出应用重新打开。需要 sudo 权限，会影响整台主机的新连接；线路不丢包时作用不大

```bash
echo tcp_bbr | sudo tee /etc/modules-load.d/bbr.conf
printf 'net.core.default_qdisc = fq\nnet.ipv4.tcp_congestion_control = bbr\n' | sudo tee /etc/sysctl.d/99-bbr.conf
sudo modprobe tcp_bbr && sudo sysctl -p /etc/sysctl.d/99-bbr.conf
```

想恢复：删掉这两个 `bbr.conf` 文件，再重启云主机。

</details>

### 终端与连接

- **多标签、分屏**：每台主机可以同时开多个终端或对话窗格，可以任意方向分屏，拖标题栏重新排列、拖分隔线调大小，也能一键排成网格；重启后恢复上次的标签和排列
- **tmux 会话接回**：网络断了、应用重启了，云端的会话还在，点一下接回去
- **预测回显**：高延迟线路下输入立即上屏，不用等服务端回显
- **连接稳定**：SSH 保活与死连接探测、zlib 压缩，端口转发断了自动恢复
- **跳板机与代理**：支持跳板机，也可以给主机单独设 SOCKS5 或 HTTP 代理
- **凭据**：密码和密钥口令存在系统凭据管理器

### 其他

- **启动台**：新用户上手清单，一键检查云主机是否装了 Claude Code、是否登录、有没有 tmux
- **在线升级**：启动时自动检查，安装包带签名校验；支持走代理
- **托盘常驻**：关窗口不断开，云端的命令确认请求会弹桌面通知

## 下载安装

到 [Releases](https://github.com/simplifyOurLife/cc-remote-station/releases/latest) 下载：

| 系统 | 文件 | 说明 |
|---|---|---|
| Windows 10 / 11 | `cc-remote-station_x.y.z_x64-setup.exe` | 未做代码签名，SmartScreen 拦截时点「更多信息 → 仍要运行」 |
| macOS 11+（Apple 芯片） | `cc-remote-station_x.y.z_aarch64.dmg` | 未公证，首次打开请右键 → 打开；或执行 `xattr -cr /Applications/cc-remote-station.app` |
| macOS 11+（Intel） | `cc-remote-station_x.y.z_x64.dmg` | 同上 |

不确定 Mac 是哪种芯片，点左上角苹果菜单 →「关于本机」查看。

安装一次之后，新版本会在应用内提示升级。连不上 GitHub 时，在「设置 → 在线升级」里填本机代理（留空则跟随系统代理）。

## 快速上手

1. **添加主机**：「主机」页填地址、用户名，选密码 / 密钥 / ssh-agent 认证；也可以从 `~/.ssh/config` 导入
2. **检查环境**：工作区启动台里点「检查云主机环境」，没装 Claude Code 会给出安装命令
3. **接上本机能力**：
   - 「MCP 工具箱 → 权限」里勾选允许访问的本机目录、设置命令管控
   - 主机卡片上打开 MCP →「端口转发」启用工具 →「Claude 注册」一键写入云端
4. **试一句**：双击主机开终端，或开一个「对话」，对云端 Claude 说「读一下我桌面上的 notes.md」

## 从源码构建

技术栈：[Tauri 2](https://tauri.app/) + React + TypeScript，后端 Rust（[russh](https://github.com/Eugeny/russh)、axum）。

准备：Node.js 20+、Rust stable，以及 [Tauri 的系统依赖](https://tauri.app/start/prerequisites/)（Windows 需要 MSVC 生成工具和 WebView2）。

```bash
npm install
npm run tauri dev      # 开发模式
```

打安装包需要升级签名私钥（没有的话用 `npx tauri signer generate` 生成一对，并把公钥替换进 `src-tauri/tauri.conf.json`）：

```bash
# Windows (cmd)
set TAURI_SIGNING_PRIVATE_KEY=%USERPROFILE%\.tauri\cc-remote-station.key
# macOS / Linux
export TAURI_SIGNING_PRIVATE_KEY=~/.tauri/cc-remote-station.key

npm run tauri build
```

产物在 `src-tauri/target/release/bundle/`。

### 发版

推送 `v*` 标签才会发版，只提交不会。先把版本号同时改到 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json` 并提交，然后打带说明的标签（`x.y.z` 与 `tauri.conf.json` 里的版本一致）：

```bash
git tag -a vx.y.z -m "更新说明（会显示在应用的升级弹窗里）"
git push origin vx.y.z
```

GitHub Actions 会先建草稿 Release，再在 Windows、macOS（Apple 芯片 / Intel）三路并行构建上传。等三路都成功、确认 Release 里有一个 `.exe` 和两个 `.dmg` 之后再点 Publish，已安装的客户端就会收到升级提示。需要在仓库 Secrets 里配置 `TAURI_SIGNING_PRIVATE_KEY`。

## 许可证

[MIT](LICENSE.txt) © 2026 qiyifeng
