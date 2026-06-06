# MoonTVPlus Web Live Service

这是从 MoonTVPlus 网络直播功能拆出来的独立 HTTP 服务，可打包为 Docker 镜像并部署到 Render。服务根据 `platform + roomId` 实时解析直播流地址，并返回可直接播放的代理地址。

## 支持平台

| platform | 平台 | 返回流类型 |
| --- | --- | --- |
| `huya` | 虎牙 | FLV |
| `bilibili` | 哔哩哔哩直播 | M3U8/HLS |
| `douyin` | 抖音直播 | M3U8/HLS |

## API

### 健康检查

```bash
curl https://your-service.onrender.com/health
```

### 根据房间号获取直播流

```bash
curl 'https://your-service.onrender.com/stream?platform=bilibili&roomId=6'
```

返回示例：

```json
{
  "platform": "bilibili",
  "type": "m3u8",
  "originalUrl": "https://...真实平台流地址...",
  "name": "主播名",
  "title": "直播标题",
  "roomId": "6",
  "url": "https://your-service.onrender.com/proxy/proxy.m3u8?url=...&platform=bilibili",
  "proxyUrl": "https://your-service.onrender.com/proxy/proxy.m3u8?url=...&platform=bilibili"
}
```

默认 `url` 是代理后的播放地址，适合浏览器播放器使用。需要原始平台流地址时可加 `direct=1`：

```bash
curl 'https://your-service.onrender.com/stream?platform=huya&roomId=660000&direct=1'
```

### 鉴权

如设置环境变量 `WEB_LIVE_API_TOKEN`，`/stream` 需要携带：

```bash
curl -H 'Authorization: Bearer your-token' \
  'https://your-service.onrender.com/stream?platform=bilibili&roomId=6'
```

代理接口 `/proxy/*` 不强制鉴权，因为 HLS 播放器拉取 m3u8/分片时通常无法附加自定义 Authorization；服务会限制代理目标域名到已支持平台的域名，避免开放代理。

## 本地运行

```bash
cd services/web-live
node server.mjs
```

或构建 Docker：

```bash
docker build -f services/web-live/Dockerfile -t moontvplus-web-live .
docker run --rm -p 3000:3000 moontvplus-web-live
```

## GHCR 镜像

仓库内的 `.github/workflows/web-live-image.yml` 会在以下情况构建并推送：

- 手动触发 workflow，可指定标签；
- 推送到 `main`/`master` 且修改 `services/web-live/**` 或 workflow 文件。

默认镜像名：

```txt
ghcr.io/<owner>/moontvplus-web-live:latest
```

同时会推送短 SHA 标签：

```txt
ghcr.io/<owner>/moontvplus-web-live:sha-xxxxxxx
```

## Render 部署

可以使用仓库根目录的 `render.web-live.yaml` 创建 Blueprint，也可以手动创建 Web Service：

- Runtime: `Image`
- Image URL: `ghcr.io/<owner>/moontvplus-web-live:latest`
- Health Check Path: `/health`
- Port: Render 会自动注入 `PORT`

建议配置环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | 推荐 | 服务公网地址，例如 `https://xxx.onrender.com`；用于生成稳定代理 URL。 |
| `WEB_LIVE_API_TOKEN` | 可选 | 设置后 `/stream` 需要 Bearer Token。 |
| `DOUYIN_COOKIE` | 抖音推荐 | 抖音 Web Cookie，例如包含 `ttwid=...`。不配置时部分直播间可能解析失败。 |
| `REQUEST_TIMEOUT_MS` | 可选 | 上游请求超时，默认 `12000`。 |

> 直播平台接口、防盗链和 Cookie 策略可能变化。请只在授权和合规场景下使用，不要用于未授权转播、分发或商业化。
