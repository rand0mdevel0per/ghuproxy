# ghuproxy

基于 **Cloudflare Workers + Wrangler** 的独立、只读 GitHub 代理。不是 GitHub 官方服务，不提供登录、注册、OAuth 或账户操作。

- 自动从 `gh.<你的域名>` 推导其余代理子域；源码不包含部署域名。
- HTML / CSS / JS / 页面 JSON 中的已知上游 URL 使用**有限重叠窗口、增量 UTF-8 解码、背压驱动**的流式改写。
- raw、图片、附件、压缩包和 Git 协议数据不改内容，不把整个文件读进内存。
- `/login`、`/signup`、`/join`、`/session`、账户设置等入口返回固定的 **Unavailable in this build** 页面；重复斜线、大小写和编码变体也会检查。
- 匿名 Cookie、`Location`、`Origin`、`Referer`、CSP、CORS 等做对应映射；不把外部 Origin 冒充成可信来源。
- 小型公开资源通过 `caches.default` 缓存**改写后的响应**，不使用 `Response.clone()` / `tee()`。

## 快速开始

需要 Node.js **22.12+** 和 npm。

```sh
npm ci
npm run dev
```

本地默认采用单域路径路由：

```text
http://127.0.0.1:8787/octocat/Hello-World
http://127.0.0.1:8787/__ghproxy/ghuc/octocat/Hello-World/master/README
http://127.0.0.1:8787/__ghproxy/health
```

`npm run deploy` 使用通用的 `wrangler.jsonc`，部署到账号的 `workers.dev` 地址。它也使用单域路径路由。

## 部署到 razkord.top

前提：这个域名已作为有效 Zone 接入你的 Cloudflare 账号；用于 Worker 的子域不能被冲突的现有 CNAME 占用。

```sh
# 只生成本地配置，不部署、不更改 DNS。
npm run configure -- razkord.top

# 检查生成的 wrangler.domains.jsonc。
npx wrangler deploy --config wrangler.domains.jsonc --dry-run

# 登录并部署；这是会修改线上 Worker / 域名绑定的步骤。
npx wrangler login
npx wrangler deploy --config wrangler.domains.jsonc
```

Cloudflare 的 Worker Custom Domains 会处理 DNS 和证书。**每个子域必须实际绑定到同一个 Worker**；运行时自动识别域名不代表能够自动创建 DNS。配置生成器为下列 12 个域名生成精确的 Custom Domain 绑定，不使用通配符。

| 代理前缀 | 上游 |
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

例如 `ghassets.razkord.top` 代理 `github.githubassets.com`。

换域名时不需要改业务代码：

```sh
npm run configure -- another-domain.example
```

若生成文件已存在且不同，脚本会拒绝覆盖；检查旧文件后可用 `--force`。生成配置默认关闭 `workers.dev` 和预览 URL，通用配置仍可用于本地开发。`wrangler.domains.jsonc` 默认不加入版本控制；协作部署时可以自行决定是否纳入。

## 路由与可移植性

`ROUTING_MODE=auto` 的规则：

1. 请求 hostname 的第一个标签是表中的前缀，且不是 `workers.dev`：使用子域模式；其余标签就是部署基域。
2. `workers.dev`、本地地址、其他单个自定义域名：使用路径模式。
3. 路径模式中主站保留 `/owner/repo`，其他上游使用 `/__ghproxy/<前缀>/原路径`。

只根据 `request.url` 推导域名和端口，不信任 `X-Forwarded-Host`。上游必须在 `src/upstreams.json` 的精确白名单中，没有任意 URL 代理参数。未知的外部链接仍然指向原地址；新出现的 GitHub CDN 域名需要明确加入白名单并绑定域名。

**正式使用推荐多子域模式。** 路径模式适合开发和轻量预览，不是完整的多 Origin 虚拟化：

- 支持绝对 URL、协议相对 URL、JSON 的 `\/` 转义 URL、一次百分号编码 URL，以及常见 CSS 根相对 `url()` / `@import`。
- 不承诺处理所有 JS 动态拼接域名、任意 Unicode/多层转义、Service Worker 路径或模块中的特殊根相对引用。
- 多个上游在路径模式下共享浏览器 Origin；Cookie 命名空间能避免转发串站，但不能恢复浏览器原本的跨 Origin 隔离。

