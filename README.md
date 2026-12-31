<p align="center">
  <a href="https://simplifyourlife.github.io/cc-remote-station/"><img src=".github/assets/hero.svg" width="100%" alt="云端的机器人伸爪子改你本地的代码文件，再去你的终端跑测试；执行命令前先停下来问你"></a>
</p>

<h1 align="center">cc-remote-station</h1>

<p align="center">
  <b>让云端 Claude Code 直接改你本地的文件</b><br>
  不用 git 来回推拉，不用搞文件同步。改完直接在你电脑上跑起来，报错它自己看、自己接着改。
</p>

<p align="center">
  <a href="https://github.com/simplifyOurLife/cc-remote-station/releases/latest"><img src="https://img.shields.io/github/v/release/simplifyOurLife/cc-remote-station?color=b9522f&label=release" alt="release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-1d4c41" alt="platform">
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/license-MIT-dca93a" alt="license"></a>
</p>

<p align="center">
  <a href="https://simplifyourlife.github.io/cc-remote-station/">官网（可以亲手玩一下上面这台机器）</a> ·
  <a href="https://github.com/simplifyOurLife/cc-remote-station/releases/latest">下载</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#从源码构建">从源码构建</a>
</p>

---

Claude Code 跑在云主机上，**却改不了你电脑里的代码**。

想让它干活，要么用 git 推上去再拉下来，要么搞一套文件同步。每改一轮，都得绕一圈：

| | 用 git 中转 | 搞文件同步 | cc-remote-station |
|---|---|---|---|
| **改一处代码** | 云端提交、推送，本地再拉取 | 改完等同步 | 直接改你本地的文件 |
| **写到一半的代码** | 没写完也得先提交 | 两边都改就冲突 | 只有你本地这一份 |
| **跑服务、跑测试** | 拉下来自己跑，再把报错贴回去 | 等同步完自己跑，再把报错贴回去 | 它在你电脑上跑，看到报错接着改 |
| **本机才连得上的数据库、内网** | 云端连不上 | 云端连不上 | 命令就在本机跑，直接能用 |

cc-remote-station 省掉的就是这一圈：Claude Code 还在云主机上跑，关掉窗口，tmux 里的会话也还在；但读写文件、跑命令都直接在你电脑上。

## 对它说一句试试

| 你说 | 它做 |
|---|---|
| 「给我本地的 shop 项目加个订单导出接口」 | 直接搜、读、改你本地的代码，改之前自动备份 |
| 「看看 D:\screenshots 里最新那张截图哪里报错」 | 自己找到那张图，看完告诉你 |
| 「在本机跑一下 npm test，不过就接着改」 | 开启命令执行后，先弹窗问你，点了允许才跑 |
| 「把服务起起来，看看启动日志有没有报错」 | 在你电脑上后台运行，它自己盯着日志 |
| 「读一下我桌面上的需求文档」 | 不用上传，直接读 |
| 「把结果复制到我的剪贴板」 | 你直接粘贴就行 |
| 「看看 .env 里配了什么」 | 这是受保护的文件，也要你先点头 |

内置 17 个工具：读写、编辑、搜索文件，看图片，执行命令，读写剪贴板，桌面通知，用默认程序打开文件。哪个不想给，单独关掉就行。

## 它是怎么够到的

应用在你电脑上起一个 MCP 服务，用 SSH **反向端口转发**映射到云主机，再一键写进云端 Claude Code 的配置。你的电脑不用公网 IP，也不用开端口。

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

你电脑上已有的 MCP 也能一起递过去，比如让云端 Claude 用 Playwright 操作你本机的浏览器。本机命令、本机 HTTP、局域网 HTTP 三种来源都行，可以从 Claude Code、Claude Desktop、Cursor 的配置一键导入。每台云主机能用哪些工具，分开设置。

## 手能伸多远，你来定

刚装好时什么都不开：一个目录都看不到，一条命令也跑不了。

**命令**分四档，可以按主机单独设。同样四条命令，在每一档会这样处理：

