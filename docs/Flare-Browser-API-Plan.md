# Flare 受控浏览器 API 方案

> 目标：在不把 `WKWebView` 原生对象暴露给插件的前提下，让 Flare 插件能够完成小红书这类“必须真实网页会话”的读取场景。
>
> 适用版本：Flare Host API v2 及以上（当前自用 1.8.1 已支持 v2）。
>
> 结论：Flare 底层已经有 WebView 组件，缺的是 Host 暴露给插件的 **受控浏览器能力**。建议新增 `flare.browser/v1`，先做一次性 `render`，再按需做持久 session。

---

## 1. 为什么需要这层 API

小红书现在的限制是：

- 游客 SSR 可以看推荐流、详情、资料头部；
- 评论、搜索、用户笔记列表、点赞/收藏/发布只能由网页里的官方 JS 发请求；
- 插件自己算 `x-s` / `x-s-common` 打 API，会触发 `300011 账号存在异常`；
- 小红书移动版 `/login` 对 iPhone UA 返回「页面不见了」，Flare 的登录 WebView 又写死 iPhone UA。

SimpleRed 的做法是：

- 用 `WKWebView` 打开小红书官方页面/PWA；
- 让官方 JS 自己生成 `b1`、`webSsk` 等指纹；
- 保存网页 Cookie；
- 从 DOM / `__INITIAL_STATE__` 抽取卡片；
- 不做自算签名。

Flare 插件目前只能：

- 用 `WebCookie` 或 `CredentialImport` 拿 Cookie；
- 用 `flare.http.request` 发原生请求；
- 解析 SSR `__INITIAL_STATE__`。

缺的是“运行真实页面并读取 DOM”的能力。

---

## 2. Flare 现有可复用组件

不需要从零实现 WebView，Flare 已经有：

| 组件 | 可复用点 |
|---|---|
| `WebLoginScreen` / `BackportWebLoginScreen` | WKWebView、导航策略、隔离 `WKWebsiteDataStore`、Cookie 轮询 |
| `WebViewProxyRoute` | origin 判断、Cookie 读取、页面生命周期 |
| `RssDetailScreen` 的 `HtmlWebView` | WKWebView + `evaluateJavaScript` 的现成用法 |
| `PluginWebCookieLoginV1` | Cookie probe、按 URL/名字过滤、15 分钟登录流程 |
| `PluginUrlPolicy` / `PluginHttpHost` | URL/Origin 校验、超时、大小限制 |
| `PluginRuntimePool` | 插件调用生命周期、deadline、并发控制 |

需要新增的主要是 Host 服务层、wire DTO、manifest 权限和插件适配。

---

## 3. 最小 API：`browser.render`

### 3.1 能力声明

manifest：

```json
{
  "permissions": {
    "webOrigins": ["https://www.xiaohongshu.com"],
    "browser": true
  },
  "platform": {
    "capabilities": {
      "flare.browser/v1": {
        "operations": {
          "render": {}
        }
      }
    }
  }
}
```

`webOrigins` 是新权限：只允许插件用 WebView 打开这些 origin，不能任意上网。

### 3.2 插件调用

```js
const result = await flare.browser.render({
  url: "https://www.xiaohongshu.com/explore/" + noteId,
  cookies: "account",
  userAgent: "desktop",
  waitFor: {
    selector: ".comment-item",
    timeoutMs: 15000
  },
  script: `
    return [...document.querySelectorAll(".comment-item")].map((el) => ({
      id: el.dataset.id,
      user: el.querySelector(".name")?.textContent ?? "",
      content: el.querySelector(".content")?.textContent ?? ""
    }));
  `,
  timeoutMs: 30000,
  returnCookies: true
});
```

### 3.3 请求结构

```ts
interface BrowserRenderRequestV1 {
  url: string;
  /** 从当前账号凭据注入 Cookie，或匿名。 */
  cookies: "account" | "none";
  /** Host 固定 UA，不接受任意字符串。 */
  userAgent: "desktop" | "mobile";
  /** 登录/验证码时必须 true；普通读取可为 false。 */
  visible?: boolean;
  waitFor?: {
    selector?: string;
    urlContains?: string;
    timeoutMs?: number;
  };
  /** 在页面里执行，必须返回 JSON 可序列化值。 */
  script: string;
  timeoutMs?: number;
  /** 回传页面更新后的 Cookie，用于 web_session 轮换。 */
  returnCookies?: boolean;
}
```

