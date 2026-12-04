# DesktopReach

在被控 Windows 电脑上运行 DesktopReach。客户端通过标准 MCP 配对后，可以读取运行 DesktopReach 的 Windows 账号有权查看的文件。

## 使用 Windows 托盘应用

1. 在被控电脑 C 上双击 `dist/DesktopReach.exe` 并点击「启动服务」。程序会选用本机的局域网 IPv4 并自动准备 HTTPS 证书。有多个地址时可在下拉框里选择其他电脑能访问的地址。
2. 在 C 的「密钥」页分别为 A、B 创建访问密钥。创建后点击「复制接入信息」或「保存接入文件」，交给该密钥对应的使用者。
3. 在 A、B 上打开 DesktopReach 的「接入」页，粘贴收到的接入信息或 `.desktopreach` 文件，点击「配置 Codex」。也可以从该页打开接入文件。程序会验证设备和密钥，并写入本机 Codex 的 MCP 配置。
4. 重新打开 Codex，输入 `/mcp` 查看已接入的设备。让 Codex 用 `list_directory` 找到文件，再用 `read_file` 读取。

控制端可在「接入」查看已接入的电脑、设备地址、连接状态和上次在线时间，也可以重新接入或移除记录。状态检查使用保存的证书和密钥验证设备是否可达。

被控端可在「来访设备」查看访问本机的会话，列表显示电脑名、来源地址、访问密钥名称和最近活动时间。未提供电脑名的客户端可通过来源地址与密钥名称辨认。

接入信息包含设备的 HTTPS 地址、公开证书和该使用者的访问密钥。请像保管访问密钥一样保管接入文件。DesktopReach 使用 Supergateway 在本机连接 Codex，并在这条连接中校验设备的公开证书。连接端打开管理窗口后即可配置 Codex。

「配置 Codex」和「重新接入」会将独立连接器安装在控制端的 `%LOCALAPPDATA%\DesktopReach\client`，接入记录存放在同一数据目录的 `connections` 下。Codex 启动 Node.js 时直接使用这里的文件。旧配置如果仍指向项目里的 `src/paired-stdio.mjs`，在新版的「接入」页选中设备并点击「重新接入」，然后重开 Codex。

### 其他支持 STDIO 的 Agent

控制端安装 Node.js 22.12 或更高版本，将 `dist/DesktopReachConnector.mjs` 和 `.desktopreach` 接入文件放到本机。添加 STDIO MCP 时，命令填写 Node.js，参数按顺序填写 `DesktopReachConnector.mjs` 和 `.desktopreach` 的绝对路径。这样 Agent 可以从这两个文件直接启动连接。

### 手动配置其他 MCP 客户端

回到 C 的「服务」页复制 MCP 地址，点击「导出证书」打开包含 `.cer` 和 `.pem` 的公开证书文件夹。在客户端信任公开证书，填入 HTTPS 地址及各自的 `Authorization: Bearer <完整密钥>`。

如果客户端使用 Windows 证书存储，可以在 A、B 上双击 `.cer`，将从 C 导出的证书安装到「当前用户」的「受信任的根证书颁发机构」。支持单独配置证书的客户端可以直接信任 `.pem`。私钥存放在 C 的设备数据目录。重启会复用对应 IPv4 的有效证书，改用其他 IPv4 或证书到期时，客户端应信任当时导出的证书。

关闭管理窗口后，DesktopReach 图标会留在 Windows 系统托盘。点图标可重新打开窗口，右键菜单可启动服务、停止服务或退出应用。

从源码构建桌面应用需要 Windows 的 .NET Framework 编译器和 Node.js 22.12 或更高版本。在项目目录安装依赖后执行：

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run build:desktop
```

构建生成托盘程序 `DesktopReach.exe` 和独立 MCP 连接器 `DesktopReachConnector.mjs`。托盘程序在项目目录中完成服务管理和首次配置。

## 命令行运行

在 Windows 上使用 Node.js 22.12 或更高版本，在本项目目录运行以下命令。

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run device -- init
npm.cmd run device -- key create A
npm.cmd run device -- key create B
npm.cmd start
```

默认 MCP 地址为 `http://127.0.0.1:8765/mcp`。为每个 Agent 配置该地址和对应的 `Authorization: Bearer <完整密钥>`。

- `list_directory` 可分页查看被控电脑的目录。可传入盘符或目录的绝对路径，返回的路径可直接传给 `read_file`。省略 `path` 时使用默认浏览目录，新配置以 Windows 用户目录为起点，旧配置保留原相对路径起点。
- `read_file` 可对 UTF-8 和带 BOM 的 UTF-16 文本分页。用 `offset` 和 `length` 选择行，负数 `offset` 从文件尾部定位。大文本每页最多读取 16 KiB，使用结果中的 `nextByteOffset` 作为下次的 `byteOffset`，可继续读取超长单行数据。
- `read_file` 支持 PNG、JPEG、GIF、WebP、BMP 和 TIFF。普通图片在 8 MiB 以内可直接返回原图，超过 8 MiB 的图片和 TIFF 会在被控端生成最长边 2048 像素的预览，并返回原图尺寸。
- 查看细节时传入 `region`，用 `x`、`y`、`width`、`height` 指定原图坐标，单次最多读取 1024 × 1024 像素的原尺寸 PNG 区域。预览和裁剪使用动画或多页图片的第一帧。
- 需要整体解析的文档和其他二进制格式仍受 2 MiB 上限约束。

设备配置和密钥记录默认保存在 `%LOCALAPPDATA%\DesktopReach`，各命令可用 `--data-dir` 指定独立的数据目录。创建时会显示完整密钥，本机存储密钥摘要。服务运行时可在另一个终端管理密钥。

```powershell
npm.cmd run device -- key list
npm.cmd run device -- key revoke '<密钥 ID>'
```

按 `Ctrl+C` 停止前台设备服务。

## 局域网接入

命令行初始化时，将 `--host` 设为设备的私有 IPv4 地址，启动时会自动准备 HTTPS 证书。使用自备证书时，同时提供 `--tls-cert` 和 `--tls-key`。客户端使用启动时显示的 HTTPS 地址，并信任覆盖该地址的证书。DesktopReach 的认证数据和 HTTPS 私钥属于本机私有数据。

## 本机测试

```powershell
npm.cmd test
```

[设备服务验收](test/device.test.mjs)通过正式入口验证授权文件读取、会话归属、在线撤销密钥、局域网证书、配对和设备列表。