| | 不允许（默认） | 每条确认 | 白名单 | 全部放行 |
|---|:-:|:-:|:-:|:-:|
| `git status` | 拒绝 | 问你 | **执行** | **执行** |
| `npm test` | 拒绝 | 问你 | 问你 | **执行** |
| `git log > log.txt` | 拒绝 | 问你 | 问你 | **执行** |
| `del /s build` | 拒绝 | 问你 | 问你 | **执行** |

「问你」就是在你桌面上弹窗，60 秒没人理按拒绝处理。`git log` 在默认白名单里，但带了重定向，所以照样要问。

**文件**只能碰你勾选的目录。写入、修改、删除之前自动备份，可以一键恢复；删除或移动时还会弹桌面通知。要注意，目录限制只管文件工具，你放行的命令是以你的身份运行的，不受它约束。

**每次调用都有记录**，可以按日期、主机、类型翻出来看。

## 发出去之前，先遮一遍

云端看到的是代号。它把代号传回来，本机自动换成真实值，不影响干活。

| 你电脑上 | 云端看到的 |
|---|---|
| `D:\work\shop\src\a.ts` | `[shop]\src\a.ts` |
| `DESKTOP-8F2K\zhangsan` | `[@pc]\[@user]` |
| `IPv4 192.168.1.23` | `IPv4 [@ip]` |

<details>
<summary>都遮了什么</summary>

默认开启，每一项都能单独关，还能贴一段文字看看发出去是什么样。

- **身份与机器信息**：路径、用户名、计算机名、git 姓名邮箱、IP、MAC、时区名都换成代号；命令输出里的时间换算到云主机时区
- **受保护文件**：读 `.env`、私钥这类文件前要在本机确认，规则可以自己加
- **环境变量过滤**：云端执行的命令拿不到名字里带 `TOKEN`、`PASSWORD`、`API_KEY` 这类的环境变量
- **图片去元数据**：看图前去掉拍摄时间、设备型号和 GPS 定位

工具箱里接入的其他 MCP 只做路径和身份替换，旧版 SSE 协议的不经过隐私网关。

</details>

## 和云主机打交道，开这一个窗口就够

**对话**：不想看终端，就用聊天界面。文件拖进来就上传，回答到一半可以插话，每轮改了哪些文件能逐个看、按行写意见，再发回给它改。

**终端**：多标签，往任意方向分屏。线路慢的时候按键也立即上屏；云主机装了 tmux，断网、重启之后还能接回原来的会话。

**远程桌面**：在标签页里打开云主机的图形桌面，看网页效果、用图形工具都行，不用另装 VNC 客户端。画面走 SSH，不另开端口。

**额度**：5 小时和 7 天的额度一直看得到。隔久了再接着聊，发送前会先告诉你大约要多耗多少；用完了可以等恢复后自动接着做。

<details>
<summary>对话里还能做什么</summary>

- **子代理看得见**：卡片上实时显示调用次数和用时，点开看它做的每一步
- **插话与排队**：直接插话不会打断它；也可以先排着队，答完按顺序发
- **引用**：选中对话或文件里的几行，带着路径和行号去追问
- **本轮改动审查**：改过的文件按本机和云主机分开列
- **文件预览**：点对话里的文件路径，右侧直接打开云主机上的文件，带语法高亮
- **分叉与技能**：从当前对话另开一个会话接着聊；技能可以搜索、预览后选用
- **历史会话续聊**，权限审批也在界面里点

</details>

<details>
<summary>终端与连接的细节</summary>

- 拖标题栏重新排列、拖分隔线调大小，也能一键排成网格；重启后恢复上次的标签和排列
- SSH 保活与死连接探测、zlib 压缩，端口转发断了自动恢复
- 支持跳板机，也可以给主机单独设 SOCKS5 或 HTTP 代理
- 密码和密钥口令存在系统凭据管理器
- 关窗口后留在托盘，连接不断，云端的命令确认会弹桌面通知
- 在终端里直接跑 `claude` 也一样：做完了、等你确认时弹通知，标签上有标记（需 Claude Code 2.1.295 以上）

</details>

<details>
<summary>远程桌面怎么开，怎么更流畅</summary>

默认关闭。编辑主机，在选项里打开「远程桌面」，之后在主机列表点显示器图标进入。