### 3.4 返回结构

```ts
interface BrowserRenderResultV1 {
  url: string;
  title?: string;
  value: JsonValue;
  cookies?: CookieValueV1[];
}
```

### 3.5 Host 内部流程

1. 校验 URL 在 `webOrigins` 内，HTTPS，无用户名密码；
2. 新建隔离的 `WKWebView`；
3. 从当前账号凭据读取 Cookie，只注入批准 origin；
4. 使用 Host 固定桌面 UA 加载 URL；
5. 等待 `selector` / `urlContains` / 页面加载完成；
6. `evaluateJavaScript` 执行 `script`；
7. 返回 JSON；
8. `returnCookies` 为 true 时，读取页面 Cookie 一并返回；
9. 关闭 WebView，释放 data store；
10. 整个过程受 deadline、并发和返回大小限制。

---

## 4. 登录：给 `WebCookie` 加 `userAgent`

现有 iOS 登录 WebView 写死：

```swift
page.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) ... Mobile/15E148 ..."
```

小红书移动版 `/login` 会 404。

建议 manifest：

```json
{
  "id": "browser",
  "interaction": "WebCookie",
  "cookie": {
    "startUrl": "https://www.xiaohongshu.com/login",
    "userAgent": "desktop",
    "probes": [
      {
        "url": "https://www.xiaohongshu.com/explore",
        "cookies": [
          { "name": "web_session", "required": true },
          { "name": "a1", "required": false },
          { "name": "webId", "required": false }
        ]
      }
    ]
  }
}
```

Host 使用固定桌面 Chrome/Safari UA，不接受插件传任意 UA 字符串。

这样一条路可以解决：

- WebView 打不开小红书登录页；
- 登录后 Cookie 由 Host 捕获；
- 不需要用户手动粘贴 Cookie。

---

## 5. Cookie 回传与 session 轮换

`web_session` 会轮换。`render` 返回 `cookies` 后，插件用现有 credential revision/CAS 写回：

```js
const { value: credential, revision } = await flare.credential.read({ withRevision: true });
const next = {
  ...credential,
  cookies: mergeCookies(credential.cookies, result.cookies)
};
await flare.credential.replace(next, { expectedRevision: revision });
```

Host 必须保证：

- 只回传批准 origin 的 Cookie；
- 不把 Cookie 写日志；
- CAS 冲突时重读，不重复已经消耗的远程请求。

---

## 6. 可选：持久 `browser.session`

`render` 是一次性页面，够用于评论/搜索，但不适合保活。

第二阶段可加：

```ts
browser.open({
  url,
  cookies: "account",
  userAgent: "desktop",
  visible: false
}) -> { sessionId }

browser.navigate({ sessionId, url, waitFor })
browser.evaluate({ sessionId, script })
browser.cookies({ sessionId, urls })
browser.close({ sessionId })
```

持久 session 的价值：

- 保留 `WKWebsiteDataStore` 里的 `b1` / `webSsk`；
- 减少重复加载；
- 更接近 SimpleRed 的网页壳；
- 页面 Cookie 轮换后能继续使用。

必须限制：

- 一个账号最多一个 session；
- 只能打开 `webOrigins`；
- 不允许后台定时；
- 不允许 `file://` / `javascript:` / `data:` 起始页；
- 不允许跨账号共享 data store；
- 页面崩溃/关闭必须回收。

---

## 7. API 与问题的对应关系

| 问题 | 需要的 API |
|---|---|
| 小红书登录页 404 | `WebCookie.cookie.userAgent: "desktop"` |
| 官方 JS 生成 `b1` / `webSsk` | `browser.render` 让页面自己跑 JS |
| 评论 | `render(noteUrl)` + `waitFor(".comment-item")` + `script` 提取 |
| 搜索 | `render(searchUrl)` + `waitFor` 结果节点 + `script` 提取 |
| 用户笔记列表 | `render(profileUrl)` + 滚动脚本 + 提取 |
| 点赞/收藏/关注 | 先读 DOM/状态；写操作另行设计，不建议首期开放 |
| 会话轮换 | `returnCookies` + 现有 credential revision/CAS |
| 保活 | 可选持久 session；不做后台轮询 |

