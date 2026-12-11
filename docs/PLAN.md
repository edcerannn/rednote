# Rednote（小红书）Flare 插件：实施方案

> **最终状态（0.2.10）**
>
> - 游客：`/explore` SSR 推荐流、频道、笔记详情、用户资料头部；
> - 账号：粘贴桌面 Cookie 后，账号态 PWA 推荐流（`/explore?m_source=pwa`）、详情、资料头部；
> - 不做评论、搜索、用户笔记列表、点赞/收藏/发布：这些只能走签名 API，实测账号返回 `300011`，继续做会把账号打进风控；
> - 自算 `x-s` / `edith` 请求已全部移除，插件只做网页 SSR；
> - 帖子计数、作者 redId、`entityToken`、资料 IP/性别字段；
- 用户主页深链；详情/资料短缓存；
- 设置页：隐藏视频笔记、关键词屏蔽。
>
> 下面保留早期路线图，作为“为什么停在 SSR”的记录。

目标：做一个可安装的 Flare 插件，分三阶段从「游客只读」走到「登录 + 稳定读写」。

---

## 0. 先讲现实：小红书 Web 的三道门

在动手前，我用真实请求验证了当前（2026-12）的行为：

| 表面 | 游客 | 登录 | 说明 |
| --- | --- | --- | --- |
| `/explore` 推荐流 | ✅ SSR | ✅ | 需要 `a1` + `webId` Cookie、桌面 UA、**不要带 Referer** |
| `/explore/{id}?xsec_token=...` 笔记详情 | ✅ SSR | ✅ | `xsec_token` 必须从列表/分享链接里带过来 |
| `/explore/{id}` 裸链接 | ❌ 302 `300031` | ❌ | 直接访问会被判定为异常 |
| `/user/profile/{id}` | ❌ 302 登录 | ✅ | 资料页游客不可见 |
| `/search_result` | ⚠️ 页面有壳、结果为空 | ✅ | 结果由签名 API 拉取 |
| `/api/sns/web/v1/homefeed` | ❌ 406 | ✅ | 需要 `x-s`/`x-t`/`x-s-common` |
| `/api/sns/web/v1/feed` 笔记详情 | ❌ | ✅ | 同上，且要 `xsec_token` |
| 评论 / 点赞 / 收藏 / 关注 | ❌ | ✅ | 签名 API + `web_session` |

关键结论：

1. **游客可以看推荐流和笔记详情**，但只能走 SSR，不能走 JSON API。
2. **游客不能搜索、不能看用户主页、不能看评论**。
3. **所有 JSON API 都需要签名**：`x-s`、`x-t`、`x-s-common`、`x-b3-traceid`、`x-xray-traceid`，部分接口还要 `xy-direction`。
4. **笔记链接必须带 `xsec_token`**，裸链接会触发 `300031`。
5. 数据中心 IP 会被很快限流；住宅 IP 上游客表面才稳定。

所以三阶段的边界必须按这个现实来切，不能假装「游客能全功能」。

---

## 1. 三阶段路线图

### 阶段一：游客只读（当前已实现）

**范围**

- 推荐流 + 10 个频道（时尚/美食/美妆/影视/职场/情感/家居/游戏/旅行/健身）
- 笔记详情（标题、正文、图片、视频、作者）
- 全部走 SSR HTML，不调用 JSON API，不签名，不登录
- 只读，没有任何写操作

**为什么这样做**

- 不需要逆向 `x-s`，稳定性最高
- 请求形态就是一个普通浏览器直接访问页面：桌面 UA、`a1`/`webId`、无 Referer
- 一次用户操作只发一个请求，天然低频率

**实现要点**

- 生成并持久化匿名 `a1`（52 字符）+ `webId = md5(a1)`
- `GET /explore?channel_id=...`，解析 `window.__INITIAL_STATE__`
- 从 `feed.feeds[].xsecToken` 取 token，key 固定为 `note:{id}`，token 存进插件存储（轮换不改变实体身份）
- 详情 `GET /explore/{id}?xsec_token=...&xsec_source=pc_feed`
- 媒体 URL 统一升级为 HTTPS
- 分页：SSR 每次会重新洗牌，用 `seen` 集合去重；没有新内容就 `endReached: true`，让用户下拉刷新

