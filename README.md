# Check-in Hub

多渠道自动签到面板，一键部署到 **Cloudflare Workers**。

在浏览器里管理 Sub2API / NewAPI / AgentRouter 等 API 站点，以及 NodeSeek / linux.sb / NodeLoc 等社区论坛、Obsidian Arc（Axis AI）等自建 AI 站的签到，支持签到、状态查询、用户信息、批量并发签到，以及导入导出配置。

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

---

## ✨ 功能特性

- **多渠道适配**：内置 `sub2api` / `newapi` / `agentrouter` / `nodeseek` / `linux.sb` / `nodeloc` / `onyxaxis`，可继续扩展
- **签到仪表盘**：总览按北京时间统计已启用渠道的当日签到结果，列表支持按类型筛选和排序；展开渠道可查看详情及操作。默认「最近更新」按新增、编辑、开关修改或导入时间倒序，独立于「最近运行优先」。
- **最近失败优先**：按最近一次签到失败的时间倒序，显示失败数量和北京时间。查询余额不会抹掉失败标记，已恢复、待确认和未运行的渠道不计入失败数，停用渠道仍排在最后。
- **故障提示**：区分源站或网关异常、连接故障与人机验证。HTTP 521–526 显示具体连接、超时或证书问题；单次网络超时不代表源站已宕机。
- **Turnstile 人工确认**：所有渠道共用最终结果提示，区分脚本加载失败、组件状态未确认、验证未完成和验证未通过。通过渠道卡片打开已保存的 HTTPS 站点（LIZI 直接打开签到页）手动处理。打开链接不会自动提交签到，也不会把失败标记改为成功。
- **版本对齐**：顶栏和 `/api/health` 显示构建时从 `package.json` 注入的版本
- **弹窗编辑**：新增 / 编辑渠道使用模态框，不打断列表浏览
- **并发签到**：全部签到使用 `Promise.allSettled` 并发执行
- **悬浮 Toast**：操作结果顶部悬浮提示；完整日志在侧边 Log 抽屉
- **点击跳转**：展开渠道后点击站点地址打开对应站点
- **KV 自动持久化**：渠道默认读写 Cloudflare KV（`CHECKIN_KV`）；`localStorage` 仅作离线缓存
- **访问密码**：可选 `ACCESS_PASSWORD` 保护面板与业务 API
- **凭据显隐**：访问密码和所有密码型渠道字段均默认隐藏，可独立点击「显示 / 隐藏」；支持键盘操作，关闭弹窗、切换到后台或退出登录时重新隐藏，保存账号密码时保留首尾空格
- **可选定时任务**：Cron 从 KV 读取渠道做服务端批量签到
- **导入导出**：一键导出 / 导入渠道 JSON

---

## 🖼 界面概览

| 区域 | 说明 |
|------|------|
| 签到总览 | 今日签到进度、全部签到、新增渠道 |
| 渠道列表 | 筛选、排序；展开后分组展示渠道信息、结果、开关与操作 |
| 设置 | 外观、代理池（默认折叠）、Telegram、导入 / 导出 JSON、退出登录（启用访问密码时） |
| 运行日志 | 查看完整请求与结果 |
| 访问门禁 | 启用密码后先解锁再使用 |

外观默认跟随浏览器的浅色或深色配色，并即时响应系统变化。可在「设置 → 外观」手动选择浅色或深色，偏好仅保存在当前浏览器。

---

## 🚀 快速开始

### 环境要求

- Node.js 18+
- Cloudflare 账号（部署时）
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/)（项目已作为 devDependency）

### 本地开发

```bash
git clone https://github.com/<your-username>/checkin-hub.git
cd checkin-hub
npm install
npm run dev
```

浏览器打开终端提示地址（通常是 `http://127.0.0.1:8787`）。

### 部署到 Cloudflare

```bash
npm run deploy
```

建议生产环境开启访问密码：

```bash
npx wrangler secret put ACCESS_PASSWORD
# 可选：单独的会话签名密钥
npx wrangler secret put SESSION_SECRET
```

本地开发可复制示例文件：

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars 填入密码
```

---

## 📦 已支持适配器

| 类型 | 样例站点 | 鉴权 | 签到方式 |
|------|----------|------|----------|
| `sub2api` | Sub2API 系站点（林夕 k40 / 百倍 100xlabs 等）；`jarvisai.to` 福利签到沿用相同 Bearer 令牌 | Bearer JWT | 默认 `POST /api/v1/check-in`；Jarvis 先查 `/perks/api/status`，未签到才向 `/perks/api/checkin` POST 空请求体 |
| `sub2api` | 露娜（`https://freeapi.site`）等新版「每日签到」站点 | Bearer JWT | 前四条路径 404 时回退 `POST /api/v1/user/daily-checkin`（状态用同路径 GET）；奖励与余额是 Token 数量，`claimed_now=false` 且 `reward>0` 表示今日已领 |
| `sub2api` | API福利站（`https://apixu.online`）等带独立签到服务的站点 | Bearer JWT（与主站同一个 accessToken） | 上述路径都 404 后查 `GET /checkin/api/status`，未签才 `POST /checkin/api/claim {}`（已签回 409，按今日已签到结算）；奖励/余额/连续天数来自该服务，金额是美元 |
| `sub2api` | lizi（`https://tokenrouter.cv`） | 主站 Bearer JWT，可用 Refresh Token 续期 | 先查 `/checkin/api/boot`，已签或消费未达标时不提交。浏览器签到优先使用已验证的成功节点，固定代理优先级更高。需要人工验证时请在站点完成签到。发奖后通过 `/checkin/api/me` 复查余额。面板查余额使用独立的 GitHub Actions 只读任务。 |
| `newapi` | NewAPI / OneAPI 系 | Cookie + `New-Api-User`；带图片验证码的定制站**必须**有 `session=` | `POST /api/user/checkin`（有验证码时先 `POST /api/user/checkin/captcha` 取图） |
| `agentrouter` | AgentRouter 等同系 | 用户名+密码；Cookie 辅助会话 | 先退出再登录触发签到，用新会话查询余额 |
| `nodeseek` | NodeSeek（www.nodeseek.com） | Cookie | **`gha_browser` 通道**：真浏览器过 CF 挑战后，页面内 `POST /api/attendance?random=true`（收益=鸡腿） |
| `linuxsb` | linux.sb（烧饼社区） | Cookie | **`gha_browser` 通道**：真浏览器过 CF 挑战后打开首页触发服务端自动签到；另有「抽称号」动作 |
| `nodeloc` | NodeLoc（www.nodeloc.com，Discourse） | Cookie + CSRF | `POST /checkin`（form 编码 + `X-Checkin-Nonce`） |
| `12zx` | 十二在线论坛（www.12zx.net） | 论坛登录 Cookie | 先查 `GET /api/users/me/points-tasks`，确认今天未签才向 `/api/users/me/checkin` 提交空请求体的 `POST` |
| `onyxaxis` | Obsidian Arc 系自建 AI 站（ai.onyxaxis.org 等） | 会话 Cookie（`obsidian_session`）或账密登录 | `POST /api/checkin`（body `{}`，需带同源 `Origin`）；另有「领里程碑」动作 |
| `oneimg` | OneImg / 玩图（oneimg.cc） | 邮箱密码登录，或门户会话 Bearer Token | `POST /api/backend/api/checkins {}`；`alreadyClaimed` 表示今日已领取，余额与奖励为人民币 |
| `ninek` | Ninek 中转（ninek.eu.cc） | 账号密码或网站登录令牌 | 先 `GET /api/user/check-in`，开放且未签时再向同一路径提交空请求体的 `POST` |

### 填写建议

**12ZX 论坛**

