# Kugou Muse Bridge

把酷狗概念版的播放状态、逐字歌词（`.krc` 时间轴 + 中文翻译）和播放控制，通过你自己云服务器上的 **Remote MCP** 暴露给 Meta 个人智能体 **Muse**（或任何支持 Streamable HTTP 的 MCP 客户端）。

支持两条链路，任选其一：

- **手机版**：真机酷狗概念版 + 伴生 APK，直连云服务器，不需要电脑；
- **Windows 版**：腾讯应用宝电脑版（Androws）里的酷狗概念版 + 本地桥接，可选 ADB 回退。

> 本项目不修改酷狗官方 APK，不绕过账号、会员或版权校验，只读取系统公开的 `MediaSession` 与酷狗歌词接口，并通过标准媒体按键控制播放。

## 架构

```text
Meta Muse (cloud)
   │  HTTPS POST /kugou/mcp   (Authorization: Bearer <MCP_AUTH_TOKEN>)
   ▼
Your cloud server  (Nginx + TLS → 127.0.0.1:18789 cloud-mcp)
   ▲  WSS /kugou/bridge/ws        (Windows bridge, outbound)
   ▲  HTTPS /kugou/companion/*    (mobile companion, outbound long-poll)
   │
   ├── Windows: win-bridge ── HTTP push :18790 ── Androws companion APK
   └── Mobile:  companion APK ── NotificationListener + MediaSession
```

所有内网组件都主动外连云端，因此本地不需要公网 IP、端口映射或内网穿透服务。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `cloud-mcp/` | 云端 Remote MCP Server + WebSocket/HTTP 中继，含 `.krc` 解码与歌词缓存 |
| `win-bridge/` | Windows 本地端：伴生 APK 接收、ADB 回退、WASAPI 回环听歌识曲 |
| `android-companion/` | 伴生 APK 源码与 `build.ps1` 构建脚本（免 ADB 读取 `MediaSession`） |
| `start-bridge.bat` | Windows 一键启动本地桥接 |

`dist/`、`android-companion/build/`、各 `.env` 都不会被提交（见 `.gitignore`）：构建产物里会编入令牌，必须在你自己的机器上生成。

## 暴露给 Muse 的 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `kugou_now_playing` | 当前歌曲、歌手、专辑、播放状态、毫秒进度、当前句及前后歌词 |
| `kugou_get_lyrics` | 当前或最近缓存歌曲的完整时间轴歌词与翻译 |
| `kugou_control` | `play` / `pause` / `toggle` / `next` / `previous` / `volume_up` / `volume_down` / `launch` |
| `kugou_recent_lyrics` | 最近播放列表 |
| `kugou_bridge_status` | 云端中继、Windows 桥接、伴生 APK、`MediaSession` 的连通状态 |

## 快速开始

### 1. 云端

```bash
git clone <this-repo> /opt/kugou-muse-bridge
cd /opt/kugou-muse-bridge/cloud-mcp
cp .env.example .env      # 填入三个随机令牌
npm ci
```

用三个独立的随机值替换 `.env` 里的占位符，例如：

```bash
openssl rand -hex 24
```

Nginx 反代（TLS 证书自行配置）：

```nginx
location ^~ /kugou/ {
    proxy_pass http://127.0.0.1:18789;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

systemd：

```ini
[Unit]
Description=Kugou Muse MCP relay
After=network.target

[Service]
WorkingDirectory=/opt/kugou-muse-bridge/cloud-mcp
ExecStart=/usr/bin/node src/server.mjs
Restart=always
EnvironmentFile=/opt/kugou-muse-bridge/cloud-mcp/.env

[Install]
WantedBy=multi-user.target
```

健康检查：`curl https://mcp.example.com/kugou/health`

### 2. 手机版（推荐，无需电脑）

1. 用 Android SDK（`aapt2` + `d8` + `apksigner`）构建伴生 APK：

   ```powershell
   cd android-companion
   .\build.ps1
   ```

   构建前在 `win-bridge/.env` 里设置 `COMPANION_TOKEN` 与 `COMPANION_BASE_URL`，脚本会把它们编译进 APK。

2. 安装 `dist/KugouCompanion_Mobile.apk`，打开「酷狗伴生桥接」，按界面提示：
   - 先在应用信息页右上角 `⋮ → 允许受限制的设置`；
   - 再开启 **通知使用权**（Android 13+ 侧载应用需要这一步）；
   - 给应用开放后台运行 / 电池无限制，避免锁屏时被清理。
3. 在酷狗概念版播放歌曲，确认应用内显示 **云端桥接状态：已连接**。

### 3. Windows 版（应用宝 / Androws）

1. `cd win-bridge && cp .env.example .env`，填入 `BRIDGE_WS_URL`、`BRIDGE_AUTH_TOKEN`、`COMPANION_TOKEN`。
2. `npm ci`，然后双击仓库根目录的 `start-bridge.bat`。
3. 同样用 `build.ps1` 构建 APK，双击 `dist/KugouCompanion.apk` 用应用宝本地安装器装入 Androws，再开启通知使用权。

> 新版应用宝默认关闭虚拟机 ADB，所以伴生 APK 是主路径；`win-bridge/src/adb.mjs` 仅在能连上 `adb` 时作为回退。

### 4. 接入 Muse

在 Muse 中创建 Custom Connector：

- **Remote MCP URL**：`https://mcp.example.com/kugou/mcp`
- **Transport**：`Streamable HTTP`
- **Auth**：`Bearer Token`，值为 `cloud-mcp/.env` 中的 `MCP_AUTH_TOKEN`

## 安全提示

- 三个令牌各自独立，且只放在 `.env`（已 gitignore）。不要提交 `.env`，也不要把带真实令牌的 APK 发到公开仓库或群聊。
- 云端只监听 `127.0.0.1`，由 Nginx 终结 TLS；不要直接暴露 `18789`。
- 如果令牌曾经进入过公开仓库或聊天记录，立即轮换并重启服务。

## 许可

仅供个人学习与自用集成。酷狗、Muse 及 Meta 相关商标归各自所有者。