**验收**

- [x] 游客能刷推荐流，至少 20 条
- [x] 能打开笔记详情，图片/视频可播放
- [x] 无 `x-s` 请求
- [x] 空状态/跳登录/风控都有明确错误
- [ ] 真机 Flare 安装验证（需要你来做）

**非目标**

- 搜索、用户主页、评论、点赞、收藏、关注、发布

---

### 阶段二：账号登录 + 签名 API

**范围**

- `WebCookie` 登录：`web_session` + `a1` + `webId`
- 登录后：推荐流 API、笔记详情 API、评论、用户主页、搜索、关注/粉丝
- 只读优先，写操作留到阶段三

**前置：签名器**

需要把 XYW 格式的签名移植到插件里：

```
x-s        = "XYW_" + base64(JSON{
               signSvn, signType, appId, signVersion,
               payload = hex(AES-CBC(base64("x1=...;x2=...;x3=a1;x4=ts;")))
             })
x-t        = 毫秒时间戳
x-s-common = customBase64(JSON{ s0..x11, x8=b1, x9=crc32(b1) })
x-b3-traceid / x-xray-traceid = 随机/时间 trace id
xy-direction = sharding(webId)
```

依赖的原语：

- MD5：用 `flare.crypto.md5`（原生）
- AES-128-CBC + PKCS7：纯 JS 实现（沙箱没有 WebCrypto）
- Base64 / 自定义字母表 Base64：纯 JS
- CRC32：纯 JS
- `b1` 指纹：固定字段 + 稳定 canvas/webgl 哈希

> 签名逻辑必须收口在 `src/sign.js` 一个文件里，输入 `{method, uri, params, body, a1, cookies}`，输出 header 集合。站点一改，只改这一处。

**登录流程**

1. manifest 声明 `WebCookie`，`startUrl = $accountOrigin/login`，探针 `web_session`、`a1`。
2. 用户在 Flare 内置浏览器登录，Host 收集 Cookie。
3. `check` 里构造签名，调用 `/api/sns/web/v2/user/me` 验证身份。
4. 成功返回 `accountId = user_id`、`profile`、`credential = { cookies, a1, webId, userAgent }`。
5. 运行时每次 API 请求前读 credential，签名并带 Cookie。
6. 响应 `Set-Cookie` 用 v2 revision + CAS 回写。

**能力扩展顺序**

1. `post.detail` 改用 `/api/sns/web/v1/feed`（带 `xsec_token`）
2. `post.context` + `contextPage` → `/api/sns/web/v2/comment/page`
3. `profile.byId` / `byHandle` → `/api/sns/web/v1/user/otherinfo`
4. `profile.timeline` → `/api/sns/web/v1/user_posted`
5. `search.posts` → `so.xiaohongshu.com/api/sns/web/v2/search/notes`
6. `timeline.page` 登录态改用 `/api/sns/web/v1/homefeed`（cursor_score 分页）

**验收**

- 登录后能看评论、用户主页、搜索结果
- 401/403 能触发重新登录
- 签名请求被 406 拒绝时错误可读，不是静默空页

---

### 阶段三：会话稳定与「像个正常网页」

这里不是「破解验证码」，而是让请求在协议层、节奏上、会话生命周期上都像一个真实浏览器。**遇到验证码就交给用户在 WebView 里完成，不做自动绕过。**

**3.1 请求形态**

- UA 与登录时一致，保存真实 WebView UA
- `a1`、`webId`、`web_session`、`gid` 持久化
- SSR 请求不带 Referer；API 请求带 `Referer: https://www.xiaohongshu.com/`
- `Accept`/`Accept-Language`/`sec-ch-ua` 与桌面 Chrome 一致
- 每次请求重新生成 `x-t`、trace id、`x-s`

**3.2 节奏**

- 全局串行：同一账号同一时间只允许一个请求
- 最小间隔 800ms–1.5s，随机抖动
- 不自动翻页循环；一次用户动作只取一页
- 429/461/406 指数退避，最多 3 次；失败就停，不硬刚
- 缓存：feed 3 分钟、笔记 10 分钟、评论 5 分钟、用户 30 分钟

**3.3 会话**