---

## 8. 安全边界

必须写死：

- 只允许 manifest 批准的 `webOrigins`；
- Cookie 只注入当前账号、只给批准 origin；
- 不暴露任意 UA，只给 `desktop` / `mobile` 固定值；
- JS 只能在已加载的批准页面执行；
- 返回 JSON 有大小上限（建议 256 KiB）；
- 一次用户动作最多一次 render；
- 不做后台轮询、不做批量、不做自动翻页；
- 登录/验证码必须 `visible: true`，不自动处理；
- 页面下载、弹窗、外部跳转默认拦截；
- 禁止读取其他账号的 WebKit data store。

---

## 9. 建议的实施顺序

### 阶段 1：最小闭环

1. `WebCookie.cookie.userAgent: "desktop"`；
2. `browser.render` + `returnCookies`；
3. manifest `webOrigins` / `browser` 权限；
4. 插件先用它做评论和搜索的只读抽取。

### 阶段 2：持久 session

1. `browser.open/navigate/evaluate/cookies/close`；
2. 按账号隔离 `WKWebsiteDataStore`；
3. 页面保活和 `b1`/`webSsk` 保留；
4. 仍然不做后台定时。

### 阶段 3：写操作

1. 先只读观察页面行为；
2. 再评估点赞/收藏/关注是否需要点击或页面内 fetch；
3. 单独设计 `browser.act`，不做通用点击 API。

---

## 10. 关于 SimpleRed IPA

IPA 对确认以下细节有帮助：

- `customUserAgent` 是桌面还是 iPhone；
- 是否注入 `WKUserScript`；
- 如何把 WKWebView Cookie 同步到 URLSession；
- 是否拦截请求、如何处理 PWA；
- `HomeCookieExperiment` 的具体作用。

但它不会改变结论：

- 插件 API 没有 WebView；
- 要实现 SimpleRed 的逻辑，必须新增 Host 的受控浏览器 API；
- 这不是 IPA 或 `plugin.js` 单独能解决的。

---

## 11. 当前 Rednote 插件状态（0.2.10）

已实现：

- 游客 SSR：推荐流、频道、详情、资料头部；
- 账号 Cookie 导入 + 账号态 PWA SSR；
- 帖子赞/评论/分享计数；
- 作者 redId、`entityToken`；
- 资料页 IP 属地/性别；
- 用户主页深链；
- 详情 10 分钟、资料 30 分钟缓存；
- 设置页：隐藏视频、关键词屏蔽。

未实现：

- 评论、搜索、用户笔记列表、点赞/收藏/关注、通知。

原因：

- 这些只能由小红书网页官方 JS 或签名 API 提供；
- 插件自算签名会触发 `300011`；
- 当前插件 API 无法运行网页 JS / 读取 DOM。

如果新增 `flare.browser/v1`，这些功能就可以在不改插件安全边界的前提下补上。

---

## 12. 给 Flare 开发者的最小改动清单

- [ ] 新增 `flare.browser/v1` capability；
- [ ] 新增 `webOrigins` / `browser` manifest 权限；
- [ ] Host 新增 `BrowserHost`，复用现有 WKWebView；
- [ ] iOS/Android 实现 `render`；
- [ ] `WebCookie` 支持 `userAgent: "desktop"`；
- [ ] render 返回 Cookie，并接入现有 credential CAS；
- [ ] 限制 origin、UA、返回大小、并发、deadline；
- [ ] 插件侧增加 `browser.render` 适配；
- [ ] 补 Host 测试：origin 拒绝、Cookie 隔离、超时、脚本异常、返回大小。

---

## 13. 一句话总结

Flare 不需要把 WKWebView 暴露给插件，只需要开放一个**受控的 `browser.render`**：

> 给批准 origin、给当前账号 Cookie、给固定桌面 UA、等页面加载、执行提取脚本、返回 JSON、回收页面。

这一个能力，就能把“评论/搜索/主页列表/官方 JS 指纹”从“自算签名”变成“真实网页会话”，同时保持 Flare 的安全边界。
