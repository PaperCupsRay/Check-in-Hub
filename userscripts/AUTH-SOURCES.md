# 油猴凭据读取的源码依据

适用于脚本 1.3.0。以下核对来自公开上游源码及部署站点的公开前端，不含真实用户凭据。固定提交用于说明已核实的行为，不代表所有自建站都部署了同一版本。

## NewAPI / OneAPI

| 实现 | 已核实的存储 / 接口 | 脚本处理 |
| --- | --- | --- |
| [经典 NewAPI](https://github.com/QuantumNous/new-api/blob/9f8a4ec05010da20704c1b55aa8b9af5630df72e/web/src/helpers/data.js) | `localStorage.user` 保存普通 JSON 用户对象；登录响应不一定包含 Token | 读取 `user.id`、用户名、邮箱与 Cookie，不要求 Token 非空 |
| [经典 NewAPI 请求头](https://github.com/QuantumNous/new-api/blob/9f8a4ec05010da20704c1b55aa8b9af5630df72e/web/src/helpers/api.js) | `New-Api-User` 来源是 `user.id`；后端要求与会话账号一致 | 核对账号时携带用户 ID；服务器返回其他 ID 时拒绝导入 |
| [迁移前的新前端](https://github.com/QuantumNous/new-api/blob/5a6c53d4966b2e34690ab49f3dd19be01c88fdbe/web/default/src/features/auth/lib/storage.ts) | 除 `user` 外，还使用 `uid` 保存用户 ID | 同一存储区域内读取；`uid` 与 `user.id` 冲突时提示重新登录 |
| [新版 NewAPI 认证存储](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/web/src/stores/auth-store.ts) | Zustand 普通内存存储保存 `user`、`accessToken`、`accessExpiresAt`、`session`，不持久保存到 localStorage | 不虚构存储键，也不使用旧版遗留的 `user` / `uid` / 顶层 token 绑定当前 Cookie |
| [新版续期客户端](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/web/src/lib/auth-session.ts) | 同源 POST `/api/user/auth/refresh`，Cookie 凭据，可带 `X-Auth-Session`；使用 Web Lock `new-api:auth-refresh` | 只有点击“读取新版会话”才续期，复用锁并携带读取到的 SID；超时或冲突停止 |
| [新版续期响应](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/controller/auth_session.go) | `{success:true,data:{access_token,token_type,access_expires_at,user,session}}`，响应写回刷新 Cookie | 校验成功状态、用户 ID、SID、Bearer、过期时间，然后重新读取 Cookie；不把错误响应内容当作凭据 |
| [新版 Cookie 与轮换](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/service/auth_session.go) | `new_api_refresh` 为 `sid.secret`，HttpOnly，Path `/api/user/auth`；`new_api_has_session=1` 仅是可见标记；续期轮换刷新密钥 | 按认证路径读取 Cookie；标记不能代替凭据；保存前复查刷新 Cookie 未变化 |
| [新版会话重放处理](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/model/user_session.go) | 重放旧刷新密钥超过宽限窗口会使会话失效 | 界面明确提示不要让浏览器和签到服务继续共用同一续期会话；浏览器锁不能协调远端 Worker |
| [OneAPI 登录](https://github.com/songquanpeng/one-api/blob/8df4a2670b98266bd287c698243fff327d9748cf/web/default/src/components/LoginForm.js) | 登录资料写入 `localStorage.user`；default、air、berry 都使用普通用户对象 | 同样读取 `user`，空 `access_token` 不视为未登录 |
| [OneAPI 认证](https://github.com/songquanpeng/one-api/blob/8df4a2670b98266bd287c698243fff327d9748cf/middleware/auth.go) | Cookie 优先，缺少会话时才使用管理访问令牌 | Cookie 核对不夹带其他 Token；仅令牌核对时使用 `credentials: omit`，避免 Cookie 把响应绑定到另一账号 |
| [OneAPI 用户控制器](https://github.com/songquanpeng/one-api/blob/8df4a2670b98266bd287c698243fff327d9748cf/controller/user.go) | `/api/user/self` 是读取资料；GET `/api/user/token` 实际会生成 / 替换管理令牌 | 只使用 `/self`，不会调用 `/token` 生成令牌 |

新版 JWT 的有效期在核对的上游中为 15 分钟，刷新会话最长约 30 天，见 [auth_token.go](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/service/auth_token.go)。所以一次导入不代表永久有效。配置专用会话时，后续由 CheckinHub 续期并保存最新 Cookie；不要在用于导出的同一浏览器会话继续浏览、自动续期或退出登录。也可以手动填写具有相应权限的管理访问令牌；查询账号成功不代表该令牌一定具有签到权限。

脚本只自动采用同一 `user` 对象内兼容的 `token` / `access_token`，不再自动拼接未经核实的顶层 `token` / `access_token`。定制站若使用其他键，可手填或补充该站源码证据后适配。

## 个人管理访问令牌与甘霖

- [新版管理认证](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/middleware/auth.go) 将 dashboard JWT 和个人访问令牌分开解析；PAT 校验自身有效期和 scope，不依赖浏览器续期 Cookie。会话管理和令牌管理等部分接口要求真实 dashboard session。
- [路由权限表](https://github.com/QuantumNous/new-api/blob/6e40d9a639ff048ac4e0ac6634b724a8c16215cb/middleware/access_token_routes.go)：`GET /api/user/self` → `profile:read`，`GET /api/user/checkin` → `wallet:read`，`POST /api/user/checkin` → `wallet:write`，`GET /api/log/self` → `usage:read`。权限表未声明的路由默认拒绝 scoped PAT；查询余额成功不能证明签到或日志权限。
- 本次重新读取甘霖公开首页与 [公开前端](http://202.140.142.197:3000/static/js/index.04cfd24428.js)，确认首页为 New API，前端包含 `/api/user/auth/refresh`、`X-Auth-Session`、内存 access token 及令牌名称/过期时间校验。只读取公开代码，没有调用创建令牌接口、没有使用真实凭据测试 PAT，不能据此保证该部署与上游权限表完全一致。
- 甘霖与 FreeGG 均呈现新版会话机制。FreeGG 的每日补贴业务与甘霖手动签到不同，业务差异不能解释或修复刷新 Cookie 失效。401 `AUTH_UNAUTHORIZED` 只证明该次刷新凭据被拒，具体撤销原因需站点审计日志确认。

## 部署站点公开前端

- **AgentRouter**：[index-CSgceqDE.js](https://agentrouter.org/assets/index-CSgceqDE.js)。已看到 `localStorage.user` 保存与 `user.id` 读取、登录后写入用户对象的流程。SHA-256：`3b1e256235039ccfb586abedb7df12461db94591c8a55b89dac48f9cdcc96ce2`。签到重新登录仍需账号密码，源码不会包含用户密码。
- **FreeGG**：[index.eb6b150aee.js](https://freegg.app/static/js/index.eb6b150aee.js)。已看到普通内存认证 store、`new_api_has_session`、`/api/user/auth/refresh`、`X-Auth-Session` 和 `new-api:auth-refresh` 锁，符合上述新版认证模式。SHA-256：`e5ff8e1760253dad8d3d7abde5523309efae370a1cf5b481748fea903c96f364`。
- **AnyRouter**：当前公开首页返回防护脚本，未取得应用登录代码。脚本沿用本项目适配器的 NewAPI 系 `user + session` 兼容路径与域名识别；不能宣称已核实该部署的全部认证实现。核对账号遇到防护页会显示失败，不尝试绕过或生成令牌。

## 验证边界

`npm run test:userscript` 使用模拟存储、Cookie API、接口响应及项目真实 Worker 处理函数验证导入。浏览器联调也使用本地模拟服务，不接触真实账号。部署站点的定制改动、Tampermonkey Cookie 权限、站点人机验证与跨环境会话限制仍取决于实际浏览器和站点。
