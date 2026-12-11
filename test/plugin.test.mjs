import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../plugin.js", import.meta.url), "utf8");

const NOTE_ID = "6ac7ce0a000000001403b7b3";
const TOKEN = "ABnkerywWkkbrRjcWYslCiSM5vYsCHHoDkuKOF58K_5HY=";

function feedHtml() {
  return `<html><script>window.__INITIAL_STATE__=${JSON.stringify({
    feed: {
      feeds: [
        {
          id: NOTE_ID,
          modelType: "note",
          noteCard: {
            type: "normal",
            displayTitle: "测试笔记",
            user: { userId: "u1", nickname: "Alice", avatar: "http://cdn.example/avatar.jpg" },
            cover: { urlDefault: "http://cdn.example/cover.jpg", width: 800, height: 600 },
          },
          xsecToken: TOKEN,
        },
        { id: "not-a-note", modelType: "hot_query" },
      ],
    },
  })}</script></html>`;
}

function noteHtml() {
  return `<html><script>window.__INITIAL_STATE__=${JSON.stringify({
    note: {
      noteDetailMap: {
        [NOTE_ID]: {
          note: {
            noteId: NOTE_ID,
            title: "标题",
            desc: "正文内容",
            type: "normal",
            time: 1700000000000,
            user: { userId: "u1", nickname: "Alice", avatar: "http://cdn.example/avatar.jpg" },
            imageList: [
              { urlDefault: "http://cdn.example/1.jpg", width: 1080, height: 1440 },
              { urlDefault: "http://cdn.example/2.jpg" },
            ],
          },
        },
      },
    },
  })}</script></html>`;
}

function profileHtml() {
  return `<html><script>window.__INITIAL_STATE__=${JSON.stringify({
    user: {
      userPageData: {
        basicInfo: {
          nickname: "Alice",
          redId: "alice-red",
          desc: "hello bio",
          images: "http://cdn.example/avatar.jpg",
          ipLocation: "上海",
        },
        interactions: [
          { type: "follows", count: "345" },
          { type: "fans", count: "1.2万" },
          { type: "interaction", count: "10万+" },
        ],
        posted: 12,
      },
    },
  })}</script></html>`;
}

function harness({ feed = feedHtml(), note = noteHtml(), profile = profileHtml(), status = 200, url, setCookies = [], api = null } = {}) {
  const definitions = [];
  const storage = new Map();
  const requests = [];
  let credentialValue = null;
  let credentialRevision = 0;
  const sandbox = {
    defineFlareSocialPlugin(definition) {
      definitions.push(definition);
    },
    flare: {
      http: {
        async request(request) {
          requests.push(request);
          if (request.url.includes("/api/")) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify(api || { success: true, data: {} }),
              url: request.url,
            };
          }
          const body = request.url.includes("/user/profile/")
            ? profile
            : request.url.includes("/explore/")
              ? note
              : feed;
          return {
            status,
            headers: setCookies.length ? { "Set-Cookie": setCookies } : {},
            body,
            url: url || request.url,
          };
        },
      },
      storage: {
        open(namespace) {
          return {
            async read(keys) {
              const values = Object.fromEntries(storage.get(namespace) || new Map());
              if (Array.isArray(keys)) {
                return { values: Object.fromEntries(keys.filter((k) => k in values).map((k) => [k, values[k]])), revision: "r" };
              }
              return { values, revision: "r" };
            },
            async write({ set, remove }) {
              const bucket = storage.get(namespace) || new Map();
              for (const [key, value] of Object.entries(set || {})) bucket.set(key, value);
              for (const key of remove || []) bucket.delete(key);
              storage.set(namespace, bucket);
              return { revision: "r2" };
            },
          };
        },
      },
      crypto: {
        async md5(value) {
          return createHash("md5").update(value).digest("hex");
        },
        async randomHex(bytes) {
          return "ab".repeat(bytes);
        },
      },
      credential: {
        async read(options) {
          return options && options.withRevision
            ? { value: credentialValue, revision: String(credentialRevision) }
            : credentialValue;
        },
        async replace(next, options) {
          if (options && options.expectedRevision && options.expectedRevision !== String(credentialRevision)) {
            return false;
          }
          credentialValue = next;
          credentialRevision += 1;
          return true;
        },
      },
      locale: { async current() { return "zh-Hans"; } },
      error(value) {
        const error = new Error(value.message.value || value.message.fallback || "error");
        error.code = value.code;
        error.wireMessage = value.message;
        return error;
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "plugin.js" });
  assert.equal(definitions.length, 1, "plugin registers once");
  return {
    plugin: definitions[0],
    storage,
    requests,
    getCredential: () => credentialValue,
    setCredential: (value) => {
      credentialValue = value;
      credentialRevision += 1;
    },
  };
}

