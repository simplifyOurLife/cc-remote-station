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

Claude Code 放在云主机上跑有很多好处：网络稳、机器强、合上笔记本任务也不断。代价是它碰不到你**本机**的文件、剪贴板和工具。cc-remote-station 把这条路打通，顺带把 SSH 终端、图形对话、多主机多会话也放进了同一个窗口。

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

### 共享其他 MCP

- 本机 stdio 命令、本机 HTTP、局域网 HTTP 三种来源，和内置能力走同一条 SSH 转发给云端
- 可从本机 Claude Code / Claude Desktop / Cursor 的配置一键导入，比如让云端 Claude 用 Playwright 操作你本机的浏览器

### 终端与对话

- **图形对话**：用聊天界面和云端 CC 对话，Markdown 渲染、工具调用卡片、权限审批、历史会话继续；本机文件拖进来就上传
- **多标签、分屏**：每台主机可以同时开多个终端或对话窗格，左右 / 上下分屏
- **tmux 会话接回**：网络断了、应用重启了，云端的会话还在，点一下接回去
- **预测回显**：高延迟线路下输入立即上屏，不用等服务端回显
- **连接稳定**：SSH 保活与死连接探测、zlib 压缩；密码和密钥口令存在系统凭据管理器

### 其他

- **启动台**：新用户上手清单，一键检查云主机是否装了 Claude Code、是否登录、有没有 tmux
- **在线升级**：启动时自动检查，安装包带签名校验；支持走代理
- **托盘常驻**：关窗口不断开，云端的命令确认请求会弹桌面通知

## 下载安装

到 [Releases](https://github.com/simplifyOurLife/cc-remote-station/releases/latest) 下载：

| 系统 | 文件 | 说明 |
|---|---|---|
| Windows 10 / 11 | `cc-remote-station_x.y.z_x64-setup.exe` | 未做代码签名，SmartScreen 拦截时点「更多信息 → 仍要运行」 |
| macOS 11+（Intel / Apple 芯片） | `cc-remote-station_x.y.z_universal.dmg` | 未公证，首次打开请右键 → 打开；或执行 `xattr -cr /Applications/cc-remote-station.app` |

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

1.0.0 之前的 0.x 版本只提交、不打 tag，客户端收不到升级。正式发版时，把版本号同时改到 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 等处并提交，然后打带说明的标签：

```bash
git tag -a v1.0.0 -m "更新说明（会显示在应用的升级弹窗里）"
git push origin v1.0.0
```

GitHub Actions 会先建草稿 Release，再在 Windows、macOS（Apple 芯片 / Intel）三路并行构建上传；检查无误后点 Publish，已安装的客户端就会收到升级提示。需要在仓库 Secrets 里配置 `TAURI_SIGNING_PRIVATE_KEY`。

## 许可证

[MIT](LICENSE.txt) © 2026 qiyifeng