## 请求、Cookie 和安全边界

### 禁用认证和写操作

- 登录、注册、密码重置、OAuth、设备授权、账户设置等已知入口在回源前拦截。
- 接收 `Authorization` / `Proxy-Authorization` 或 WebSocket Upgrade 的请求会拒绝。
- 只允许 `GET`、`HEAD`、`OPTIONS`；唯一的 POST 例外是公开仓库 Git smart HTTP 的 `git-upload-pack`，用于 clone/fetch。Git push、LFS batch POST、GraphQL POST、评论、Star 等不支持。
- 常见 GitHub 登录 Cookie（例如 `user_session`）不会转发或下发；匿名 `_gh_sess`、偏好 Cookie 可以保留。不记录 Cookie、凭据或请求 URL 到应用日志。
- HTML 中已知登录表单和密码输入会移除，默认显示独立只读代理声明，并返回 `X-Robots-Tag: noindex, nofollow, noarchive`。

这能降低误导访客的可能性，**不能保证第三方反欺诈系统不会标记代理域名**。避免与会设置父域共享 Cookie 的敏感业务共用部署基域，因为请求 Cookie 不携带原始 Domain 信息，代理无法可靠区分它们的来源。这也不是严格的身份匿名化网关：不透明的会话 Cookie 无法由代理证明一定属于匿名会话，请勿手工注入官网登录 Cookie。

### Cookie 改写

- 逐条读取/追加 `Set-Cookie`，不按逗号拆分，避免破坏 `Expires`。
- 移除上游 `Domain`，收窄为**当前代理 host-only**，不会放宽成整个 `.<基域>`，防止向资源/用户内容子域泄漏主站会话。
- 保留 `HttpOnly`、`Secure`、有效的 `SameSite=Lax/Strict` 等属性。
- `SameSite=None`、`Partitioned`、`__Secure-` / `__Host-` Cookie 必要时补 `Secure`；`__Host-` 始终无 Domain 且 `Path=/`。不为 HTTP 测试环境删除安全属性。
- 单域路径模式中，次级上游 Cookie 使用独立名称和对应 Path；入站时只恢复当前上游的 Cookie。主站不会收到这些次级 Cookie。

### 请求和响应头

- `Host` 使用固定上游；已知代理 `Origin` / `Referer` 反向映射，`Sec-Fetch-Site` 根据映射后的来源调整。未知来源和 `Origin: null` 不伪装成 GitHub。
- 这保持来源头的一致性，**不是绕过或保证所有 CSRF 检查**。写接口仍然禁用。
- 跳转使用 `redirect: manual`：改写 `Location` 后让客户端发起下一跳，绝不自动携带上一跳 Cookie 跨上游跳转。
- CSP 保留并改写已知来源，通配来源展开为白名单；不整条删除 CSP。CORS 只映射已有来源，不改成任意带凭据的 `*`。
- 对确定会改写的资源移除失效的长度、编码、ETag、Digest 等表示元数据，并避免回源 304/206 对应未改写版本。原始文件保留 Range / 条件请求行为。
- 对会改写的脚本/样式链接移除失效 SRI；不改第三方资源的 integrity。**无法边流式传输边提前算出新 SRI；内联脚本 CSP 哈希也不会自动重算**，严格依赖这类机制的新页面可能需要后续适配。
- 可改写正文和小型静态资源回源请求 `Accept-Encoding: identity`；二进制大下载保留透传。即便上游使用压缩，正文读取/传输仍由 Workers 的 Fetch/Response 编码语义处理。

## 流式处理与内存

`src/rewrite.ts` 的处理流程：

1. 按最多 **16 KiB** 的字节切片增量解码 UTF-8；保留解码器状态，不截断多字节字符。
2. 保留“最长可匹配 URL token + 右边界上下文”的尾部重叠窗口；下一个块到来时再处理尾部。
3. 一次完整替换跨越安全切点时整体输出；不会重复改写或遗漏边界。UTF-16 切点也避开代理对，防止 emoji 损坏。
4. 客户端拉取时才继续读上游；客户端取消会传递给上游。不会 `await response.text()` 再发送。

