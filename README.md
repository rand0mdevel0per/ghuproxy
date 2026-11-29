# ghuproxy

基于 Cloudflare Workers 的只读 GitHub 反向代理，使用 Wrangler 构建和部署。支持公开仓库浏览、原始文件访问和资源下载，不提供登录或账户操作。

## 功能

- **多上游代理**：覆盖 GitHub 主站、raw、静态资源、头像和下载服务。
- **流式改写**：使用重叠窗口和增量 UTF-8 解码处理跨块 URL，按客户端读取速度传输，不缓冲整个响应。
- **自动路由**：支持多子域名部署，也支持 `workers.dev` 和本地开发的单域路径模式。
- **HTTP 适配**：映射跳转、Cookie、Origin、Referer、CSP 和 CORS 中的已知上游地址。
- **受限缓存**：通过 Workers Cache API 缓存小型公开资源，限制内存占用；大文件直接流式传输。

## 快速开始

运行环境：Node.js 22.12+、npm。

```sh
npm ci
npm run dev
```

本地访问示例：

```text
http://127.0.0.1:8787/octocat/Hello-World
http://127.0.0.1:8787/__ghproxy/ghuc/octocat/Hello-World/master/README
```

健康检查端点为 `/__ghproxy/health`。

## 部署

Wrangler 使用 Cloudflare OAuth 登录，也支持通过环境变量配置 API Token。OAuth 登录命令：

```sh
npx wrangler login
```

### workers.dev

```sh
npm run deploy
```

默认使用 [wrangler.jsonc](wrangler.jsonc)，采用单域路径路由。

### 自定义域名

以 `example.com` 为例：

```sh
npm run configure -- example.com
npx wrangler deploy --config wrangler.domains.jsonc --dry-run
npx wrangler deploy --config wrangler.domains.jsonc
```

配置生成器创建 `wrangler.domains.jsonc`，将下表中的全部子域名绑定到同一个 Worker，并关闭 `workers.dev` 与预览 URL。域名必须已作为 active Zone 接入 Cloudflare；部署前应确认目标子域名未被其他服务占用。

生成的配置默认不纳入版本控制。若已有不同内容，生成器会拒绝覆盖；`--force` 可覆盖本地生成文件。更换部署域名无需修改业务代码。

## 上游映射

多子域模式使用 `<前缀>.example.com`；单域模式保留主站路径，其余上游使用 `/__ghproxy/<前缀>/原路径`。

| 前缀 | 上游 |
| --- | --- |
| `gh` | `github.com` |
| `ghuc` | `raw.githubusercontent.com` |
| `ghassets` | `github.githubassets.com` |
| `avatars` | `avatars.githubusercontent.com` |
| `codeload` | `codeload.github.com` |
| `objects` | `objects.githubusercontent.com` |
| `release-assets` | `release-assets.githubusercontent.com` |
| `api` | `api.github.com` |
| `media` | `media.githubusercontent.com` |
| `camo` | `camo.githubusercontent.com` |
| `user-images` | `user-images.githubusercontent.com` |
| `private-images` | `private-user-images.githubusercontent.com` |

映射定义位于 [src/upstreams.json](src/upstreams.json)。`ROUTING_MODE=auto` 根据请求 hostname 选择路由模式并推导基域，不使用转发头指定上游。未登记的外部链接保留原地址；不支持任意 URL 代理。

## 配置

配置项位于 Wrangler 配置文件的 `vars` 中。通用配置更新后，需要重新生成自定义域名配置，或直接更新实际用于部署的文件。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ROUTING_MODE` | `auto` | `auto`、`subdomain` 或 `path` |
| `CACHE_TTL` | `300` | 缓存 TTL 上限，单位秒，范围 0–86400；0 禁止写入缓存 |
| `CACHE_MAX_BYTES` | `262144` | 单响应缓存捕获上限，单位字节，最大 1048576；0 禁用缓存 |
| `SHOW_NOTICE` | `true` | 是否显示独立只读代理声明 |

缓存仅面向符合条件的匿名 GET：响应必须有明确的新鲜度，且不包含会话状态或禁止缓存的指令。携带 Cookie、认证信息、签名参数、Range 或条件请求的请求不进入应用缓存。页面与会话响应使用 `private, no-store`。

`X-GHProxy-Cache` 返回 `HIT`、`MISS` 或 `BYPASS`。`MISS` 表示尝试捕获响应，不保证最终写入；超过大小限制或传输中断时放弃缓存。Cache API 的缓存以数据中心为单位，不自动跨区域复制。

## 兼容性与边界

- **访问范围**：登录、注册、OAuth 和账户入口返回 `403` 与固定的 `Unavailable in this build` 页面。支持 GET、HEAD、OPTIONS，以及用于 Git clone/fetch 的 `git-upload-pack` POST；其他 POST、Git push、LFS batch 和 WebSocket 不支持。
- **内容处理**：改写网页、CSS、JS 和页面 JSON 中的已知 URL；raw 文件、图片、附件、压缩包和 Git 协议数据保持原始内容。
- **Cookie 与来源**：Cookie 收窄为 host-only，保留安全属性，必要时为 `SameSite=None` 补充 `Secure`。已知代理来源反向映射为上游来源，不将外部 Origin 伪装成可信来源。代理不提供身份匿名化；父域共享 Cookie 和不透明会话仍需隔离。
- **浏览器校验**：保留并映射 CSP；移除会因资源改写而失效的 SRI。内联脚本 CSP 哈希不会重新计算，严格依赖这些机制的页面可能需要额外适配。
- **路由兼容性**：生产环境推荐多子域模式。单域路径模式不能完整保留跨 Origin 隔离；动态拼接 URL、复杂转义及部分前端交互不保证兼容。

本项目与 GitHub 无隶属关系。上游访问限制、API 配额和 Workers 平台限制仍然适用。

## 开发与测试

```sh
# 类型检查、单元测试、原生 Workers 运行时测试和构建检查
npm run check

# 可选：通过本地 Worker 验证真实 GitHub 公开资源
npm run test:live
```

常规测试使用本地测试数据，不访问 GitHub；`test:live` 会发起外部请求。核心实现分别位于 [路由](src/routing.ts)、[流式改写](src/rewrite.ts)、[响应处理](src/index.ts) 和 [缓存](src/cache.ts)。