- 在 [论坛成长中心](https://www.12zx.net/account/growth) 登录，使用新版油猴脚本添加或更新「12ZX 论坛」，也可以在面板中填入论坛 Cookie 并启用。地址填 `https://www.12zx.net`。
- 原 `api.12zx.net` 中转站的登录信息不用于论坛。状态查询、登录校验和余额查询只读取成长中心，显示算力、经验与连续签到天数。
- 渠道卡片的「兑换公益代币」打开面板内弹窗，显示实时余额、比例、预计到账和最近订单。可输入数量或点击「全部兑换」（受库存/每日额度限制），在弹窗内核对确认后提交；到账不可撤销。
- 处理中、待确认的旧单独立保留，不再锁住新兑换；刷新余额与订单只读取官网，不重发旧单。新单使用当前可用余额，官网仍可能拒绝并发兑换。网络异常请先到 [官方兑换记录](https://www.12zx.net/products/exchange) 核对，勿将同一笔意图重复提交。
- 「每日签到后自动全部兑换」默认关闭，可在兑换弹窗或渠道编辑中开启。开启后，Worker/Actions HTTP 通道在签到成功（含确认当日已签到）后，按实时上限兑换全部可兑换算力，无需再次确认；查询余额/状态或仅开启开关不兑换。相同论坛账号每天使用固定自动订单号防止重复扣款，失败不循环重试、不影响签到结果；次日不因旧单而锁住新单，最终仍受官网限制。
- 手动提交使用跨标签页锁并先保留本地订单；不支持安全锁的浏览器请前往官网。不同设备之间不会共享手动订单，请勿跨设备重复提交。

**Ninek 中转**

- 地址填 `https://ninek.eu.cc/relay`。填写用户名或邮箱和密码后，令牌被拒绝（401 或空响应 403）会自动重新登录一次并复查状态。
- 也可只填网站登录令牌，使用该站 Local Storage 中的 `imageCreater_token`。请勿填写模型 API Key。
- 领取时沿用本次状态查询返回的短期签到 Cookie，不保存到渠道。待管理员复核或复核未通过时暂停领取，复核通过后可在当天重新签到。
- 「测试当前表单」可查询中转余额。「状态」可查询签到情况，两者都不会提交签到。

**JarvisAI（jarvisai.to）**

- 沿用 `sub2api` 主站的登录态。访问令牌失效时先调用 `/api/v1/auth/refresh` 续期，续期不可用时用邮箱和密码调用 `/api/v1/auth/login`。
- 如需人机验证，请在官网完成登录，再用油猴菜单「一键添加当前站点」更新同一账号的凭据。
- 签到先读取 `/perks/api/status`，今日已签时不会再次提交。未签时向 `/perks/api/checkin` 发送空请求体。
- 奖励和连续签到天数按网站实际返回值展示；余额查询仍使用原 Sub2API 接口。

**OpenMinds（openminds.one）与 JarvisAI 的专用签到**

- OpenMinds 先查 `/claim/api/status`，开放且今日未领才提交 `/claim/api/daily`。两站均由 Worker 或 GitHub Actions API 执行，不转到通用浏览器签到接口，以免误报 404 覆盖原始错误。

**OneImg（玩图）**

- 类型选择 `OneImg（玩图）`，站点地址填 `https://oneimg.cc`（不带 `/api/backend`）。
- 推荐填写邮箱和密码，自动登录并保存会话；401 时最多重新登录一次。
- 也可从站点浏览器 Application → Local Storage 的 `aipai_portal_session` 取 `token` 填入“会话 Token”。这不是 `/api-keys` 页面生成的模型调用 Key。
- Token 模式查询余额还需填写同一对象的 `id`；签到、状态查询不依赖手填用户 ID。邮箱密码登录会自动保存 ID。
- 支持 Worker / `gha_api`，尚无专用浏览器流程。签到与余额结果按人民币 `¥` 展示在消息中，不套用美元额度换算；已领取不会重复重试或降级。

**最近模型调用时间（New API / Sub2API）**

- 每个 New API / Sub2API 渠道都有独立的 **「查调用」** 按钮，随时查询最近模型调用，
  **不受自动统计开关影响**，不触发签到；会更新缓存并在卡片显示本次手动查询结果。
- 在卡片勾选「最近调用」，或在编辑窗口开启「最近调用统计」。此开关控制自动查询和签到汇报，
  每渠道独立、**默认关闭**（`options.trackUsage=true`）；关闭后不为统计自动查日志、不在签到报告中汇报，保留缓存。API 保活的必要日志检查另行控制。
- 开启后点击「余额」或完成 Worker / GHA 纯 HTTP 签到，会查询当前账号的最新调用记录。
  渠道卡片显示「最近调用：X 分钟 / 小时 / 天前」，每日签到的 TG 报告单独列出相同结果；
  「暂无记录」「同步失败」「接口不可用」也会汇报，不影响签到成功与否。
- 无需新增凭证。页面每分钟更新相对时间，新的调用需再次同步日志后才能显示。
  悬停可查看具体调用时间和同步时间；浏览器签到或签到失败未获取新记录时，报告标注「本次未同步」。
- New API 仅查询消费日志（`/api/log/self?type=2`），Sub2API 查询按时间倒序的用户调用明细
  （`/api/v1/usage`）。不把签到奖励、充值、登录或余额查询计入模型调用。
- 「暂无记录」仅指站点当前可查范围内没有记录，受日志保留策略限制；接口不可用、权限不足
  或超时会单独显示，并保留上次时间，不影响签到结论。浏览器签到回传未携带调用时间时保留原值。

**自动 API 保活（New API / Sub2API，默认关闭）**

- 编辑渠道，手动填写保活专用模型 API Key（`auth.keepaliveToken`）、模型名（`options.keepaliveModel`）、
  空闲小时数（`options.keepaliveIdleHours`，必填且大于 0，可填小数）和消息（`options.keepaliveMessage`，最多 2000 字），
  再开启「API 保活」（`options.apiKeepalive=true`）。没有默认空闲时长；模型 Key 与控制台登录凭据独立保存。
- 卡片的「测试保活」会使用**服务端已保存**的模型 API Key、模型和消息立即发起一次 completion，可能产生费用。
  测试无需开启自动保活、无需等待空闲阈值，也不依赖控制台 PAT 或日志权限；不会改变自动保活开关或签到记录。
  请先保存配置，再点击测试；按钮显示执行中与最终状态，Actions 渠道会等待回传，固定代理始终沿用原配置。
  重复提交同一请求不会再次调用；已有任务执行中或上次手动测试不足一分钟时阻止新测试。自动调度仍严格查询日志并遵守空闲阈值。
- Worker 每 5 分钟检查一次，每次最多处理一个到期渠道；多个渠道依次处理，实际执行可能晚于阈值。
  每次执行前都先读取账号最新模型调用日志；未达到空闲阈值就等待，达到后发送一次配置消息。
  首次查不到日志时先开始观察并等待完整空闲时长；日志接口失败、权限不足或不可用时不发送模型请求。
- 保活独立于「最近调用统计」开关和签到，保留原签到结果；「查调用」始终可单独使用。
  保活会更新调用时间缓存，关闭统计时仍不加入每日签到报告。保活本身不发送 TG 通知。
- 「保活接口协议」（`options.keepaliveProtocol`）支持自动、Chat Completions 和 Responses。
  自动默认请求 `/v1/chat/completions`；仅在 HTTP 400 且错误码明确为 `chat_completions_disabled`（尚未推理）时，
  改用 `/v1/responses`，之后记录该协议。也可手动选择 Responses，适用于已关闭 Chat 接口的站点（如 Chatflow）。
  默认 Chat 使用 `messages`、`max_tokens:8`、`stream:false`；Responses 使用 `input_text` 内容块、`max_output_tokens:16`、`stream:true`、`store:false`，仅显式完成或达到输出上限的终态算成功。Responses 连续 180 秒收不到字节时取消（SSE 心跳可重置空闲计时），每次保活仍有 10 分钟总上限；账号与调用日志查询仍为 15 秒。固定代理保活使用流式 curl，读到终态后立即取消连接，无自动重试。
  **可能产生模型费用**，模型须支持所选接口与参数。其他错误不会切换或立即重试，失败后冷却一小时重新查日志；
  日志失败约 5 分钟后复查，配置无效约 6 小时后复查。失败卡片可展开「原始报错（已脱敏）」查看 HTTP 状态、响应类型、请求 ID 与站点原文（JSON / HTML / 纯文本）；正文最多显示 8192 字符，超出时明确标注截断。网络失败显示原始异常信息，成功后清除旧报错；不保存成功模型输出、Key、Cookie 或输入消息。
  HTTP 200 只表示流已建立；流内错误和取消同样属于失败。SSE 失败诊断仅记录耗时、字节数、心跳数、事件数量和类型，帮助区分只有心跳、流中断与上游报错，不记录模型文本。
  实现参照 [Sub2API Responses 透传与心跳](https://github.com/Wei-Shaw/Sub2API/blob/741c287a78c0d70dbfeaed0c7d2ee7a84f962495/backend/internal/service/openai_gateway_passthrough.go)、[New API 流内错误与 PING](https://github.com/Calcium-Ion/new-api/blob/bdad0460966bd8f20c3931d6d2b04f7f602b450a/relay/helper/common.go) 和 [PI-Desktop 空闲计时](https://github.com/vastsa/PI-Desktop/blob/a56209864bc8ac68f40c17162aa84dd3176a3e08/packages/agent-runtime/src/provider-retry.ts)。
- 「保活思考强度」（`options.keepaliveReasoningEffort`）可选默认、`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。
  默认不发送该参数，沿用模型默认行为；`none` 显式请求关闭。各模型和网关支持的档位不同，不支持时会保留原始错误，不自动降低档位或重试。
  Responses 映射为 `reasoning.effort`，Chat 映射为 `reasoning_effort`。
  「保活输出 Token 上限」（`options.keepaliveMaxOutputTokens`）可选填 16–32768 的整数，**包含思考与可见输出**；开启思考时建议先设 1024，并按模型要求调整，可能增加费用。
  留空仍保留原有 Chat 8 / Responses 16 的预算，可能在思考结束前就达到上限；不会因新增设置自动增加已有渠道费用。
  Chat 自定义预算或选择思考档位时使用 `max_completion_tokens`，Responses 使用 `max_output_tokens`。无效设置在请求前拦截；手动测试和自动保活使用同一份已保存配置。
- Worker 渠道直接执行；选择 Actions 或配置固定代理的渠道通过 GHA 纯 HTTP 执行，固定代理失败不会直连。
  GHA 事件仅携带任务标识，凭据通过 `CRON_SECRET` 鉴权领取；回写校验任务与当前配置，artifact 不保存凭据或模型内容。
- `KEEPALIVE_COORDINATOR` Durable Object 串行领取每个渠道任务，避免重叠 cron / 重跑 GHA 重复执行。
  未领取任务约 30 分钟后可重新调度，已领取但未回写的任务至少等待一小时再恢复；KV 仅保存配置和显示状态。
  部署需保留 `wrangler.toml` 中的 Durable Object binding、migration 与保活 cron；GHA 同时需要现有 GitHub 集成及 Secrets。

**Sub2API**

- 推荐：邮箱 + 密码（Worker 会登录并必要时 refresh）
- 或直接填 Access Token / Refresh Token

**Sub2API 系站点的抽奖（林夕 k40 / 百倍 100xlabs 等）**

- 站点是「免费额度 / 活动分 / 余额」三选一消耗后抽奖。卡片上点「**抽奖**」开一个**抽奖弹窗**：
  先看清今日进度、剩余次数、各类余额与本次消耗方式，再选抽几次（`1`/`3`/`5`/`全部` 快捷键，
  或手填；**留空 = 抽完今日剩余**），抽的过程中**每抽一次追加一行结果**（第几次、中了什么、
  这次花掉什么），可以随时「停止」。另有 **自动抽奖** 开关：打开后每次签到成功会顺带抽奖，
  结果随签到一起进面板日志与 TG 推送（`🎰` 一行，不会被签到文案的 90 字上限截断）
- **默认只花免费额度**（`cost_type=free`）。活动分（`activity_score`）与余额是真实资产，
  只有把渠道选项 `options.lotteryCost` 设成 `auto`（免费额度→活动分）或 `all`
  （再加余额）才会动 —— 自动任务不该悄悄花用户的钱
- 「今日已签到」这条路径**也会抽**：定时任务常在用户手动签过的日子拿到这个回话，
  而抽奖次数与签到是两回事
- 抽几次：弹窗里手填的次数优先（仍受今日剩余与硬上限约束，被卡住时日志会说明
  「填了 9 次，今日只剩 2 次 —— 按 2 次抽」）；留空与自动抽奖则按
  `options.lotteryMaxDraws`（缺省 = 抽完今日剩余）。弹窗是**每次请求只抽 1 次**的循环，
  所以每条结果都是真实到账后立刻显示、也能中途停；单次请求路径（自动抽奖）的硬上限是
  30 次（Workers 免费版单次请求子请求上限 50，签到自身还要用掉几个）。每次抽奖都带新的
  `idempotency_key` —— 重复用同一个会被服务端去重，等于白抽
- 抽奖失败**不推翻签到结论**，只追加说明；中途失败会保留已抽到的结果（奖品是真实
  到账的）。跳过时也会写清原因（活动未开启 / 窗口未开放 / 今日次数已用完 /
  额度不足（需 88，现有 N））
- 浏览器通道（`gha_browser`）走的是同一套口径：脚本在页面里用登录拿到的 Bearer
  发 `POST /api/v1/lottery`（见 `scripts/browser-checkin.py` 的 `auto_lottery_note`）

**NewAPI**

- 账密站点：用户名 + 密码
- OAuth 站点：从浏览器 Application → Cookies 复制 Cookie，并填写用户 ID
- **带图片验证码的定制站（如 jianzhile.vip）**：必须填 Cookie（含 `session=`），
  且**不能只填访问令牌**。这类站的签到接口只认浏览器会话，带访问令牌会回
  「请打开网站后再签到」；而状态查询两种凭证都认，所以「状态查得到、签到报请打开
  网站」正是这道闸门的特征，不是令牌过期。签到由浏览器通道取图 + OCR + 带
  `captcha_id` 提交完成，答错自动换一张重试（见下文）
- **新版（如 freeapi.tingfengai.art，v1.3.419）**：控制台接口使用短期 Bearer
  `access_token`（抓包中的有效期约 **900 秒**）。续期是携带登录 Cookie 的空体
  `POST /api/user/auth/refresh`；`X-Auth-Session` / `session.sid` 只是可选的会话
  校验标识，**不能替代 Cookie，也不能独立用于续期**。
  1. 推荐在已登录的站点 F12 → Application → Cookies 复制**完整登录 Cookie**
     填入渠道的 Cookie 栏，包含 HttpOnly 项；`new_api_has_session=1` 只是标记，
     单独复制它无效。不要用 `document.cookie`，它看不到 HttpOnly 登录凭证。
  2. 访问令牌可填刷新响应里的最新 `data.access_token`，不是模型调用用的 `sk-` API Key。
     JWT 会自动读取 `exp`，未过期时直接查询；过期后用 Cookie 续期。
  3. 会话 ID 是可选校验项。续期成功后，新 Cookie、令牌、过期时间和会话 ID 一起回写。
  当前 HAR 的 Cookie / Authorization 请求头已被省略，**不能据此认为请求不需要认证**；
  响应虽含短期令牌，也不能还原用于长期续期的登录 Cookie。
  回归：`npm run test:newapi`（覆盖 Cookie 续期、令牌直用、回写与旧站兼容）。
- **甘霖等 IP 地址站点**：若 Worker 续期返回 `HTTP 403`，正文为 `error code: 1003`，
  这是 Cloudflare 的直接 IP 访问限制。改用站点提供的域名，或将执行通道选为
  `GitHub Actions · 纯 HTTP（gha_api）`；此类失败允许自动降级到 GHA，不应按缺少登录参数处理。
  若直连站点返回 `401 / AUTH_UNAUTHORIZED`，则需重新登录该站，更新 Cookie 栏的
  `new_api_refresh=...`；复制请求头 `Cookie` 中的名称和值，不要附带响应头 `Set-Cookie`
  的 `Path`、`Expires`、`Max-Age`、`HttpOnly`、`SameSite` 属性。会话 ID 与用户 ID 无法修复失效的刷新 Cookie。
  新版刷新密钥每次续期都会轮换，浏览器和 Worker 继续共用同一会话可能重放旧密钥并触发撤销；
  `AUTH_UNAUTHORIZED` 本身不能区分自然过期、退出登录或重放撤销，建议使用专用会话。
  也可使用个人设置生成的**管理访问令牌（PAT）**：填入「访问令牌」字段，勿填到保活模型 Key 栏。
  核对的新版上游权限为：账号查询 `profile:read`，签到状态 `wallet:read`，签到 `wallet:write`，
  模型调用日志 `usage:read`。PAT 在有效期内可独立 Bearer 认证这些接口，无需刷新 Cookie；
  其自身过期或被撤销后需更换，不能用于 `/api/user/auth/refresh`。仅余额查询成功不证明签到权限。
  甘霖公开前端已确认使用新版会话机制并提供访问令牌名称/过期时间设置；具体权限限制仍以该部署响应为准。
  源码依据见 [AUTH-SOURCES.md](userscripts/AUTH-SOURCES.md)。
- **FreeGG（freegg.app，每日补贴）**：HAR 显示 `checkin_enabled:false`，但访问
  `GET /api/user/self` 后余额增加，且当天日志写入 `Daily allowance ＄20.000000`。
  因此仍选 `newapi` 类型，Base URL 填 `https://freegg.app`，项目会自动使用
  **用户信息查询 → 当日补贴日志确认**，不会调用标准 `/api/user/checkin`。
  金额从真实日志读取，不固定为 $20；没找到当天记录时不会误报“签到成功”。
  认证仍用上面的 Cookie 续期体系：需要 FreeGG 当前有效的 `new_api_refresh`，
  不能混用听风 Cookie。若已填 Cookie 仍刷新 401，应从当前已登录的 FreeGG
  重新复制整站 Cookie，并清空旧会话 ID 后重试；自动补贴机制不同并不会绕过认证。

**AgentRouter**

- 用户名 + 密码（会先清理脏 session）
- Cookie 可辅助会话；建议填写 `New-Api-User`。签到需要账密重新登录，单独查询用户信息不触发奖励。
- 登录失败区分 WAF/人机验证、非 JSON 响应、限流、上游异常和凭证拒绝；兼容 `message` / `msg` / `error`。
  诊断字段只保留 HTTP 状态、响应类型和已识别的拦截特征，不保存原始 HTML、Cookie 或令牌。
- 临时登录失败使用下面的全局错误分类和延后补试机制。

**公共错误分类与延后补试**

- `src/checkin-errors.js` 提供响应解析、错误分类、凭证脱敏和诊断字段白名单。
  区分网络/超时、WAF/人机验证、限流、上游异常、非 JSON/空响应、凭证拒绝、
  接口不存在、业务拒绝、Worker 请求预算和执行异常；HTTP 200 本身不代表业务成功。
- 所有 JS 适配器经公共执行入口返回的失败结果都会补充 `diagnostic`，保留原有业务结论和重试策略。
  AgentRouter、Sub2API 的登录失败已直接复用分类器；Sub2API 刷新失败也复用，
  同时保留“刷新 token → 账密登录”的恢复链，最终失败记录最后一次恢复失败的分类。
- `src/deferred-retry.js` 不依赖渠道类型或账密登录方式。适配器确认可以延后再试时，
  返回有效的 `diagnostic`，并明确设置 `retryable: true`、`deferRetry: true`。
  默认走 `worker`、没有固定代理的渠道收到这类最终 GHA 失败后，才会持久化补试任务。
  新适配器接入时应先完成自身凭证恢复和必要的签到状态确认，并限制请求超时；
  不确定之前的 POST 是否成功时，不能仅凭状态码要求再次签到。
- 依次等待 15、30、60 分钟，最多补试 3 次；每 15 分钟的独立 cron 检查到期任务，
  每轮最多执行 2 个渠道，因此实际执行时间可能稍晚于到期时间。
  补试通道每渠道最多 8 次网络请求、单次请求最多 15 秒，避免扩展到更多适配器后再次耗尽 Worker 请求预算。
  重复回传不会重置次数或推迟任务；补试按渠道执行，不会重新签到健康渠道。
  手动成功、停用、切换执行通道或固定代理后停止旧任务；当天成功不被旧失败覆盖。
  补试结果仅回写允许的凭证字段，并按各渠道额度单位更新余额。所有补试均在北京时间当天内结束。
- 密码错误、接口不存在、业务拒绝等永久失败不进入补试；`needsBrowser` 继续走浏览器降级链。
  未明确声明延后补试的旧适配器只获得诊断信息，不会因此自动开启长期重试。
  生效需要重新部署 Worker（包含独立 cron），并把执行脚本同步到 GitHub。
  回归：`npm run test:errors`（全部离线，不访问真实签到接口）。

**Obsidian Arc（Axis AI / ai.onyxaxis.org 等自建站）**

- 站点是自建 AI 站（开源实现 [ObsidianArc](https://github.com/OnyxAxisOwO/ObsidianArc)），
  签到只认**服务端会话 Cookie**（默认名 `obsidian_session`），没有 API 令牌能签到
- 推荐填「用户名 / 邮箱 + 密码」：Worker 侧直接 `POST /api/auth/login` 换会话 Cookie，
  换到的 Cookie 会自动写回渠道，不必手抄
- 或手抄 Cookie：浏览器登录后 F12 → Application → Cookies 复制 `obsidian_session`
- 账号开了**二次验证**、或站点把登录接口挂上 Turnstile 时自动登录走不通（脚本不代填
  6 位动态码），这时改用 Cookie 方式即可 —— 签到接口本身不挂人机验证
- **里程碑奖励（如连续 5 天的「签到重置卡」）**：卡片上有 **「领里程碑」** 按钮，一键领取
  当前所有已达成的里程碑；没达成时会显示进度（如「签到重置卡 1/5」），不会报红
- 想让每日签到**顺带领**（连续天数刚涨上去，正是最容易忘的时刻）：渠道里加一条
  `options.autoClaim = true`（默认 false，与 linux.sb 的 `autoGacha` 同规矩）；
  领取失败不会推翻签到结论，只在日志里追加说明

**NodeSeek / linux.sb / NodeLoc（社区论坛）**

- 三站都**只认浏览器 Cookie**，没有账密登录，也没有 API 令牌
- 复制方式：浏览器登录后 F12 → Application → Cookies → 复制整站 Cookie
  （NodeLoc 至少要含 `_t`；被 Cloudflare 挑战过的话把 `cf_clearance` 也带上）
- **NodeSeek / linux.sb 必须把「签到通道」设成 `gha_browser`（浏览器通道）**。这两站全站
  挂在 Cloudflare 后面，而 `cf_clearance` 与签发它的出口 IP 绑定 —— 2026-10-13 实测
  Worker 出口（NodeSeek 302、linux.sb 403 拦截页）与 `gha_api` 的 Azure 出口
  （两站都是 403 Just a moment）都过不去，`cf_clearance` 拷进渠道也照样失效。
  浏览器通道用真浏览器（Camoufox）过挑战，再在**页面上下文里**发签到请求：
  CF 放行 cookie 与站点自己的签名头（NodeSeek 的 `refract-*` 由 sw.js 生成）都是现成的
- **NodeSeek**：签到单位是「鸡腿」不是美元，面板按积分展示，不会折算成金额。
  **签到走两段**：① 快路径 —— `cloudscraper`（自动解 Cloudflare JS 挑战，参考
  [xinycai/nodeseek_signin](https://github.com/xinycai/nodeseek_signin)）直接
  `POST /api/attendance?random=false`，秒级完成、不开浏览器（2026-10-14 线上实测命中）；
  ② 快路径解不了挑战时退回真浏览器流程（Camoufox + 代理池）。
  **凭证两种填法**：① 只填 Cookie（F12 → Application → Cookies 复制整站，推荐 —— 快路径
  就靠它）；②「论坛用户名 + 密码」—— 浏览器通道会打开站点登录页用账密登录，换到的会话
  Cookie **自动写回渠道**，之后直接复用，不用手抄。会话失效时接口会回 `USER NOT FOUND`、
  页面签到入口写成「登录后签到」，面板会照实报出来并提示补凭证。
  已签到的判据有三条，按可靠性：页面状态行「今日签到获得鸡腿 N 个」> 当日排行榜按用户名命中
  > 接口回话（重复签到站点是配 **HTTP 500** +「今天已完成签到，请勿重复操作」发的）
  登录页实测是 **`/signIn.html`**（`/login` 不存在），账号/密码框由前端 JS 后渲染，
  所以脚本会等它出现再填；页面上挂着 **Cloudflare Turnstile** —— 机房直连出口 45s 拿不到
  token，**住宅代理 7s 就拿到**（2026-10-13 实测），所以这个渠道建议保留代理池。
  登录成功的判据是「会话值变了 / 已离开登录页」（只查「有没有 session」会被渠道里那份旧
  Cookie 骗过）；输入用**真实按键**（直接设 value 时站点前端会当成没填，根本不发登录请求）。
  登录接口是 `POST /api/account/signIn`，回话会原样透到面板上。**注意账号维度的每日限流**：
  失败几次后站点回 `RATE_LIMITED`「该账户操作过于频繁，请明天再尝试密码登录，或者改用邮箱
  验证登录」—— 遇到它当天别再试（脚本会自动停下并说明），否则只会把额度耗得更久；
  被限流时改用 Cookie 方式即可
- **linux.sb**：签到是**自动的** —— 打开任意页面时服务端顺手完成，提示写进页面的
  `window.__pageFlash`。浏览器通道打开首页即可：有「已帮您完成自动签到」= 刚签上；
  没有 flash 时再去 `/daily_checkin` 看「今天已签到」这类**相对日期**措辞
  （站点不写具体日期，所以判据是那个词组，面板会把原文片段一并显示，便于核对）。
  渠道的 `options.autoGacha` 填 `true` 时，浏览器通道会在签到后顺手抽**免费那一发**：
  今日免费抽已用完（按钮变成「抽一次 (10 积分)」）时**直接跳过**，绝不替用户花积分。
  面板上另有 **抽称号** 按钮供手动使用
- **NodeLoc（Discourse）**：会自动用 Cookie 换 `/session/csrf.json` 的会话级 CSRF token，
  通常不用手填；`CSRF Token` 字段只在自动获取失败时用。注意请求体是表单编码
  （`nonce=…&timestamp=…`），不是 JSON。本站走 worker 直连即可（实测没被拦）

---

## 🧭 使用方式

1. 打开面板（若启用密码则先解锁）
2. 点击 **新增渠道**，选择类型并填写 Base URL 与凭证
3. 保存后在卡片上执行 **签到 / 状态 / 用户 / 登录校验**
4. 或点击 **全部签到**（并发）
5. 需要完整结果时点 **Log**

### 油猴一键添加

安装 [CheckinHub 油猴脚本](userscripts/checkin-hub.user.js)，在油猴菜单 **配置签到站点（持久保存）** 中填写面板地址和访问密码。配置保存在油猴扩展中，刷新页面、切换站点或重启浏览器后仍可使用。

脚本每次打开或刷新网页都默认关闭。直接点击油猴菜单 **一键添加当前站点** 或 **检查 / 编辑后添加**，即可临时开启本页并执行，无需先启用；可通过 **关闭本页功能** 立即关闭。开启状态不持久保存，但 CheckinHub 地址和密码继续保留。支持同站多账号：同账号更新凭据，不同账号新增，无法判断时弹窗选择。服务端需已绑定 `CHECKIN_KV`；通用录制渠道需要后端 **v1.1.21+**。详见 [安装与使用说明](userscripts/README.md)。

自建站可选择 **录制本站签到（自动携带凭据）**，在本站打开签到页并手动签到一次，再选择 **一键添加当前站点**。脚本自动携带观测到的 token、Cookie（权限允许时含 HttpOnly）、CSRF/session 和请求模板，无需再去开发者工具找凭据；只重放已录制的同源接口，不探测未知写请求。

> 绑定 KV 后，渠道及其凭据会同步保存到你的 CheckinHub；油猴脚本的面板地址和访问密码保存在油猴扩展中。添加渠道本身不会立即触发签到，后续可由面板操作或已配置的定时任务执行。

---

## 🔌 HTTP API

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/` | 前端面板 |
| `GET` | `/api/health` | 健康检查（公开） |
| `GET` | `/api/auth/status` | 是否启用密码 / 是否已登录（公开） |
| `POST` | `/api/auth/login` | 访问密码登录 |
| `POST` | `/api/auth/logout` | 退出 |
| `GET` | `/api/adapters` | 适配器列表与表单字段 |
| `POST` | `/api/checkin` | 单渠道动作：`login` / `me` / `status` / `checkin` / `refresh` |
| `POST` | `/api/batch` | 多渠道批量动作 |
| `POST` | `/api/cron/run` | 定时任务入口（校验 `CRON_SECRET`） |

### 单渠道示例

```bash
curl -X POST https://<your-worker>/api/checkin \
  -H "Content-Type: application/json" \
  -H "X-Access-Password: your-password" \
  -d '{
    "action": "checkin",
    "channel": {
      "type": "sub2api",
      "baseUrl": "https://example.com",
      "auth": {
        "email": "you@example.com",
        "password": "secret"
      },
      "options": { "timezone": "Asia/Shanghai" }
    }
  }'
```

---

## 💾 持久化（Cloudflare KV）

`wrangler.toml` 已绑定 `CHECKIN_KV`。打开面板后：

1. **优先从 KV 加载**渠道列表  
2. 若 KV 为空而本地 `localStorage` 有数据 → **自动上传一次**  
3. 保存 / 删除 / 签到写回 token / 导入等变更 → **自动同步到 KV**（防抖约 450ms）

| Key | 内容 |
|-----|------|
| `channels` | 渠道 JSON 数组（含 auth、lastResult） |
| `last_run` | 最近一次 cron 结果 |

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/kv/status` | 是否绑定、条数、`last_run` |
| `GET` | `/api/kv/channels` | 读取全部渠道 |
| `PUT`/`POST` | `/api/kv/channels` | `{ "channels": [...] }` 全量覆盖 |
| `DELETE` | `/api/kv/channels` | 清空 |

`GET /api/health` 含 `kvBound`。生产请用真实 namespace id；本地 `wrangler dev` 用 `preview_id`。

---

## ⏰ 定时签到（可选）

1. 确保 `CHECKIN_KV` 已绑定（UI 保存渠道会自动写入 KV）  
2. 设置 `CRON_SECRET`，解开 `wrangler.toml` 里 cron 注释后 deploy  
3. 也可手动：

```bash
curl -X POST https://<your-worker>/api/cron/run \
  -H "X-Cron-Secret: your-secret"
```

### 降级与 token 过期自愈

渠道签到按 `worker → gha_api / gha_browser` 降级，token 过期优先在本地自愈：

- 定时任务在配置了 GitHub Actions 时，每个 Worker 批次共用最多约 `32` 次渠道请求预算，
  为 GHA 分发、KV 回写和 Telegram 报告预留子请求额度。达到预算后，该批剩余渠道会合并到一次
  `gha_api` 分发，浏览器所需渠道仍由 Actions 的后续兜底流程处理。
- 每日任务首轮最多执行 `4` 个 Worker 渠道；其余渠道保存为当日队列，每分钟最多执行一批并
  发送单独报告。每批有独立请求预算，最多处理 `4` 个渠道。
  Actions 配置的渠道仍在每日首轮分发。账号或执行配置变化、渠道停用、当天已有更新的手动签到，
  都会使旧队列停止或跳过，避免旧结果覆盖新状态。
- 这个预算只作用于定时批次；面板手动单渠道/批量操作仍按原有执行路径运行。预算是保护阈值，
  不能替代对适配器内部登录、备用接口和抽奖请求数量的估算。

- **Worker 直连**失败后看适配器结论：sub2api 站 accessToken 过期会自动
  `refreshToken` 换新 → 不行再账密重新登录 → 用新 token 重试签到；成功就完全不降级
  （文案分别标「刷新 token 后签到」「重新登录后签到」）；
- 两条回退都拿不到 token 时，**原因会写进面板文案**（旧版只透传站点原文，
  看起来像「根本没尝试重新登录」）：
  `Token has expired（accessToken 已过期或失效；刷新失败：invalid refresh token；账密登录失败：turnstile verification failed）`；
- 若失败形态是「登录接口本身要求人机验证（Turnstile）/ WAF」，换出口无解：适配器会标
  `needsBrowser`，Worker 直接把它降级到**浏览器通道**（不再浪费一次注定失败的 gha_api 运行）；
- `gha_api` 侧同理：本次 run 没带 browser job 时，`scripts/gha-checkin.mjs` 会反向请求
  面板补触发一次浏览器通道，且只包含本批失败、可由浏览器接手的渠道，不会把常规
  `gha_browser` 渠道一起重跑。workflow 使用 `concurrency.queue: max` 保留排队任务，
  避免补跑请求替换尚未开始的常规签到任务。
- **多家人机验证同时生效**（星见雅，2026-10-15 起）是**第四种形态**，也是最容易做错的：
  站点在 `/api/status` 里把 `checkin_turnstile_check` 与 `checkin_hcaptcha_check`
  **同时**置真，服务端要求**两个 token 都非空**：

  | 提交 | 服务端回话 |
  |------|-----------|
  | 不带 token / 只带一家 | 「人机验证 token 为空」 |
  | 两家都带（即使是假的） | 「Turnstile 校验失败，请刷新重试！」← 先校验 Turnstile |

  站点前端也是把启用的 token **全部** append 到同一个 query 上：
  `POST /api/user/checkin?turnstile=<ts>&hcaptcha=<hc>`。所以浏览器通道改成
  **多厂商同时自挂**：按 `checkin_<vendor>_check` 把每一家都挂上、拿到全部 token 后
  一起提交（每家一个独立容器、token 按厂商分别收；缺哪家补哪家的 SDK，被 SPA 重渲染
  清掉就重挂）。旧实现在 hCaptcha / reCAPTCHA 之间二选一，必然漏一家，于是每次都卡在
  「token 为空」，重试多少次都没用 —— `scripts/test-human-verify.py` 把这条钉住了。

  两个易错点：① 判据只认 `checkin_<vendor>_check`，**不能**回退到全局的
  `turnstile_check` / `hcaptcha_check`（那两个是登录用的；星见雅正是
  `turnstile_check=false` 而 `checkin_turnstile_check=true`）；
  ② 声明里含 reCAPTCHA 时仍走下面的站点 UI 驱动 —— v2 的 token 与页面 origin 绑定，
  自挂会被判低分。

  Cloudflare 对机房出口常静默不签发 Turnstile 挑战，所以这个渠道建议保留住宅代理。

  **当前状态（2026-10-15）**：Turnstile 那一半已经打通（真机运行能拿到 token），
  hCaptcha 那一半卡在**浏览器侧**——`api.hcaptcha.com` / `api2.hcaptcha.com` /
  `newassets.hcaptcha.com` 在 Camoufox 里一律 `NetworkError`，而只有 SDK
  （`js.hcaptcha.com`，脚本加载不受 CORS/ORB 约束）能通。同一批出口用裸 socket 发
  **真实 HTTP 请求**（含经代理）这三个域名全是 302/200 正常，所以拦的不是出口。
  已排除：CSP（站点两页都没有）、跟踪保护名单（关掉后复测无改善，改动已回退）、
  出口 IP（直连 + 3 个住宅出口结果相同）。失败文案里会带上「页面内可达性」与
  「各出口」两段实测数据，便于下次直接看结论。星见雅渠道暂时保持停用。
- **Google reCAPTCHA v2**（星见雅等）单独处理，**不能照搬 Turnstile 的自挂组件**：
  reCAPTCHA v2 的 token 与渲染它的那个页面 origin 绑定，自挂 widget 拿到的 token 会被
  判低分。所以浏览器通道对这类站改成**驱动站点自己的 UI** —— 打开 `/console/personal`
  → 点站点自己的签到按钮 → 点 `api2/anchor` 里的勾选框 → 轮询权威状态确认，全程不接触
  token（站点前端拿到 token 后自己 `POST /api/user/checkin?recaptcha=<token>`）。
  渠道编辑弹窗里的「该站用 Google reCAPTCHA v2」可强制走这条分支，留空则自动探测。
- **站点自建的图片验证码**（jianzhile.vip，NewAPI local-0.0.29 定制版）是第三种形态，
  **既不是 Turnstile 也不是 reCAPTCHA**：站点后端自己画 5 位图形验证码，页面上不挂任何
  第三方组件，所以「自挂组件拿 token」和「点站点勾选框」两条路都走不通。2026-10-15 实测：
  - 判据：`/api/status` 的 `turnstile_check` 是 **false**，但 `/api/user/checkin` 的状态
    回话里有 `captcha_enabled: true`。适配器把状态里的这个开关带进 `status.captchaEnabled`，
    浏览器通道则用它决定要不要走验证码分支（只读查询，不消耗验证码）
  - **签到接口只认浏览器会话**：带访问令牌（`Bearer` + `New-Api-User`）一律回
    「请打开网站后再签到」，同一请求换成 session cookie 立刻返回验证码图片。而**状态查询
    两种凭证都认** —— 所以「状态查得到、签到报请打开网站」是这道闸门的特征，**不是令牌过期**，
    别去重新生成访问令牌（渠道的 Cookie 栏必须填含 `session=` 的浏览器 Cookie）
  - 流程：`POST /api/user/checkin/captcha` 取图（`captcha_id` + base64 PNG）→ 本地 OCR
    → `POST /api/user/checkin {captcha_id, captcha_answer}`。回话判据逐条实测：
    答对且未签 = `success:true`；**答对但今天已签 = 「今日已签到」**（站点先校验验证码、
    再判已签，所以这句反过来是「答案对了」的证据，不能当失败）；答错 = 「验证码错误，请重试」；
    id 过期/复用 = 「验证码已失效」
  - OCR：ddddocr 收窄到字母数字字符集，按固定网格切成 5 个字格，每格跑 3 种预处理取
    置信度最高的读数。**单轮通过率实测约 70–75%**，所以做成重试循环（默认 6 次，
    失败概率约 0.07%），答错就换一张重来；有字格读不出来时直接换图，不浪费一次提交。
    注意服务端**区分大小写**（实测：原样提交 9/12 通过，翻转大小写 0/12 通过），
    所以不能把大小写归一化
  - **会话自动刷新（主动）**：session 有有效期，过期后服务端同样回「请打开网站后再签到」。
    渠道里存了账密时，脚本进页面后先用 `session_alive()` 只读探一次会话，失效就立刻用
    `POST /api/user/login` 换一个新 session 再开始签到（该站登录接口不挂人机校验，实测可用）；
    换到的 cookie 经 `newTokens` 回传、面板写回 KV，之后直接复用，用户不必手抄。
    **续期成功但签到失败时也会回写**，所以不会每次重跑都重新登录。没存账密才提示手动更新。
  - **签到接口的请求头要求**（2026-10-15 逐条实测，浏览器通道的页内 fetch 天然满足）：

    | 头 | 要求 | 缺了会怎样 |
    |----|------|-----------|
    | `Cookie: session=…` | **必需** | 只带访问令牌 → 「请打开网站后再签到」 |
    | `New-Api-User: <用户ID>` | **必需** | 401「Unauthorized, New-Api-User header not provided」——**对有效会话也照回**，所以探测会话时必须带上它 |
    | `Origin` **或** `Referer`（指向本站） | **必需** | 「请从网站页面发起签到」；Referer 指向别的站点同样被拒 |
    | `Authorization: Bearer …` | 可选 | 与 session 并存无妨，但**不能替代** session |
    | `User-Agent` / `sec-ch-ua` / `sec-fetch-*` / `Accept-Language` | 不校验 | 带与不带结果相同（实测） |
  - 依赖：浏览器通道需要 `ddddocr opencv-python pillow numpy`（workflow 里已装）
  - 回归：`python scripts/test-captcha.py`（判据 + 版面几何，不联网、不依赖 ddddocr）

- **社区站（NodeSeek / linux.sb）也吃这条降级链**：它们走纯 HTTP 时会被 Cloudflare 拦住
  （Worker 出口 NodeSeek 302 / linux.sb 403，Azure 出口两站都是 403 挑战页），适配器会把
  这类失败标成 `needsBrowser`，于是渠道即使配的是 `worker` 也会降到 `gha_browser`；
  持续跑请直接把这两个渠道的通道设成 `gha_browser`，省掉前面两次注定失败的尝试。
  浏览器通道的流程见 `scripts/browser-checkin.py` 的 `nodeseek_browser_checkin` /
  `linuxsb_browser_checkin`（后者含「签到后自动抽称号」）。


---

## 🧩 扩展新渠道

1. 在 `src/adapters/` 新建适配器，实现：

```js
export const xxxAdapter = {
  id: "xxx",
  name: "XXX",
  description: "...",
  fields: [/* UI 字段 */],
  async login(channel) {},
  async me(channel) {},
  async status(channel) {},
  async checkin(channel) {},
};
```

2. 在 `src/adapters/index.js` 注册。

建议返回：

```js
{ ok, message, user?, status?, result?, tokens?, raw? }
```

`tokens` 会被前端写回本地渠道配置（例如刷新后的 JWT / Cookie）。

---

## 🔎 代理检测（GitHub / Worker）

面板默认选择 **GitHub · HTTPS 检测**。Worker 的 TCP 出口与 GitHub 不同，且 Worker
只能做协议握手；Worker 测不通不能直接判断代理在 GitHub 也不可用。

### 渠道代理

在「新增 / 编辑渠道 → 渠道代理」选择：

- **自动（默认）**：按渠道记住浏览器签到成功的代理节点。下次优先使用仍启用且通过目标站 TLS 校验的上次成功节点，其余尝试沿用原重试规则。失败、待确认、查余额不覆盖成功记录；后来直连成功则恢复默认顺序。仅 HTTP 模式不会因历史记录自动转浏览器。
- **代理池节点**：按备注、脱敏地址和上次检测状态选择。渠道仅保存节点 ID；重新排序、修改备注不影响绑定。停用、删除或更改节点地址或凭据后需重新选择，不回退到直连或其他节点。
- **手动填写固定代理**：保留原 `options.proxyUrl` 设置。两种固定模式都通过 GitHub Actions 执行，优先于自动记忆；不支持带认证的 SOCKS 固定浏览器代理。

结果卡片显示 Actions 最近一次签到尝试的连接方式。旧版 LIZI 节点标识和能唯一匹配池内无认证节点的旧成功回执可继续使用；不会根据失败日志推断成功节点。

### 配置与上线顺序

1. 将 `.github/workflows/proxy-test.yml`、`scripts/gha-proxy-test.mjs` 和相关源码推送到
   `GH_REPO` 的**默认分支**，启用 Actions。只在本地新增工作流不会生效。
2. Worker 配置 `GH_TOKEN`（可调用 repository_dispatch 的令牌，fine-grained PAT 需仓库
   Contents 写权限，classic PAT 需 repo 权限）、`GH_REPO=owner/repo`、`CRON_SECRET`。
3. GitHub Actions Secrets 配置 `HUB_BASE_URL`（面板的 HTTPS 根地址）、`HUB_SECRET`
   （与 Worker 的 `CRON_SECRET` 相同）。代理检测不需要 `HUB_ACCESS_PASSWORD`；现有签到
   工作流读取渠道仍需按原配置设置该密码。
4. 执行 `npm run deploy` 部署 Worker，在面板保存并启用代理，点击「测试启用代理」。

检测任务只把 `jobId` 放入 GitHub 事件。runner 使用 `X-Cron-Secret` 获取该任务的代理快照，
以最多 5 路并发请求公开的 HTTPS IP 服务，再把结果回写当前代理池。不会读取渠道凭证，
不会因检测复活已删除的代理；较旧任务也不会覆盖已写入的新检测结果。

- 支持 HTTP、HTTPS、SOCKS4(a)、SOCKS5(h)，单次最多 100 个启用代理。
- 默认校验目标和 HTTPS 代理的 TLS 证书，**不使用 `--insecure` 或 `--proxy-insecure`**。
  通过 curl 的代理/目标证书校验结果区分故障层级，不通过跳过校验来试通。
  绿色「HTTPS 可用（已验证）」仅表示本次请求及浏览器认证兼容性通过；
  黄色「代理证书告警 · 仍可尝试」表示 HTTPS 代理自身证书不可信，现有浏览器中继仍可能工作，
  但目标 HTTPS 尚未验证，且代理身份未认证有代理凭证泄露风险；这不是安全可用保证。
  红色「目标证书异常 · 影响 HTTPS」表示目标 TLS 校验失败，不能安全放行。
  旧结果或无法区分层级的结果显示「证书告警 · 可用性待确认」，需要重新检测。
- 带凭证的 SOCKS5 先测免认证；只有带认证才通时，标记为浏览器认证不兼容。
- 结果包含检测来源、时间、延迟、出口 IP 和错误分类。HTTPS 通过不代表目标站一定能过盾；
  浏览器签到原有的证书安全检查仍保留。
- GitHub 异步返回 `202`，面板每 5 秒刷新，重新打开页面也能恢复任务状态。
  KV 跨区域传播可能延迟约一分钟；30 分钟未回写会显示超时及排查提示，任务记录保留 24 小时。
- 「Worker · 握手诊断」保留原来的快速诊断，但不验证代理转发后的目标 TLS 或出口 IP。

接口：`POST /api/proxies/test {"runner":"github"}` 提交；
`GET /api/proxies/test?id=<jobId>` 查结果（省略 id 查最近任务）。这些接口需要面板登录。
runner 专用的 `GET /api/proxies/test/task`、`POST /api/proxies/test/result` 不使用面板登录，
而是**始终**要求正确的 `X-Cron-Secret`，即使面板本身未设访问密码也是如此。

## 💬 Telegram 指令和按钮

只需要通知时，保留已有的 `TG_BOT_TOKEN` 和 `TG_CHAT_ID` 即可。开启交互还需配置
`TG_WEBHOOK_SECRET`：16–256 位随机字母、数字、`_` 或 `-`（建议用 32 字节随机数的 hex）。
使用 `npx wrangler secret put <变量名>` 保存，不把真实令牌写进仓库。

`TG_CHAT_ID` 必须是数值聊天 ID。群聊还**必须**配置 `TG_ALLOWED_USER_ID`，否则拒绝群成员操作；
私聊配置该值后也只允许该用户。Webhook 只接受正确的 Telegram secret header 与指定聊天/用户，
并用 `CHECKIN_KV` 按 update_id 去重 24 小时。KV 为最终一致存储，不承诺跨区域并发严格 exactly-once。
配置中的聊天 ID 必须是非零安全整数，用户白名单必须是正整数；填错时拒绝执行，
不会退回“允许全部用户”。普通文本、`/checkin123` 等非完整指令不会触发操作。
按钮先回执再执行，重复 update 只回执、不重复派发；KV 去重读写失败时返回 503。
超过 Telegram 单条上限的通知会转换为纯文本分条发送（最多 10 条），避免截断 HTML 或 emoji。

部署后登录面板，在 Telegram 区域点击「注册 Webhook / 指令」，再向机器人发送 `/start`。
也可在已登录状态下 `POST /api/tg/setup`。注册地址固定为当前 HTTPS 面板的
`/api/tg/webhook`，不会清空 Telegram 的待处理消息；`GET /api/tg/status` 可检查注册状态。
注册前会检查 KV 与群聊白名单；状态接口不回显旧 Webhook 地址中的用户信息、查询串或密钥。
如 Webhook 注册成功但命令菜单设置失败，会明确提示部分成功，可以重新注册。

| 指令 | 功能 |
|------|------|
| `/checkin` | 打开签到范围菜单：全部、单个渠道或重试失败渠道 |
| `/checkinall` | 立即签到全部已启用渠道 |
| `/channels` | 分页选择单个已启用渠道签到；分页按钮会原位更新当前选择消息 |
| `/actions` | 选择渠道后查看余额、实时签到状态、最近结果摘要，并执行适配器声明的额外功能 |
| `/retryfailed` | 只重试最近一次签到失败且仍启用的渠道 |
| `/status` | 查看渠道启用数、最近失败数和签到结果 |
| `/proxies` | 查看打码后的代理及最近检测结果 |
| `/testproxies` | 提交 GitHub 代理检测，完成后收到汇总通知 |

`/start` 主菜单的「渠道功能」也会进入 `/actions`：Sub2API 提供抽奖，linux.sb 提供每日免费抽称号，
OnyxAxis 提供领取里程碑；可用按钮来自当前适配器声明，而非按渠道名硬编码。只有仍启用且匹配唯一
渠道的选择才能执行；每次回调重新读取 KV，停用、删除或不再支持的动作会被拒绝。按钮只包含
15 分钟有效的随机票据，不包含站点凭据；日志只展示脱敏后的最近结果摘要，不发送原始响应或令牌。

抽奖先展示今日剩余次数、当前单次消耗和渠道设置的消耗规则，再由用户选择次数；单次最多 5 次。
默认只用免费额度；若渠道已设为 `auto` / `all`，会明确提醒可能消耗活动分 / 余额。执行前再校验
剩余次数和消耗模式；同一确认的重复回调使用相同逐抽幂等键，交给站点去重，避免重复扣费。

签到沿用现有 Worker → GitHub Actions 降级流程；余额、状态及额外动作目前只走 Worker 直连，
不会为了查询余额而偷偷触发签到。依赖代理或浏览器过盾的站点可能无法直连执行这些操作；
固定代理渠道会明确拒绝直连，不绕过其代理设置。渠道编辑、删除、启用开关、自动抽奖设置和导入导出
等配置管理仍在 Web 面板完成，不通过 Telegram 传递凭据或修改配置。

升级后在面板重新点击「注册 Webhook / 指令」可刷新 Telegram 命令菜单；新命令也可直接输入使用。

签到推送先从原始文案拆分抽奖摘要，再分别截断与转义：定时、批量和 GitHub Actions 回传
的签到行仅包含签到结果，抽奖详情单独显示一次；兼容没有 `lottery` 字段的旧浏览器回传。
Telegram 单渠道与失败重试报告沿用精简输出，不显示抽奖详情。只调整通知文案，不改变抽奖执行或历史记录。

---

## 📁 目录结构

```text
checkin-hub/
├── package.json
├── wrangler.toml
├── README.md
├── .dev.vars.example
└── src/
    ├── index.js          # Worker 入口 + API
    ├── auth.js           # 访问密码 / 会话
    ├── kv.js             # CHECKIN_KV 读写
    ├── channel-state.js  # 结果合并、当日成功保护、报告与 last_run
    ├── channel-execution.js # 执行快照、配置指纹与回调有效性校验
    ├── channel-credentials.js # 凭证白名单、别名同步、并发编辑保护
    ├── channel-capabilities.js # 浏览器能力、执行通道与默认额度单位
    ├── request-policy.js # 请求预算、超时、取消信号与原有传输封装
    ├── cookies.js        # Cookie 解析、归一化、合并与跨出口过滤
    ├── http-response.js  # HTTP 响应读取（不判定业务成功）
    ├── redaction.js      # 敏感值收集、文本与结构化结果脱敏
    ├── quota.js          # 余额/奖励提取与金额格式
    ├── checkin-errors.js # 统一错误分类与安全诊断
    ├── deferred-retry.js # 当日有界延后补试队列
    ├── worker-checkin-batches.js # 独立 Cron 分批执行 Worker 渠道
    ├── ui.html           # 前端面板（单文件）
    └── adapters/
        ├── index.js
        ├── sub2api.js
        ├── newapi.js
        ├── agentrouter.js
        ├── anyrouter.js
        ├── forum.js         # NodeSeek / linux.sb 共用的签到工厂
        ├── nodeseek.js
        ├── linuxsb.js
        ├── nodeloc.js       # Discourse discourse-checkin
        └── onyxaxis.js      # Obsidian Arc（Axis AI）：会话 Cookie / 账密登录
```

---

## 🔒 安全提醒

- 不要把含密码 / Cookie / JWT 的导出 JSON 或 HAR 发到公开地方
- 生产环境请设置 `ACCESS_PASSWORD`，或叠加 Cloudflare Access
- 本工具仅用于你有权操作的账号自动签到
- 部分站点有 Cloudflare / WAF 防护，Worker 代发可能被拦截，需改用 Cookie 会话或自行适配

---

## 🛠 脚本

| 命令 | 说明 |
|------|------|
| `npm run dev` | 本地开发 |
| `npm run deploy` | 部署到 Cloudflare Workers |
| `npm run tail` | 查看线上日志 |
| `npm test` | 全量离线回归：适配器、降级路由、抽奖、验证码、代理任务/runner/面板轮询、HTTP 鉴权与 Telegram |
| `npm run test:forum` | 只跑社区站适配器（nodeseek / linuxsb / nodeloc）的离线回归测试 |
| `npm run test:onyxaxis` | 只跑 Obsidian Arc（onyxaxis）适配器的离线回归测试 |
| `npm run test:lottery` | 只跑 Sub2API 抽奖（含浏览器通道页内抽奖 JS）的离线回归测试 |
| `npm run test:browser` | 只跑浏览器通道的纯函数判据（`python scripts/test-forum-browser.py` + `python scripts/test-captcha.py` + `python scripts/test-human-verify.py`，不联网、不开浏览器、不依赖 ddddocr） |
| `npm run test:proxy` | 代理解析、GitHub 分发/回写、curl 行为、面板轮询和管理接口鉴权（全部 mock，不联网） |
| `npm run test:tg` | Telegram 指令、按钮、Webhook 鉴权、重复更新和注册流程（mock，不联网） |
| `npm run test:shared` | 公共模块、配置变更保护、请求预算/超时、凭证合并、前后端金额和路由一致性（mock，不联网） |

---

## License

MIT

---

## 致谢

- [Cloudflare Workers](https://workers.cloudflare.com/)
- NewAPI / Sub2API 生态相关开源实现

## 签到失败重试与通知

- 每个渠道可设置 `options.retryCount`（面板「失败重试次数」）：整数 0–5。Worker 默认 **0**，避免批量签到时重试耗尽单次调用的 subrequest 额度；GitHub Actions 默认 **2**。显式设置后，该值覆盖执行通道默认值。
- `0` 关闭同一执行通道的失败重试；已有的 Worker → Actions HTTP → 浏览器降级链仍保留。次数不在各调用层重复套循环。
- Worker 遇到签到请求结果不确定时仍会查询一次状态，以免重复提交；渠道请求预算用尽时停止 Worker 请求，已配置 GitHub 集成则统一交给 Actions，不继续在原出口循环重试。
- 网络错误、限流等可重试失败使用短退避（前两次等待 2 秒、5 秒）；明确的凭证失效、密码错误、接口不存在不空跑重试。
- HTTP 签到真正要求验证码时，先复查今日状态，再交浏览器处理；不把全局 `turnstile_check` 当签到判据。查询已签到立即停止，不重复提交。
- 浏览器失败重试优先换安全代理，每轮建立新的浏览器会话/验证码；成功立即停止。尝试次数和单次执行均受现有 job 剩余时间预算约束。
- 刷新得到的凭证会用于后续尝试，并随最终结果写回；业务失败不丢弃已经刷新的有效凭证。
- Telegram 中间通道结果使用「⏳ 待确认/正在自动兜底」，不计为成功或最终失败；最终结果由浏览器回传确认。
- 手动启动 Actions 同样按所选通道运行：仅选 `gha_api` 不会额外启动常规浏览器批次，需要浏览器兜底时只分发本批失败渠道；仅选 `gha_browser` 不会运行 API 批次。

这里的「轮次」指执行器的完整尝试，不等于 HTTP 请求数：登录修复、验证码两段式协议和 OCR 仍有各自的有限内部流程。它也不是整条跨通道降级链总计只能发 3 个请求。

### 公共模块的复用边界

- 定时签到、Telegram 手动签到、Actions 回传与延后补试统一通过 `channel-state.js` 生成结果记录、合并凭证与余额；写回前重新读取渠道，仅更新身份和凭证仍匹配的渠道，保留其他渠道和最新配置。独立保存当天签到成功记录，后续余额、状态查询或抽奖不会将其抹掉；旧失败或待确认结果不会覆盖当天已有的签到成功，查询成功也不作为签到成功。手动修改账号、凭证、站点地址或渠道类型时，面板清除旧账号的结果记录。被忽略的整批旧结果不替换 `last_run` 或重复通知。
- 新执行器通过 `/api/kv/channels?execution=checkin` 获取带随机任务 ID、启动时间及 SHA-256 指纹的只读快照；回调核对渠道身份、凭证和执行选项，拒绝配置变更后的旧任务、跨北京时间日期的任务及已完成任务的重复回调。同一任务先保存刷新后的凭证、再回传浏览器分发失败时，仍可正常结束待确认状态。普通渠道读取和保存接口保持兼容，旧版无执行快照的回调保留身份及当日成功保护；完整指纹校验需同步更新 Worker 与两种执行脚本。已删除渠道的回调会忽略，不再替换报告或通知。
- `channel-credentials.js` 仅接收允许的凭证字段；同步 NewAPI 的 token / 用户 ID 别名，支持显式清空会话 ID，阻止旧请求覆盖用户修改的账号或凭证。跨出口回传才过滤与 IP 绑定的 Cloudflare Cookie；普通请求保留原 Cookie，WAF-only 回传不清空已有会话。
- 所有 JavaScript 适配器动作在统一入口使用 15 秒请求超时，并组合调用方取消信号；每个定时 Worker 批次的渠道请求共用 32 次预算，延后补试每渠道 8 次。策略封装原有传输，固定代理配置不允许悄悄直连或换代理；不新增业务 POST 的自动重试。
- Actions HTTP 执行器使用 curl 实际接入固定代理，保留手动重定向、响应 Cookie、请求取消与超时，并校验目标和 HTTPS 代理的 TLS；浏览器重试只使用指定出口。浏览器不支持带认证的 SOCKS 固定代理时明确报错，不回退直连；NodeSeek 的 HTTP 快路径也不会绕过 SOCKS 配置。
- 延后任务保存账号凭证的 SHA-256 指纹，执行前重新校验；排队期间变更登录配置会取消旧任务，执行中刷新出来的凭证会同步更新后续任务绑定。旧版无指纹任务会安全终止，等待新的签到任务或手动重试。
  渠道停用或切换通道时，只清理匹配旧补试任务的待确认标记，同时保留较新的手动结果。
- Cookie 处理与 HTTP 响应读取已从适配器抽出；响应解析成功、HTTP 200 都不代表业务成功。各站登录顺序、签到状态判据、验证码及抽奖规则继续留在适配器和浏览器流程中。
- `channel-capabilities.js` 是 JavaScript 执行通道及浏览器能力的统一来源；Worker、Actions HTTP runner 和面板使用相同路由规则。Python 浏览器保留各站流程实现。
- `redaction.js` 供错误诊断及 Telegram 输出复用，覆盖原始/刷新凭证、编码值、Cookie 组件、Bearer/JWT 和代理 URL；各输出面保留自己的字段白名单和长度限制。
- 面板由 Worker 注入同一份凭证、Cookie、路由、签到状态与金额工具，不维护另一套换算公式。Sub2API 的 balance/reward 使用美元，NewAPI 家族按额度单位换算；零余额保留为零，微额金额保留四位，论坛积分、鸡腿与卡片不折算成美元。Actions 只接收签到动作，面板余额和状态查询继续调用对应的 Worker 动作，不会误分发签到工作流。

KV 的重读合并属于乐观保护，不提供跨请求的原子事务或全局分布式锁。Actions 工作流继续使用共享并发组串行排队，浏览器兜底仅分发本批失败且适用的渠道。

组合选择 `gha_api,gha_browser` 时，两个 job 按渠道的执行通道分工，浏览器只额外接收本次 API 失败且 Worker 已确认写入的渠道；精确指定单个执行通道时仍保留降级覆盖能力。回调返回逐渠道接收凭证，部分或全部被忽略的旧结果不会继续分发，也不会进入浏览器 artifact 清单。新版浏览器交接同时携带配置指纹，在分发时及浏览器开始执行前重新核对；正常刷新 token 使用已保存的新指纹，排队期间变更配置、跨天或出现较新的签到终态则跳过旧任务。artifact 读取仍兼容旧版纯渠道名清单。

显式空名单与未传名单含义不同：空名单不执行任何渠道，非法或已删除/停用的分发目标会明确报错，不退回全量执行。没有匹配渠道时，执行器只保存空结果文件，不发送空签到回调。浏览器名单通过 JSON 传递，保留渠道名中的逗号。这些交接保护需要同步更新 Worker、工作流和两种执行脚本。