- 定期调用 `/api/sns/web/v2/user/me` 探活
- `401/403/-100` → `AuthenticationRequired`，让用户重登
- 滑块/验证页 → `ChallengeRequired` + `challengeProbes`（`web_session`、`a1`）
- `web_session` 轮换用 CAS 回写
- 卸载时清理 cookie 和缓存

**3.4 写操作（最后做）**

- 先只做「点赞/收藏」这种低风险动作
- 评论/发布需要额外校验，且要限频
- 任何写操作都不自动重试；失败让用户手动再点
- 不做批量、不做定时、不做互关/引流

**验收**

- 连续使用 30 分钟不触发验证
- 触发验证后能在 WebView 恢复
- 写操作失败不会重复提交

---

## 2. 代码结构（目标）

```
plugins/xiaohongshu/
├── manifest.json          # 平台、能力、时间线、权限
├── plugin.js              # 阶段一实现（SSR）
├── assets/icon.png
├── locales/
│   ├── zh-Hans.json
│   └── en.json
├── test/plugin.test.mjs   # vm 假宿主
├── PLAN.md
└── README.md
```

阶段二新增：

```
├── src/sign.js            # XYW 签名（MD5 + AES + base64 + CRC32 + b1）
├── src/api.js             # 带签名的 JSON API 封装
├── src/session.js         # credential/CAS/探针
└── src/map.js             # API DTO → Wire
```

如果继续用单文件，至少用清晰的 section 注释分区；超过 1500 行就拆。

---

## 3. 八步执行清单

1. **游客 SSR 骨架**（已完成）
   - manifest v2 + guest + 11 条时间线
   - `a1`/`webId` 生成与持久化
   - `/explore` 解析、feed 映射
   - 笔记详情解析、图片/视频映射
   - vm 测试
2. **真机验证游客模式**
   - 装到 Flare 1.8.1+，确认 guest tab 出现
   - 确认无 Referer、请求频率、错误提示
3. **签名器**
   - 先写单测：固定输入 → 固定输出（用浏览器实抓样本对齐）
   - 再接到 `/api/sns/web/v2/user/me`
4. **登录**
   - WebCookie 探针 + `check` 验证
   - credential 结构、`Set-Cookie` 回写
5. **登录态只读 API**
   - 详情 → 评论 → 用户 → 搜索 → 信息流
6. **会话稳定**
   - 探针、退避、缓存、挑战恢复
7. **低风险写操作**
   - 点赞/收藏，再评估评论
8. **发布**
   - 版本号、README、权限说明、GitHub 稳定 tag

---

## 4. 风险与边界

- **ToS**：小红书没有公开的第三方 API，非官方适配存在账号与合规风险；README 必须写明。
- **IP 风控**：数据中心 IP 基本不可用；插件本身不能选代理，依赖 Flare 的代理设置。
- **签名易变**：`x-s`/`x-s-common`/`b1` 随时可能轮换；必须单点封装 + 可快速替换。
- **验证码**：只做「交给用户完成」，不做自动识别/绕过。
- **写操作**：默认不做；做也要单条、手动、不重试。
- **限频**：一次用户动作一个请求；不做后台轮询。

---

## 5. 当前状态

- 阶段一代码已落地：`plugin.js` + manifest + locales + icon。
- 单测 7 个：feed/detail/video/空流/登录墙/非法 key/token 持久化。
- **真实网络验证通过**（`test/live.mjs`）：推荐流 25–33 条、10 个频道、图文与视频详情、HTTPS 媒体、裸链接正确返回 `NotFound`。
- 稳定版 Flare 1.8.0 无法运行：它只有 Host API v1。需要 master（SDK beta.13，`a3f658b+`）或未来的 1.8.1+ 构建。
- 已通过真实 Host 源码核对：manifest、guest、storage、Wire 形状均符合 beta.13；`older` 重采样、详情 key、错误 args、locale 缺失等问题已修。
- **真实 Host 测试已通过**（Flare master）：安装真实 `.fpp`，经 QuickJS 调用 `timeline.page` / `post.detail`，Wire 校验通过。
- 模拟器 Flare 1.8.1 已识别插件（生成平台图标与 storage 元数据）；无 GUI 无法自动点进设置页做肉眼确认。
- 尚未做：登录、签名、评论、搜索、写操作。