- 没装过的主机会带你装好 TigerVNC、XFCE 桌面和中文字体（自动安装支持 Ubuntu / Debian，全新系统约占 650 MB）
- 分辨率跟随窗口，也可以固定，或按 `Ctrl+Alt+Enter` 全屏
- 关标签只是断开，桌面里的程序继续跑；断线后自动重连

想更流畅，可以在云主机上自己调下面三项。应用不会自动改这些设置，启动桌面的窗口里点「流畅度建议」也能看到。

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

## 下载安装

到 [Releases](https://github.com/simplifyOurLife/cc-remote-station/releases/latest) 下载：

| 系统 | 文件 | 第一次打开 |
|---|---|---|
| Windows 10 / 11 | `cc-remote-station_x.y.z_x64-setup.exe` | 没有代码签名，被拦截时点「更多信息 → 仍要运行」 |
| macOS 11+（Apple 芯片） | `cc-remote-station_x.y.z_aarch64.dmg` | 没有公证，右键点应用再选「打开」；或执行 `xattr -cr /Applications/cc-remote-station.app` |
| macOS 11+（Intel） | `cc-remote-station_x.y.z_x64.dmg` | 同上 |

不确定 Mac 是哪种芯片，点左上角苹果菜单 →「关于本机」查看。

装一次就好，之后的新版本会在应用里提示升级，安装包带签名校验。连不上 GitHub 时，在「设置 → 在线升级」里填本机代理（留空则跟随系统代理）。

## 快速上手

你需要一台能用 SSH 登录的云主机，和一个能用 Claude Code 的账号。

1. **添加主机**：填地址、用户名，选密码 / 密钥 / ssh-agent 认证；也可以从 `~/.ssh/config` 导入
2. **检查环境**：在工作区启动台点「检查云主机环境」，看有没有 Claude Code、登录了没有、有没有 tmux，没装 Claude Code 会给出安装命令
3. **定好权限**：在「MCP 工具箱 → 权限」里勾选允许访问的目录，选命令执行的档位
4. **打开转发**：主机卡片上打开 MCP，「端口转发」里启用工具，「Claude 注册」里一键写入云端

然后双击主机开终端，或者开一个「对话」，跟它说：

> 读一下我桌面上的 notes.md

## 从源码构建

技术栈：[Tauri 2](https://tauri.app/) + React + TypeScript，后端 Rust（[russh](https://github.com/Eugeny/russh)、axum）。

准备：Node.js 20+、Rust stable，以及 [Tauri 的系统依赖](https://tauri.app/start/prerequisites/)（Windows 需要 MSVC 生成工具和 WebView2）。

```bash
npm install
npm run tauri dev      # 开发模式
```

<details>
<summary>打安装包</summary>

打安装包需要升级签名私钥（没有的话用 `npx tauri signer generate` 生成一对，并把公钥替换进 `src-tauri/tauri.conf.json`）：

```bash
# Windows (cmd)
set TAURI_SIGNING_PRIVATE_KEY=%USERPROFILE%\.tauri\cc-remote-station.key
# macOS / Linux
export TAURI_SIGNING_PRIVATE_KEY=~/.tauri/cc-remote-station.key

npm run tauri build
```

产物在 `src-tauri/target/release/bundle/`。

</details>

<details>
<summary>发版</summary>

推送 `v*` 标签才会发版，只提交不会。先把版本号同时改到 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json` 并提交，然后打带说明的标签（`x.y.z` 与 `tauri.conf.json` 里的版本一致）：

```bash
git tag -a vx.y.z -m "更新说明（会显示在应用的升级弹窗里）"
git push origin vx.y.z
```

GitHub Actions 会先建草稿 Release，再在 Windows、macOS（Apple 芯片 / Intel）三路并行构建上传。等三路都成功、确认 Release 里有一个 `.exe` 和两个 `.dmg` 之后再点 Publish，已安装的客户端就会收到升级提示。需要在仓库 Secrets 里配置 `TAURI_SIGNING_PRIVATE_KEY`。

</details>

## 许可证

[MIT](LICENSE.txt) © 2026 qiyifeng