const context = {
  origin: "https://www.xiaohongshu.com",
  pluginId: "dev.chasen.xiaohongshu",
  platformId: "xiaohongshu",
  packageHash: "test",
  scope: "guest",
  accountId: "",
  locale: "zh-Hans",
  approvedOrigins: ["https://www.xiaohongshu.com"],
  credentialAvailable: false,
  assetHandles: [],
};

test("guest explore feed maps posts with tokens and https media", async () => {
  const { plugin, storage } = harness();
  const page = await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
    context,
  );

  assert.equal(page.items.length, 1);
  assert.equal(page.endReached, false);
  const post = page.items[0].post;
  assert.equal(post.key.id, `note:${NOTE_ID}`);
  assert.equal(post.detailType, "post");
  assert.equal(post.createdAt, "2026-10-08T17:08:26.000Z");
  assert.equal(post.author.displayName, "Alice");
  assert.equal(post.media[0].url, "https://cdn.example/cover.jpg");
  assert.match(post.url, /xsec_token=/);

  const anon = storage.get("anon");
  assert.ok(anon);
  assert.equal(String(anon.get("a1")).length, 52);

  const tokens = storage.get("tokens");
  assert.ok(tokens, "feed stores note tokens for later detail");
  assert.equal(tokens.get(NOTE_ID), TOKEN);
});

test("guest note detail maps title, body and images", async () => {
  const { plugin } = harness();
  const result = await plugin.capabilities.post.detail(
    { key: { id: `note:${NOTE_ID}`, host: "www.xiaohongshu.com" } },
    context,
  );
  assert.equal(result.post.content.value, "标题\n\n正文内容");
  assert.equal(result.post.media.length, 2);
  assert.equal(result.post.media[0].url, "https://cdn.example/1.jpg");
  assert.equal(result.post.createdAt, "2023-11-14T22:13:20.000Z");
});