正文不会按整个文件缓冲。缓存额外采用受限捕获，而不是在快缓存写入和慢客户端之间创建无界的 `clone()` 队列：

- 默认每个响应最多捕获 **256 KiB**，配置上限 **1 MiB**。
- 单个 isolate 中正在捕获/写缓存的数据有 **4 MiB** 的共享预算；超出就放弃该响应的缓存，不中断客户端。
- 到 EOF 才写缓存；过大、取消或流错误都丢弃捕获。拼接时有一次受限拷贝，4 MiB 是捕获计费预算，不是整个运行时的内存上限。
- 大下载直接流式通过，不进入这份 Cache API 缓存。流式处理不能消除 Workers 套餐的 CPU、流量、子请求等限制。

## 缓存策略

不是给响应手工伪造 `CF-Cache-Status`。代码显式使用 `caches.default`，并用 **`X-GHProxy-Cache: HIT / MISS / BYPASS`** 表示应用缓存路径。

- 只考虑 raw、静态资源、头像/图片的匿名 GET。
- Cookie、Authorization、签名/token 查询参数、Range、条件请求、客户端 no-cache 等跳过缓存。
- 响应必须是 200、没有任何原始 `Set-Cookie`、没有 `private/no-store/no-cache`，且上游明确给出正数 `max-age` / `s-maxage`。
- TTL 不超过上游剩余新鲜度，也不超过 `CACHE_TTL`。未知的 `Vary` 维度和 `Vary: *` 不缓存。
- Cache key 包含完整原始 URL（包括查询）、部署 Origin、Accept / Accept-Language / Origin 变体和缓存策略版本；没有跨域/跨用户共享 key。
- 页面、会话请求和签名链接使用 `private, no-store`。不会删掉 Set-Cookie 之后假装响应可以缓存。
- `MISS` 表示本次没有命中且尝试受限捕获，**不保证最终入缓存**；过大、断流、Cache API 错误都可能放弃。
- Cache API 是数据中心本地缓存，不是自动全球复制或 Tiered Cache。最终命中还受 Cloudflare 运行环境及平台限制影响。

## 配置

修改通用配置后，重新生成自定义域名配置，或直接修改实际用于部署的 `wrangler.domains.jsonc`。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ROUTING_MODE` | `auto` | `auto` / `subdomain` / `path` |
| `CACHE_TTL` | `300` | 上限秒数，范围 0–86400；0 不写缓存 |
| `CACHE_MAX_BYTES` | `262144` | 单响应缓存捕获上限；0 禁用缓存，最多 1048576 |
| `SHOW_NOTICE` | `true` | 页面中独立只读代理声明；`false` 关闭 |

默认关闭 Wrangler 遥测、Workers Observability 和预览 URL；若在 Cloudflare 控制台另行启用访问日志，请自行确认敏感查询参数等数据的保留策略。

## 验证

```sh
npm run typecheck
npm test
npm run test:runtime
npm run deploy:check
# 或一次运行以上四项
npm run check

# 可选：启动本地 Worker，实际访问公共 GitHub 资源，不会部署。
npm run test:live
```

普通测试不访问真实 GitHub。运行时测试启动本地 Wrangler/workerd，注入独立的假上游，验证原生 HTMLRewriter、Cookie、流、Cache API 等行为，结束时关闭进程；测试入口不属于生产构建。

Live smoke 只覆盖公开仓库 HTML、静态资源、raw、头像、下载跳转和登录拦截，**不是完整浏览器端所有交互的兼容性保证**。GitHub 仍可限流或更改前端，代理不会绕过验证码、站点风控或 API 配额。

实现参考：

- [Workers Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)
- [Workers Headers API](https://developers.cloudflare.com/workers/runtime-apis/headers/)
- [Workers Fetch API](https://developers.cloudflare.com/workers/runtime-apis/fetch/)
- [Worker Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
