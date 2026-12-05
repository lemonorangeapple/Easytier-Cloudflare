# Easytier-Cloudflare

在 Cloudflare Workers + Durable Objects 上运行的 [EasyTier](https://github.com/EasyTier/EasyTier) 公共中继（**只做控制面**）。

这个中继只帮节点**互相发现、交换打洞信令**，**不转发任何用户流量**。节点之间的数据必须走 P2P 直连。

> AI 搓的小项目。协议按 EasyTier 2.7.1 源码移植。已在 Workers 本地运行时（`wrangler dev` / `wrangler pages dev`）上用官方 `easytier-core` 2.7.1 做过冒烟测试：多个节点经中继互相发现并建立 P2P 直连，错误密钥会被拒绝。还没有在线上 Cloudflare 环境长期运行过。

## 它做什么

```
 easytier-core A ──wss──┐                        ┌──wss── easytier-core B
                        ▼                        ▼
                ┌──────────────────────────────────────┐
                │ Worker → Durable Object（单网络）       │
                │  · 握手：以公共服务器身份应答 (fg-<网络名>) │
                │  · OSPF 路由同步：互相告知对方的存在      │
                │  · 转发控制包：RPC / 打洞信令             │
                │  · 丢弃数据包：Data / KCP / QUIC         │
                └──────────────────────────────────────┘
 A ◀═════════════════ P2P 直连（UDP/TCP 打洞） ═════════════════▶ B
```

| 功能 | 状态 |
|---|---|
| WebSocket（`ws://` / `wss://`）接入 | ✅ |
| 普通握手；按网络密钥摘要校验节点 | ✅ |
| Ping/Pong 保活 | ✅ |
| `OspfRouteRpc.SyncRouteInfo` 路由同步（作为 public server，并声明 `avoid_relay_data`） | ✅ |
| 转发节点之间的控制包（RPC、打洞协调、relay handshake） | ✅（每个连接有速率上限） |
| 转发用户数据（`Data` / `KcpSrc/Dst` / `QuicSrc/Dst` / `ForeignNetworkPacket`） | ❌ 一律丢弃 |
| 同时服务多个网络 | ❌ 只服务一个网络 |
| Secure Mode（Noise 握手） | ❌ 握手时直接拒绝 |
| TCP / UDP / QUIC / WireGuard 监听 | ❌ Workers 只接收 HTTP/WebSocket |

和官方公共服务器（foreign network 模式）一样，中继**不需要知道网络密钥**：
- 节点之间的 RPC 用网络密钥加密，中继原样转发。
- 节点发给中继的路由同步 RPC 本来就不加密（上游对 public server 的处理也是这样）。
- 节点的 `RoutePeerInfo` 以原始 protobuf 字节保存和转发，中继不认识的新字段也能原样带过去。

## 部署

需要 Node.js 22+ 和一个 Cloudflare 账号。免费套餐就能用 SQLite 版 Durable Object。

```sh
npm install
npx wrangler login
```

编辑 `wrangler.jsonc` 里的 `vars`：

| 变量 | 说明 |
|---|---|
| `NETWORK_NAME` | **必填**。要服务的 EasyTier 网络名（即 `--network-name`） |
| `NETWORK_SECRET_DIGEST` | 可选（推荐）。只放行密钥正确的节点。在本地运行 `npm run digest -- <网络名> <网络密钥>` 生成，Cloudflare 上不保存明文密钥 |
| `NETWORK_SECRET` | 可选，`NETWORK_SECRET_DIGEST` 的替代：直接填明文密钥（`npx wrangler secret put NETWORK_SECRET`） |
| `RELAY_HOSTNAME` | 可选。在 `easytier-cli peer` 中显示的名字 |
| `MAX_CONNECTIONS` | 最大 WebSocket 连接数，默认 64 |
| `CONTROL_BYTES_PER_SECOND` | 每个连接可转发的控制流量上限，默认 64 KiB/s |
| `WS_PATH` | 可选。只在这个路径上接受 WebSocket，例如 `/et` |
| `STATUS_TOKEN` | 可选，用 `wrangler secret put` 设置。设置后可以用 `GET /status`（Bearer 鉴权）查看节点列表 |

如果两个摘要变量都不设，同名网络的任何节点都可以接入。

部署：

```sh
npm run deploy
```

`*.workers.dev` 在中国大陆基本无法访问，建议在 Cloudflare 控制台给 Worker 绑定自己的域名（Custom Domain）。

### 用 Cloudflare Pages 接入（可选）

Pages 不能自己定义 Durable Object，所以**上面的 Worker 仍然要部署**，它负责承载中继。Pages 项目（`pages/` 目录）只是一个入口：
- `pages/functions/[[path]].ts` 把 WebSocket 升级、`/health`、`/status` 交给 Worker 里的 Durable Object（通过 `script_name` 绑定）；
- 其他请求返回 `pages/public/` 里的说明页。

```sh
npm run deploy          # 1. 先部署 Worker（中继本体，变量都配在这里）
npm run pages:deploy    # 2. 再部署 Pages 项目；第一次运行会提示创建项目 easytier-relay-pages
```

- 网络名、密钥摘要、`STATUS_TOKEN` 等变量都配在 **Worker** 上（`wrangler.jsonc` / `wrangler secret put`）。Pages 上只有 `WS_PATH`，在 `pages/wrangler.jsonc` 里设置。
- 如果改了 Worker 的名字，要同步修改 `pages/wrangler.jsonc` 里的 `script_name`。
- `*.pages.dev` 在中国大陆同样可能无法访问，建议给 Pages 项目绑定自定义域名。之后客户端用 `-p wss://<Pages 域名>/` 连接。
- 两种入口连的是同一个 Durable Object，可以同时使用。

## 客户端使用

```sh
easytier-core \
  --network-name my-network --network-secret 'your-secret' \
  -p wss://relay.example.com/          # 设置了 WS_PATH 时带上路径
```

- 所有节点都连到同一个中继。它们会出现在彼此的路由表里，并自动尝试 P2P 打洞。
- **不要**开启 `--disable-p2p`，也不要开 Secure Mode。
- 因为中继不转发数据，如果两个节点打洞失败（例如两端都是对称 NAT 且无法穿透），它们之间就没法通信。这种情况可以再加一个能转发数据的普通 EasyTier 节点（VPS），或者让其中一个节点开放公网监听端口。
- 节点的 STUN / NAT 探测仍然使用 EasyTier 自带的公共 STUN 服务器，中继不参与。

检查运行状态：

```sh
curl https://relay.example.com/health
curl -H "Authorization: Bearer $STATUS_TOKEN" https://relay.example.com/status
```

## 实现说明

```
src/
  index.ts        Worker 入口 + Durable Object（WebSocket Hibernation API、alarm 定时器、身份持久化）
  entry.ts        Worker 与 Pages Function 共用的请求路由
  relay.ts        与传输层无关的中继核心：握手、Ping、RPC 分发、控制包转发、丢弃数据包
  route.ts        OSPF 路由同步状态机（会话、版本号、initiator 选举、过期清理、可达性/下一跳）
  rpc.ts          RPC 分片与合并
  packet.ts       16 字节 PeerManagerHeader
  digest.ts       网络密钥摘要（SipHash-1-3，与 Rust DefaultHasher 一致）
  proto/          最小 protobuf 编解码
pages/            Cloudflare Pages 入口（Function + 静态说明页）
scripts/          密钥摘要工具、本地 Pages 开发启动脚本
test/             单元测试 + 模拟客户端集成测试 + 可选的真实 WebSocket 端到端测试
```

- 整个网络由**一个** Durable Object 承载，它的位置在第一次创建时决定。
- 使用 WebSocket Hibernation：对象被回收后内存状态会丢失，但连接还在，每个连接的 attachment 里存着 peer id。对象下次被唤醒时会重建连接表。节点发现会话 ID 变化后，会把路由信息完整重发一遍。中继自己的 peer id 存在 Durable Object 存储里；版本号基于时间戳，重启后仍然单调递增。
- 每个连接的控制包转发都有令牌桶限速，防止有人把数据藏在 RPC 里借道中继。

## 开发与测试

```sh
npm test              # 单元测试 + 模拟客户端集成测试
npm run typecheck
cp .dev.vars.example .dev.vars && npm run dev    # 本地 workerd 运行时

# 本地调试 Pages 入口：先在另一个终端运行 npm run dev，再运行
npm run pages:dev     # 监听 8788，请求转发到 8787 上的 Worker

# 用真实 easytier-core 连本地中继时要加 --bind-device false，
# 否则它会把套接字绑定到物理网卡，连不上 127.0.0.1
easytier-core --network-name office --network-secret hunter2 --no-tun --bind-device false -p ws://127.0.0.1:8787/

# 对本地或线上中继跑端到端测试（真实 WebSocket）
RELAY_URL=ws://127.0.0.1:8787/ RELAY_NETWORK=my-network RELAY_SECRET=xxx npx vitest run test/e2e.test.ts
```

## 注意事项

- **服务条款**：这个中继只转发少量控制流量，远小于转发 VPN 数据的方案。但是否符合 Cloudflare 条款，请自行评估。
- **费用**：每个连接每隔几秒到 32 秒会有一次 ping，每 10 秒左右有一次路由同步；中继每 5 秒还会跑一次 alarm。小规模网络在免费额度内应该够用，具体请以 Cloudflare 当前定价为准。
- **协议兼容性**：协议是按 EasyTier 2.7.1 源码移植的。上游改动握手、RPC 或路由同步格式时，这里需要跟着更新。
- 上游仓库的 `easytier-js/cloudflare` 有一个官方实验性实现。它把完整的 EasyTier 内核编译成 WASM 跑在 Durable Object 里，作为网络成员运行：需要网络密钥，也会转发数据。和本项目是不同的取舍。

## License

[LGPL-3.0](LICENSE)，与上游 EasyTier 保持一致（本项目的协议逻辑移植自 EasyTier 源码）。