test("empty state fails with a typed error", async () => {
  const { plugin } = harness({ feed: "<html>login</html>" });
  await assert.rejects(
    plugin.capabilities.timeline.page(
      { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
      context,
    ),
    (error) => error.code === "InvalidResponse",
  );
});

test("unknown note key fails without a request", async () => {
  const { plugin } = harness();
  await assert.rejects(
    plugin.capabilities.post.detail({ key: { id: "bad", host: "www.xiaohongshu.com" } }, context),
    (error) => error.code === "NotFound",
  );
});

test("video note maps one video with its cover and duration", async () => {
  const videoNote = `<html><script>window.__INITIAL_STATE__=${JSON.stringify({
    note: {
      noteDetailMap: {
        [NOTE_ID]: {
          note: {
            noteId: NOTE_ID,
            title: "视频标题",
            desc: "视频正文",
            type: "video",
            time: 1700000000000,
            user: { userId: "u1", nickname: "Alice" },
            imageList: [{ urlDefault: "//cdn.example/cover.jpg", width: 888, height: 1468 }],
            video: {
              capa: { duration: 29 },
              media: {
                stream: {
                  h264: [
                    { masterUrl: "http://cdn.example/low.mp4", size: 1000, height: 720 },
                    { masterUrl: "http://cdn.example/high.mp4", size: 9000, width: 1080, height: 1920 },
                  ],
                },
              },
            },
          },
        },
      },
    },
  })}</script></html>`;

  const { plugin } = harness({ note: videoNote });
  const result = await plugin.capabilities.post.detail(
    { key: { id: `note:${NOTE_ID}`, host: "www.xiaohongshu.com" } },
    context,
  );

  assert.equal(result.post.media.length, 1);
  assert.equal(result.post.media[0].type, "video");
  assert.equal(result.post.media[0].url, "https://cdn.example/high.mp4");
  assert.equal(result.post.media[0].previewUrl, "https://cdn.example/cover.jpg");
  assert.equal(result.post.media[0].durationMillis, 29000);
  assert.equal(result.post.media[0].width, 1080);
  assert.equal(result.post.media[0].height, 1920);
});

test("empty explore feed is a typed error, not a silent empty page", async () => {
  const { plugin } = harness({
    feed: `<html><script>window.__INITIAL_STATE__=${JSON.stringify({ feed: { feeds: [] } })}</script></html>`,
  });
  await assert.rejects(
    plugin.capabilities.timeline.page(
      { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
      context,
    ),
    (error) => error.code === "InvalidResponse",
  );
});

test("login state is authentication required, not an empty feed", async () => {
  const { plugin } = harness({
    feed: `<html><script>window.__INITIAL_STATE__=${JSON.stringify({ login: { loginType: "phone" } })}</script></html>`,
  });
  await assert.rejects(
    plugin.capabilities.timeline.page(
      { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
      context,
    ),
    (error) => error.code === "AuthenticationRequired",
  );
});


test("guest profile byId maps header and counts", async () => {
  const { plugin } = harness();
  const profile = await plugin.capabilities.profile.byId(
    { key: { id: "u1", host: "www.xiaohongshu.com" } },
    context,
  );
  assert.equal(profile.displayName, "Alice");
  assert.equal(profile.handle, "alice-red");
  assert.equal(profile.avatarUrl, "https://cdn.example/avatar.jpg");
  assert.equal(profile.description.value, "hello bio");
  assert.equal(profile.followersCount, 12000);
  assert.equal(profile.followingCount, 345);
  assert.equal(profile.postsCount, 12);
});

test("guest profile byHandle accepts a user id", async () => {
  const { plugin } = harness();
  const profile = await plugin.capabilities.profile.byHandle({ handle: "u1" }, context);
  assert.equal(profile.key.id, "u1");
});


test("guest requests look like a browser and stay single", async () => {
  const { plugin, requests } = harness();
  await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
    context,
  );
  assert.equal(requests.length, 1, "one request per user action");
  const request = requests[0];
  assert.equal(request.method, "GET");
  assert.equal(request.headers.Referer, undefined, "no Referer on a direct navigation");
  assert.match(request.headers["User-Agent"], /^Mozilla\/5\.0 .*Chrome\//);
  assert.equal(request.headers["x-s"], undefined, "guest path never signs");
  assert.ok(request.cookies.some((cookie) => cookie.name === "a1"));
  assert.ok(request.cookies.some((cookie) => cookie.name === "webId"));
  assert.ok(!request.cookies.some((cookie) => cookie.name === "web_session"), "guest never sends a session");
});

test("a login wall is not retried", async () => {
  const { plugin, requests } = harness({
    feed: "<html>login</html>",
    url: "https://www.xiaohongshu.com/login?redirectPath=%2Fexplore",
  });
  await assert.rejects(
    plugin.capabilities.timeline.page(
      { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
      context,
    ),
    (error) => error.code === "AuthenticationRequired",
  );
  assert.equal(requests.length, 1, "never retry a login wall");
});

test("load more also sends exactly one request", async () => {
  const { plugin, requests } = harness();
  const first = await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
    context,
  );
  await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "older", cursor: first.olderCursor, limit: 20 }, parameters: {} },
    context,
  );
  assert.equal(requests.length, 2, "refresh + one load-more, nothing else");
});


test("server cookies are persisted and replayed like a browser", async () => {
  const serverA1 = "serverissueda1value000000000000000000000000000000000000";
  const { plugin, requests } = harness({
    setCookies: ["acw_tc=abc123; Path=/; Max-Age=1800", `a1=${serverA1}; Path=/`],
  });
  await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
    context,
  );
  await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "older", cursor: "1", limit: 20 }, parameters: {} },
    context,
  );
  assert.equal(requests.length, 2);
  const second = requests[1];
  assert.ok(second.cookies.some((cookie) => cookie.name === "acw_tc" && cookie.value === "abc123"));
  assert.ok(second.cookies.some((cookie) => cookie.name === "a1" && cookie.value === serverA1));
  const webId = second.cookies.find((cookie) => cookie.name === "webId");
  assert.equal(webId.value, createHash("md5").update(serverA1).digest("hex"));
});

test("guest source never grows forbidden or signed headers", () => {
  assert.ok(!/["']Referer["']/.test(source), "no Referer header literal");
  assert.ok(!/sec-fetch/i.test(source), "no unverified sec-fetch headers");
});


function loginHtml() {
  return `<html><script>window.__INITIAL_STATE__=${JSON.stringify({
    user: {
      loggedIn: true,
      userInfo: {
        userId: "u1",
        redId: "alice-red",
        nickname: "Alice",
        images: "http://cdn.example/avatar.jpg",
        desc: "hello",
      },
    },
  })}</script></html>`;
}

const loginContext = { ...context, scope: "login", credentialAvailable: false };

test("account timeline reuses the stored session cookies", async () => {
  const { plugin, requests, setCredential } = harness();
  setCredential({
    cookies: [
      { name: "web_session", value: "session-value" },
      { name: "a1", value: "account-a1" },
    ],
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36",
  });
  await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
    { ...context, scope: "account", credentialAvailable: true },
  );
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /[?&]m_source=pwa(?:&|$)/);
  const cookies = requests[0].cookies;
  assert.ok(cookies.some((cookie) => cookie.name === "web_session" && cookie.value === "session-value"));
  assert.ok(cookies.some((cookie) => cookie.name === "a1" && cookie.value === "account-a1"));
});

test("detector claims xiaohongshu hosts only", async () => {
  const { plugin } = harness();
  const exact = await plugin.detector.detect({ origin: "https://www.xiaohongshu.com" });
  assert.equal(exact.match, "exact");
  assert.equal(exact.canonicalOrigin, "https://www.xiaohongshu.com");
  const none = await plugin.detector.detect({ origin: "https://example.com" });
  assert.equal(none.match, "none");
});

test("credential import verifies a pasted Cookie", async () => {
  const { plugin, requests } = harness({ feed: loginHtml() });
  const result = await plugin.login.cookie.begin(
    {
      methodId: "cookie",
      origin: "https://www.xiaohongshu.com",
      flowId: "f",
      values: { cookie: "web_session=session-value; a1=anon-a1" },
    },
    loginContext,
  );
  assert.equal(result.type, "success");
  assert.equal(result.value.accountId, "u1");
  assert.equal(result.value.credential.cookies.length, 2);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.Referer, undefined);
});

test("credential import rejects a Cookie without web_session", async () => {
  const { plugin, requests } = harness({ feed: loginHtml() });
  await assert.rejects(
    plugin.login.cookie.begin(
      { methodId: "cookie", origin: "https://www.xiaohongshu.com", flowId: "f", values: { cookie: "a1=only" } },
      loginContext,
    ),
    (error) => error.code === "Validation",
  );
  assert.equal(requests.length, 0, "no network for an obviously incomplete Cookie");
});

test("logged-in SSR constructs such as new Map([]) are sanitized", async () => {
  const { plugin } = harness({
    feed: `<html><script>window.__INITIAL_STATE__={"feed":{"feeds":[]},"m":new Map([])}</script></html>`,
  });
  await assert.rejects(
    plugin.capabilities.timeline.page(
      { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
      context,
    ),
    (error) => error.code === "InvalidResponse" && error.wireMessage && error.wireMessage.key === "error.emptyFeed",
  );
});

test("settings hide videos and keyword-matched notes", async () => {
  const items = [
    { id: "6ac7ce0a000000001403b7b3", modelType: "note", xsecToken: "t1", noteCard: { type: "video", displayTitle: "视频", user: { userId: "u1", nickname: "A" } } },
    { id: "6ac7ce0a000000001403b7b4", modelType: "note", xsecToken: "t2", noteCard: { type: "normal", displayTitle: "广告推广", user: { userId: "u1", nickname: "A" } } },
    { id: "6ac7ce0a000000001403b7b5", modelType: "note", xsecToken: "t3", noteCard: { type: "normal", displayTitle: "正常笔记", user: { userId: "u1", nickname: "A" } } },
  ];
  const feed = `<html><script>window.__INITIAL_STATE__=${JSON.stringify({ feed: { feeds: items } })}</script></html>`;
  const { plugin, storage } = harness({ feed });
  storage.set("options", new Map([
    ["hideVideos", true],
    ["blockedKeywords", "广告"],
  ]));
  const page = await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
    context,
  );
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].post.content.value, "正常笔记");
});

test("account login advertises only the SSR capabilities", async () => {
  const { plugin } = harness({ feed: loginHtml() });
  const result = await plugin.login.cookie.begin(
    { methodId: "cookie", origin: "https://www.xiaohongshu.com", flowId: "f", values: { cookie: "web_session=s; a1=a" } },
    loginContext,
  );
  assert.equal(JSON.stringify(result.value.capabilities["flare.datasource.post/v1"]), JSON.stringify(["detail"]));
});

test("feed mapping keeps interaction counts, redId handle, and entity token", async () => {
  const item = {
    id: NOTE_ID,
    modelType: "note",
    xsecToken: "feed-token",
    noteCard: {
      type: "normal",
      displayTitle: "带计数",
      user: { userId: "u1", nickname: "Alice", redId: "alice-red", avatar: "http://cdn.example/a.jpg" },
      interactInfo: { likedCount: "1.2万", commentCount: "3", shareCount: "5" },
    },
  };
  const feed = `<html><script>window.__INITIAL_STATE__=${JSON.stringify({ feed: { feeds: [item] } })}</script></html>`;
  const { plugin } = harness({ feed });
  const page = await plugin.capabilities.timeline.page(
    { timelineId: "recommend", page: { direction: "refresh", cursor: "", limit: 20 }, parameters: {} },
    context,
  );
  const post = page.items[0].post;
  assert.equal(post.favouritesCount, 12000);
  assert.equal(post.repliesCount, 3);
  assert.equal(post.repostsCount, 5);
  assert.equal(post.author.handle, "alice-red");
  assert.equal(post.entityToken, "feed-token");
});

test("note detail keeps interaction counts and accepts an unprefixed key", async () => {
  const html = `<html><script>window.__INITIAL_STATE__=${JSON.stringify({
    note: { noteDetailMap: { [NOTE_ID]: { note: {
      noteId: NOTE_ID, title: "标题", desc: "正文", time: 1700000000000,
      user: { userId: "u1", nickname: "Alice" },
      imageList: [{ urlDefault: "http://cdn.example/1.jpg" }],
      interactInfo: { likedCount: "10万+", commentCount: "42", shareCount: "7" },
    } } } },
  })}</script></html>`;
  const { plugin } = harness({ note: html });
  const result = await plugin.capabilities.post.detail({ key: { id: NOTE_ID, host: "www.xiaohongshu.com" } }, context);
  assert.equal(result.post.favouritesCount, 100000);
  assert.equal(result.post.repliesCount, 42);
  assert.equal(result.post.repostsCount, 7);
});

test("profile fields include IP location", async () => {
  const { plugin } = harness();
  const profile = await plugin.capabilities.profile.byId({ key: { id: "u1", host: "www.xiaohongshu.com" } }, context);
  assert.ok(profile.fields.some((field) => field.value.value === "上海"));
});

test("note detail and profile use a short local cache", async () => {
  const { plugin, requests } = harness();
  await plugin.capabilities.post.detail({ key: { id: `note:${NOTE_ID}`, host: "www.xiaohongshu.com" } }, context);
  await plugin.capabilities.post.detail({ key: { id: `note:${NOTE_ID}`, host: "www.xiaohongshu.com" } }, context);
  await plugin.capabilities.profile.byId({ key: { id: "u1", host: "www.xiaohongshu.com" } }, context);
  await plugin.capabilities.profile.byId({ key: { id: "u1", host: "www.xiaohongshu.com" } }, context);
  assert.equal(requests.length, 2, "one detail + one profile request; cache serves repeats");
});
