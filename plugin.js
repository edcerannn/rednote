/**
 * Xiaohongshu (RedNote) guest reader for Flare.
 *
 * HARD RULE — anti-detection is a product invariant, not a feature:
 * every guest request must look like a top-level browser navigation.
 *   - desktop Chrome User-Agent, no Referer, no forged auth headers
 *   - one request per user action; no automatic retries on login/captcha walls
 *   - no parallel requests, no background polling, no captcha bypass
 * Review AGENTS.md before changing any request, header, cookie or pacing code.
 *
 * Scope:
 * - anonymous explore feed, note detail and profile header (SSR)
 * - account login through Flare's WebCookie flow; account requests reuse the
 *   same SSR surfaces with the session cookies the WebView collected
 *
 * Still no JSON API, no x-s signature, no writes.
 * The web client serves these two surfaces as SSR HTML when the request looks
 * like a direct browser visit: a synthetic a1/webId cookie, a desktop UA, and
 * no Referer. Keep it that way; this file must stay boring and low-rate.
 */

const ORIGIN = "https://www.xiaohongshu.com";
const HOST = "www.xiaohongshu.com";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0";
const ANON_NAMESPACE = "anon";
const SEEN_NAMESPACE = "seen";
const TOKEN_NAMESPACE = "tokens";
const ANON_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SEEN_PER_CHANNEL = 400;
const STATE_MARKER = "window.__INITIAL_STATE__";

const CHANNELS = {
  recommend: "",
  fashion: "homefeed.fashion_v3",
  food: "homefeed.food_v3",
  cosmetics: "homefeed.cosmetics_v3",
  movie: "homefeed.movie_and_tv_v3",
  career: "homefeed.career_v3",
  love: "homefeed.love_v3",
  household: "homefeed.household_product_v3",
  gaming: "homefeed.gaming_v3",
  travel: "homefeed.travel_v3",
  fitness: "homefeed.fitness_v3",
};

const CAPABILITIES = {
  "flare.datasource.timeline/v1": ["page"],
  "flare.datasource.post/v1": ["detail"],
  "flare.datasource.profile/v1": ["byId", "byHandle"],
  "flare.datasource.account-capabilities/v1": ["negotiate"],
};

const MEMORY_ANON = { a1: "", createdAt: 0, cookies: {} };
const MEMORY_SEEN = new Map();
const MEMORY_TOKENS = new Map();
const MAX_TOKENS = 800;
const CACHE_NAMESPACE = "cache";
const DETAIL_TTL_MS = 10 * 60 * 1000;
const PROFILE_TTL_MS = 30 * 60 * 1000;

defineFlareSocialPlugin({
  detector: {
    async detect(request) {
      const origin = text(request && request.origin).toLowerCase();
      const host = origin.replace(/^https?:\/\//, "").split("/")[0];
      if (host === "xiaohongshu.com" || host.endsWith(".xiaohongshu.com")) {
        return {
          match: "exact",
          canonicalOrigin: ORIGIN,
          software: "Xiaohongshu",
        };
      }
      return { match: "none", canonicalOrigin: origin || ORIGIN };
    },
  },
  login: {
    cookie: {
      async begin(request, context) {
        return importCookieLogin(request, context);
      },
    },
  },
  capabilities: {
    accountCapabilities: {
      async negotiate() {
        return { capabilities: CAPABILITIES };
      },
    },
    timeline: {
      async page(request, context) {
        return loadExplore(request, context);
      },
    },
    post: {
      async detail(request, context) {
        return loadNoteDetail(request, context);
      },
    },
    profile: {
      async byId(request, context) {
        return loadProfile(request.key.id, context);
      },
      async byHandle(request, context) {
        return loadProfile(request.handle, context);
      },
    },
  },
});

async function loadExplore(request, context) {
  const timelineId = String(request.timelineId || "recommend");
  if (request.page.direction === "newer") {
    fail("Unsupported", "error.direction", "小红书时间线暂不支持更新方向的分页");
  }

  const channel = CHANNELS[timelineId] !== undefined
    ? CHANNELS[timelineId]
    : String(request.parameters && request.parameters.channel ? request.parameters.channel : "");

  const seen = await readSeen(channel);

  if (request.page.direction === "older") {
    // Exactly one request per "load more". SSR reshuffles and ignores our
    // cursor; if the sample is a replay, stop rather than fire a second one.
    const page = await loadExplorePage(channel, context);
    const fresh = [];
    const allIds = [];
    const collected = new Set();
    for (const item of page.items) {
      const id = item.post.key.id;
      allIds.push(id);
      if (seen.includes(id) || collected.has(id)) continue;
      collected.add(id);
      fresh.push(item);
    }
    await writeSeen(channel, seen.concat(allIds));
    return {
      items: fresh,
      olderCursor: String(nextCursor(request.page.cursor)),
      endReached: fresh.length === 0,
    };
  }

  const page = await loadExplorePage(channel, context);
  // Seed the dedupe set from refresh too, otherwise the first "older" page is
  // just a replay of the same SSR snapshot.
  await writeSeen(channel, seen.concat(page.items.map((item) => item.post.key.id)));
  return {
    items: page.items,
    olderCursor: "1",
    endReached: false,
  };
}

const OPTION_NAMESPACE = "options";
const DEFAULT_OPTIONS = { hideVideos: false, blockedKeywords: [] };

async function readOptions() {
  try {
    const snapshot = await flare.storage.open(OPTION_NAMESPACE).read();
    const values = asObject(snapshot && snapshot.values) || {};
    const rawKeywords = text(values.blockedKeywords);
    const blockedKeywords = rawKeywords
      .split(/[\r\n,，]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 64);
    return {
      hideVideos: values.hideVideos === true,
      blockedKeywords,
    };
  } catch (_) {
    return DEFAULT_OPTIONS;
  }
}

function keepFeedItem(raw, options) {
  const item = asObject(raw);
  if (!item) return false;
  const card = asObject(item.noteCard);
  if (!card) return false;
  if (options.hideVideos && text(card.type).toLowerCase() === "video") return false;
  if (options.blockedKeywords.length > 0) {
    const title = text(card.displayTitle).toLowerCase();
    if (title && options.blockedKeywords.some((keyword) => title.includes(keyword))) return false;
  }
  return true;
}

async function loadExplorePage(channel, context) {
  const state = await fetchExploreState(channel, context);
  const feeds = asArray(state && state.feed && state.feed.feeds);
  const options = await readOptions();
  const fetchedAt = new Date().toISOString();
  const tokens = {};
  const items = [];
  for (const raw of feeds) {
    if (!keepFeedItem(raw, options)) continue;
    const item = mapFeedItem(raw, fetchedAt, tokens);
    if (item) items.push(item);
  }
  await rememberTokens(tokens);
  return { items, tokens };
}

async function loadNoteDetail(request, context) {
  const parsed = parseNoteKey(request.key.id);
  if (!parsed) {
    fail("NotFound", "error.noteKey", "无法识别这条小红书笔记");
  }

  const token = parsed.token || (await readToken(parsed.id));
  const cached = await readCache("detail:" + parsed.id, DETAIL_TTL_MS);
  if (cached && (!token || cached.token === token) && asObject(cached.post)) {
    return { post: cached.post };
  }
  const state = await fetchPageState(
    "/explore/" + encodeURIComponent(parsed.id),
    token ? { xsec_token: token, xsec_source: "pc_feed" } : {},
    context,
  );

  if (asObject(state && state.login) && !asObject(state && state.note)) {
    fail("AuthenticationRequired", "error.loginRequired", "小红书要求登录后才能继续浏览，请稍后再试或使用账号");
  }

  const detailMap = asObject(state && state.note && state.note.noteDetailMap);
  const entry = detailMap ? asObject(detailMap[parsed.id]) : null;
  const note = asObject(entry && entry.note);
  if (!note) {
    fail("NotFound", "error.noteUnavailable", "这条笔记暂时无法浏览，可能已被删除或需要登录");
  }

  const post = mapNote(note, parsed.id, token);
  if (!post) {
    fail("InvalidResponse", "error.invalidNote", "小红书返回的笔记格式无法识别");
  }
  await writeCache("detail:" + parsed.id, { token, post });
  return { post };
}

async function loadProfile(id, context) {
  const handle = String(id || "").trim();
  if (!handle) fail("NotFound", "error.profileEmpty", "缺少用户 ID");
  const cached = await readCache("profile:" + handle, PROFILE_TTL_MS);
  if (cached && asObject(cached.profile)) return cached.profile;
  const state = await fetchPageState("/user/profile/" + encodeURIComponent(handle), {}, context);
  const user = asObject(state && state.user);
  const page = asObject(user && user.userPageData);
  const info = asObject(page && page.basicInfo);
  if (!page || !info || !text(info.nickname).trim()) {
    fail("NotFound", "error.profileUnavailable", "这个用户暂时无法查看");
  }
  const profile = mapProfile(page, handle, context.locale);
  await writeCache("profile:" + handle, { profile });
  return profile;
}

function mapProfile(page, id, locale) {
  const info = asObject(page.basicInfo) || {};
  const interactions = asArray(page.interactions);
  const countOf = (type) => {
    for (const raw of interactions) {
      const item = asObject(raw);
      if (item && text(item.type) === type) return parseHumanCount(text(item.count));
    }
    return undefined;
  };
  const avatar = toHttps(text(info.images) || text(info.imageb));
  const desc = text(info.desc).trim();
  const redId = text(info.redId).trim();
  const zh = String(locale || "").toLowerCase().startsWith("zh");
  const fields = [];
  const ipLocation = text(info.ipLocation).trim();
  if (ipLocation) fields.push({ name: zh ? "IP 属地" : "Location", value: { format: "plain", value: ipLocation } });
  const gender = Number(info.gender);
  if (gender === 1 || gender === 2) {
    fields.push({ name: zh ? "性别" : "Gender", value: { format: "plain", value: gender === 1 ? (zh ? "男" : "Male") : (zh ? "女" : "Female") } });
  }
  return {
    key: { id, host: HOST },
    handle: redId || id,
    displayName: text(info.nickname).trim() || redId || id,
    ...(avatar ? { avatarUrl: avatar } : {}),
    ...(desc ? { description: { format: "plain", value: desc } } : {}),
    url: ORIGIN + "/user/profile/" + encodeURIComponent(id),
    ...(countOf("fans") !== undefined ? { followersCount: countOf("fans") } : {}),
    ...(countOf("follows") !== undefined ? { followingCount: countOf("follows") } : {}),
    ...(positiveInt(page.posted) ? { postsCount: positiveInt(page.posted) } : {}),
    ...(fields.length ? { fields } : {}),
  };
}

function postCounts(interact) {
  const liked = parseHumanCount(text(interact && interact.likedCount));
  const replies = parseHumanCount(text(interact && interact.commentCount));
  const reposts = parseHumanCount(text(interact && interact.shareCount));
  return {
    ...(liked !== undefined ? { favouritesCount: liked } : {}),
    ...(replies !== undefined ? { repliesCount: replies } : {}),
    ...(reposts !== undefined ? { repostsCount: reposts } : {}),
  };
}

function parseHumanCount(value) {
  const raw = String(value || "").trim().replace(/\+$/, "");
  if (!raw) return undefined;
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*(万|千|亿|w|k)?$/i.exec(raw);
  if (!match) return undefined;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return undefined;
  const unit = (match[2] || "").toLowerCase();
  const multiplier = unit === "亿" ? 1e8 : unit === "万" || unit === "w" ? 1e4 : unit === "千" || unit === "k" ? 1e3 : 1;
  return Math.round(number * multiplier);
}

/* ------------------------------------------------------------------ */
/* SSR state                                                          */
/* ------------------------------------------------------------------ */

async function fetchExploreState(channel, context) {
  const account = context.scope === "account" || context.scope === "login";
  const params = channel ? { channel_id: channel } : account ? { m_source: "pwa" } : {};
  const state = await fetchPageState("/explore", params, context);
  const feed = asObject(state && state.feed);
  if (!feed) {
    if (asObject(state && state.login)) {
      fail("AuthenticationRequired", "error.loginRequired", "小红书要求登录后才能继续浏览，请稍后再试或使用账号");
    }
    fail("InvalidResponse", "error.invalidState", "小红书没有返回推荐流");
  }
  const feeds = feed.feeds;
  if (!Array.isArray(feeds)) {
    if (asObject(state && state.login)) {
      fail("AuthenticationRequired", "error.loginRequired", "小红书要求登录后才能继续浏览，请稍后再试或使用账号");
    }
    fail("InvalidResponse", "error.invalidState", "小红书没有返回推荐流");
  }
  if (feeds.length === 0) {
    if (asObject(state && state.login)) {
      fail("AuthenticationRequired", "error.loginRequired", "小红书要求登录后才能继续浏览，请稍后再试或使用账号");
    }
    fail("InvalidResponse", "error.emptyFeed", "小红书返回了空的推荐流");
  }
  return state;
}

async function importCookieLogin(request, context) {
  const raw = text(request && request.values && request.values.cookie).trim();
  const cookies = parseCookieHeader(raw);
  if (!cookies.some((cookie) => cookie.name === "web_session")) {
    fail("Validation", "error.cookieSession", "Cookie 里缺少 web_session");
  }

  let state;
  try {
    // Desktop UA: the Cookie is expected to come from a desktop browser session.
    state = await fetchPageState("/explore", {}, context, { cookies, userAgent: USER_AGENT });
  } catch (error) {
    const code = asObject(error) && error.code;
    if (code === "AuthenticationRequired" || code === "Remote" || code === "InvalidResponse") {
      fail("Validation", "error.cookieInvalid", "Cookie 无效或已过期");
    }
    throw error;
  }

  const success = await loginSuccessFromState(state, cookies, USER_AGENT, context);
  if (!success) fail("Validation", "error.cookieInvalid", "Cookie 无效或已过期");
  return success;
}

function parseCookieHeader(raw) {
  const result = [];
  const seen = new Set();
  const cleaned = String(raw || "").replace(/^\s*cookie:\s*/i, "");
  for (const part of cleaned.split(";")) {
    const pair = part.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name || !value || seen.has(name)) continue;
    seen.add(name);
    result.push({ name, value });
  }
  return result;
}

async function loginSuccessFromState(state, cookies, userAgent, context) {
  const user = asObject(state && state.user);
  if (!user) return null;
  const info = asObject(user.userInfo) || {};
  const pageInfo = asObject(user.userPageData && user.userPageData.basicInfo) || {};
  const userId = text(info.userId) || text(pageInfo.userId) || text(user.userId);
  if (!userId) return null;

  const a1 = cookieValue(cookies, "a1");
  const webId = a1 ? await flare.crypto.md5(a1) : cookieValue(cookies, "webId");
  return {
    type: "success",
    value: {
      accountId: userId,
      origin: context.origin,
      credential: { cookies, a1, webId, userAgent },
      profile: mapLoginProfile(info, pageInfo, userId),
      capabilities: CAPABILITIES,
    },
  };
}

function mapLoginProfile(info, pageInfo, id) {
  const redId = text(info.redId) || text(pageInfo.redId);
  const nickname = text(info.nickname) || text(pageInfo.nickname) || redId || id;
  const avatar = toHttps(text(info.images) || text(info.imageb) || text(pageInfo.images));
  const desc = text(info.desc) || text(pageInfo.desc);
  return {
    key: { id, host: HOST },
    handle: redId || id,
    displayName: nickname,
    ...(avatar ? { avatarUrl: avatar } : {}),
    ...(desc ? { description: { format: "plain", value: desc } } : {}),
    url: ORIGIN + "/user/profile/" + encodeURIComponent(id),
  };
}


function cookieValue(cookies, name) {
  for (const cookie of asArray(cookies)) {
    if (cookie && cookie.name === name) return text(cookie.value);
  }
  return "";
}

function sanitizeUserAgent(value) {
  const clean = String(value || "").trim();
  if (!clean || clean.length > 1024 || /[\u0000-\u001f\u007f]/.test(clean)) return "";
  return clean;
}

async function resolveSession(context, override) {
  if (override && Array.isArray(override.cookies)) {
    return {
      kind: "login",
      cookies: override.cookies,
      userAgent: override.userAgent || USER_AGENT,
    };
  }
  if (context.scope === "account" && context.credentialAvailable) {
    const credential = await readAccountCredential();
    return {
      kind: "account",
      cookies: credential.cookies,
      userAgent: credential.userAgent,
      value: credential.value,
      snapshot: credential.snapshot,
    };
  }
  const anon = await ensureAnonSession();
  return {
    kind: "anon",
    cookies: cookieArray(anon),
    userAgent: USER_AGENT,
    anon,
  };
}

async function readAccountCredential() {
  let snapshot;
  try {
    snapshot = await flare.credential.read({ withRevision: true });
  } catch (_) {
    snapshot = await flare.credential.read();
  }
  const value = snapshot && typeof snapshot === "object" && "value" in snapshot
    ? snapshot.value
    : snapshot;
  const stored = asObject(value) || {};
  const cookies = parseCredentialCookies(stored.cookies);
  if (!cookies.some((cookie) => cookie.name === "web_session")) {
    fail("AuthenticationRequired", "error.loginRequired", "小红书登录已过期，请重新登录");
  }
  return {
    cookies,
    userAgent: sanitizeUserAgent(text(stored.userAgent)) || USER_AGENT,
    value: stored,
    snapshot,
  };
}

function parseCredentialCookies(value) {
  const result = [];
  const seen = new Set();
  if (Array.isArray(value)) {
    for (const raw of value) {
      const cookie = asObject(raw);
      if (!cookie) continue;
      const name = text(cookie.name).trim();
      const content = text(cookie.value);
      if (!name || !content || seen.has(name)) continue;
      seen.add(name);
      result.push({ name, value: content });
    }
  } else if (asObject(value)) {
    for (const name of Object.keys(value)) {
      const content = text(value[name]);
      if (!name || !content) continue;
      result.push({ name, value: content });
    }
  }
  return result;
}

async function persistSessionCookies(session, headers, context) {
  if (session.kind === "anon") {
    await syncResponseCookies(headers, session.anon);
    return;
  }
  if (session.kind !== "account") return;
  const updates = parseSetCookiePairs(headers);
  if (updates.length === 0) return;
  const merged = mergeCookiePairs(session.cookies, updates);
  if (sameCookiePairs(session.cookies, merged)) return;

  const next = { ...session.value, cookies: merged };
  const a1 = cookieValue(merged, "a1");
  if (a1) {
    next.a1 = a1;
    next.webId = await flare.crypto.md5(a1);
  }
  try {
    if (session.snapshot && typeof session.snapshot.revision === "string") {
      const replaced = await flare.credential.replace(next, {
        expectedRevision: session.snapshot.revision,
      });
      if (!replaced) return;
    } else {
      await flare.credential.replace(next);
    }
    session.value = next;
    session.cookies = merged;
  } catch (_) {
    /* best effort: a failed cookie sync must not break the page load */
  }
}

function parseSetCookiePairs(headers) {
  const map = asObject(headers) || {};
  const result = [];
  for (const headerName of Object.keys(map)) {
    if (headerName.toLowerCase() !== "set-cookie") continue;
    const values = Array.isArray(map[headerName]) ? map[headerName] : [map[headerName]];
    for (const raw of values) {
      const pair = String(raw || "").split(";", 1)[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!name || name.length > 64 || /[\s\u0000-\u001f]/.test(name)) continue;
      if (!value || /max-age=0/i.test(String(raw))) continue;
      result.push({ name, value });
    }
  }
  return result;
}

function mergeCookiePairs(existing, updates) {
  const map = new Map();
  for (const cookie of asArray(existing)) map.set(cookie.name, cookie.value);
  for (const cookie of asArray(updates)) map.set(cookie.name, cookie.value);
  return [...map.entries()].map(([name, value]) => ({ name, value }));
}

function sameCookiePairs(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index].name !== right[index].name || left[index].value !== right[index].value) return false;
  }
  return true;
}

async function fetchPageState(path, params, context, override) {
  const session = await resolveSession(context, override);
  const query = buildQuery(params);
  const url = ORIGIN + path + (query ? "?" + query : "");

  let response;
  try {
    response = await flare.http.request({
      method: "GET",
      url,
      cookies: session.cookies,
      headers: {
        "User-Agent": session.userAgent || USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
  } catch (error) {
    if (asObject(error) && error.code === "host.unavailable") {
      fail("Network", "error.network", "暂时无法连接小红书");
    }
    throw error;
  }

  await persistSessionCookies(session, response.headers, context);

  if (response.status === 429) {
    const retryAfterSeconds = parseRetryAfter(response.headers);
    throw flare.error({
      code: "RateLimited",
      message: { key: "error.rateLimited", fallback: "小红书请求过于频繁，请稍后再试" },
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
  }
  if (response.status === 401 || response.status === 403) {
    fail("Remote", "error.blocked", "小红书拒绝了这次请求，请稍后再试");
  }
  if (response.status < 200 || response.status >= 300) {
    fail("Remote", "error.httpStatus", "小红书返回了异常状态（{status}）", { status: response.status });
  }

  const finalUrl = String(response.url || "");
  if (finalUrl.includes("/login")) {
    fail("AuthenticationRequired", "error.loginRequired", "小红书要求登录后才能继续浏览，请稍后再试或使用账号");
  }
  if (finalUrl.includes("error_code=300031")) {
    fail("NotFound", "error.noteUnavailable", "这条笔记暂时无法浏览，可能已被删除或需要登录");
  }
  if (finalUrl.includes("/404/sec_")) {
    fail("Remote", "error.verify", "小红书触发了安全验证，请稍后再试");
  }

  const state = extractInitialState(response.body);
  if (!state) {
    fail("InvalidResponse", "error.emptyState", "小红书页面没有返回可解析的内容");
  }
  return state;
}

function extractInitialState(html) {
  if (typeof html !== "string" || !html) return null;
  const markerIndex = html.indexOf(STATE_MARKER);
  if (markerIndex < 0) return null;

  let start = markerIndex + STATE_MARKER.length;
  while (start < html.length && (html[start] === " " || html[start] === "=" || html[start] === "\n" || html[start] === "\r" || html[start] === "\t")) {
    start += 1;
  }
  if (html[start] !== "{") return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = index + 1;
        break;
      }
    }
  }
  if (end < 0) return null;

  const raw = sanitizeJsValue(html.slice(start, end));
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

/** Rewrites bare JS tokens (undefined/NaN/Infinity) outside strings to null. */
const JS_VALUE_REWRITES = [
  { pattern: /^new\s+Map\s*\(\s*\[\s*\]\s*\)/, replacement: "{}" },
  { pattern: /^new\s+Map\s*\(\s*\)/, replacement: "{}" },
  { pattern: /^new\s+Set\s*\(\s*\[\s*\]\s*\)/, replacement: "[]" },
  { pattern: /^new\s+Set\s*\(\s*\)/, replacement: "[]" },
];

function sanitizeJsValue(source) {
  const tokens = ["-Infinity", "undefined", "Infinity", "NaN"];
  let out = "";
  let inString = false;
  let escaped = false;
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      index += 1;
      continue;
    }
    let matched = "";
    let replacement = "null";
    for (const rewrite of JS_VALUE_REWRITES) {
      const hit = rewrite.pattern.exec(source.slice(index));
      if (hit) {
        matched = hit[0];
        replacement = rewrite.replacement;
        break;
      }
    }
    if (!matched) {
      for (const token of tokens) {
        if (source.startsWith(token, index) && isTokenBoundary(source, index, token.length)) {
          matched = token;
          break;
        }
      }
    }
    if (matched) {
      out += replacement;
      index += matched.length;
    } else {
      out += ch;
      index += 1;
    }
  }
  return out;
}

function isTokenBoundary(source, start, length) {
  const before = start === 0 ? "" : source[start - 1];
  const after = source[start + length] || "";
  return !isIdentifierChar(before) && !isIdentifierChar(after);
}

function isIdentifierChar(ch) {
  return !!ch && /[A-Za-z0-9_$]/.test(ch);
}

/* ------------------------------------------------------------------ */
/* Anonymous session                                                  */
/* ------------------------------------------------------------------ */

async function ensureAnonSession() {
  const now = Date.now();
  let a1 = "";
  let createdAt = 0;
  let cookies = {};

  try {
    const snapshot = await flare.storage.open(ANON_NAMESPACE).read();
    const values = asObject(snapshot && snapshot.values) || {};
    a1 = typeof values.a1 === "string" ? values.a1 : "";
    createdAt = Number(values.createdAt) || 0;
    cookies = asObject(values.cookies) || {};
  } catch (_) {
    a1 = MEMORY_ANON.a1;
    createdAt = MEMORY_ANON.createdAt;
    cookies = { ...MEMORY_ANON.cookies };
  }

  if (typeof cookies.a1 === "string" && cookies.a1) a1 = cookies.a1;

  if (!a1 || now - createdAt > ANON_TTL_MS) {
    a1 = await generateA1();
    createdAt = now;
    cookies = {};
    MEMORY_ANON.a1 = a1;
    MEMORY_ANON.createdAt = createdAt;
    MEMORY_ANON.cookies = cookies;
    try {
      await flare.storage.open(ANON_NAMESPACE).write({ set: { a1, createdAt, cookies } });
    } catch (_) {
      /* storage is best effort; the in-memory session still works this run */
    }
  } else {
    MEMORY_ANON.a1 = a1;
    MEMORY_ANON.createdAt = createdAt;
    MEMORY_ANON.cookies = cookies;
  }

  const webId = await flare.crypto.md5(a1);
  return { a1, webId, createdAt, cookies };
}

function cookieArray(anon) {
  const list = [
    { name: "a1", value: anon.a1 },
    { name: "webId", value: anon.webId },
  ];
  for (const name of Object.keys(anon.cookies || {})) {
    if (name === "a1" || name === "webId") continue;
    const value = anon.cookies[name];
    if (typeof value !== "string" || !value) continue;
    list.push({ name, value });
    if (list.length >= 32) break;
  }
  return list;
}

async function syncResponseCookies(headers, anon) {
  const map = asObject(headers) || {};
  let changed = false;
  for (const headerName of Object.keys(map)) {
    if (headerName.toLowerCase() !== "set-cookie") continue;
    const values = Array.isArray(map[headerName]) ? map[headerName] : [map[headerName]];
    for (const raw of values) {
      const pair = String(raw || "").split(";", 1)[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!name || name.length > 64 || /[\s\u0000-\u001f]/.test(name)) continue;
      if (!value || /max-age=0/i.test(String(raw))) continue;
      if (anon.cookies[name] !== value) {
        anon.cookies[name] = value;
        changed = true;
      }
      if (name === "a1" && value !== anon.a1) {
        anon.a1 = value;
        anon.webId = await flare.crypto.md5(value);
        changed = true;
      }
    }
  }
  if (!changed) return;
  MEMORY_ANON.cookies = anon.cookies;
  MEMORY_ANON.a1 = anon.a1;
  try {
    await flare.storage.open(ANON_NAMESPACE).write({
      set: { a1: anon.a1, cookies: anon.cookies, createdAt: anon.createdAt },
    });
  } catch (_) {
    /* best effort */
  }
}

async function generateA1() {
  const timestampHex = Math.floor(Date.now()).toString(16);
  // randomHex(n) returns 2n hex characters: consume one byte per character so
  // the token uses the full [a-z0-9] alphabet a browser-issued a1 would use.
  const randomHex = String(await flare.crypto.randomHex(30));
  const charset = "abcdefghijklmnopqrstuvwxyz0123456789";
  let randomPart = "";
  for (let index = 0; index < 30; index += 1) {
    const pair = randomHex.slice(index * 2, index * 2 + 2);
    const byte = parseInt(pair || "0", 16) || 0;
    randomPart += charset.charAt(byte % charset.length);
  }
  const base = timestampHex + randomPart + "50000";
  const crc = crc32(base);
  return (base + String(crc)).slice(0, 52);
}

function crc32(value) {
  let crc = 0xffffffff;
  for (let index = 0; index < value.length; index += 1) {
    crc ^= value.charCodeAt(index) & 0xff;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------ */
/* Mapping                                                            */
/* ------------------------------------------------------------------ */

function mapFeedItem(raw, fetchedAt, tokens) {
  const item = asObject(raw);
  if (!item) return null;
  const modelType = text(item.modelType);
  if (modelType && modelType !== "note") return null;
  const card = asObject(item.noteCard);
  if (!card) return null;

  const id = text(item.id) || text(card.noteId);
  if (!id || !/^[0-9a-f]{16,32}$/i.test(id)) return null;

  const token = text(item.xsecToken) || text(card.xsecToken);
  if (token && tokens) tokens[id] = token;
  const keyId = "note:" + id;
  const cover = pickCover(card.cover);
  const title = text(card.displayTitle).trim();
  const author = mapUser(card.user);
  const interact = asObject(card.interactInfo) || {};

  const media = cover
    ? [{
        id: id + "-cover",
        type: "image",
        url: cover,
        previewUrl: cover,
        ...(positiveInt(card.cover && card.cover.width) ? { width: positiveInt(card.cover.width) } : {}),
        ...(positiveInt(card.cover && card.cover.height) ? { height: positiveInt(card.cover.height) } : {}),
      }]
    : undefined;

  return {
    type: "post",
    post: {
      key: { id: keyId, host: HOST },
      ...(author ? { author } : {}),
      createdAt: timestampToIso(noteIdTimestamp(id)) || fetchedAt,
      content: { format: "plain", value: title || "（无标题）" },
      ...(media ? { media } : {}),
      ...postCounts(interact),
      ...(token ? { entityToken: token } : {}),
      detailType: "post",
      url: noteUrl(id, token),
    },
  };
}

function mapNote(note, id, token) {
  const title = text(note.title).trim();
  const desc = text(note.desc).trim();
  const body = [title, desc].filter(Boolean).join("\n\n") || "（无正文）";
  const author = mapUser(note.user);
  const interact = asObject(note.interactInfo) || {};
  const createdAt = timestampToIso(note.time) || new Date().toISOString();

  const media = [];
  const images = asArray(note.imageList);
  const video = asObject(note.video);
  const videoInfo = video ? pickVideo(video) : null;

  if (videoInfo) {
    // A video note's imageList is only its cover; do not show the same frame twice.
    const cover = images.length > 0 ? pickImage(asObject(images[0])) : "";
    media.push({
      id: id + "-video",
      type: "video",
      url: videoInfo.url,
      ...(cover ? { previewUrl: cover } : {}),
      ...(videoInfo.width ? { width: videoInfo.width } : {}),
      ...(videoInfo.height ? { height: videoInfo.height } : {}),
      ...(positiveInt(video && video.capa && video.capa.duration)
        ? { durationMillis: positiveInt(video.capa.duration) * 1000 }
        : {}),
    });
  } else {
    for (const raw of images.slice(0, 100)) {
      const image = asObject(raw);
      const url = pickImage(image);
      if (!url) continue;
      media.push({
        id: id + "-" + media.length,
        type: "image",
        url,
        previewUrl: url,
        ...(positiveInt(image && image.width) ? { width: positiveInt(image.width) } : {}),
        ...(positiveInt(image && image.height) ? { height: positiveInt(image.height) } : {}),
      });
    }
  }

  return {
    key: { id: "note:" + id, host: HOST },
    ...(author ? { author } : {}),
    createdAt,
    content: { format: "plain", value: body },
    ...(media.length ? { media: media.slice(0, 100) } : {}),
    ...postCounts(interact),
    ...(token ? { entityToken: token } : {}),
    detailType: "post",
    url: noteUrl(id, token),
  };
}

function mapUser(raw) {
  const user = asObject(raw);
  if (!user) return undefined;
  const id = text(user.userId).trim();
  if (!id) return undefined;
  const name = text(user.nickname).trim() || text(user.nickName).trim() || id;
  const redId = text(user.redId).trim();
  const avatar = toHttps(text(user.avatar));
  return {
    key: { id, host: HOST },
    handle: redId || id,
    displayName: name,
    ...(avatar ? { avatarUrl: avatar } : {}),
    url: ORIGIN + "/user/profile/" + encodeURIComponent(id),
  };
}

function pickCover(cover) {
  const value = asObject(cover);
  if (!value) return "";
  const direct = toHttps(text(value.urlDefault)) || toHttps(text(value.url)) || toHttps(text(value.urlPre));
  if (direct) return direct;
  for (const raw of asArray(value.infoList)) {
    const info = asObject(raw);
    if (info && text(info.imageScene) === "WB_DFT") {
      const url = toHttps(text(info.url));
      if (url) return url;
    }
  }
  return "";
}

function pickImage(image) {
  const value = asObject(image);
  if (!value) return "";
  const direct = toHttps(text(value.urlDefault)) || toHttps(text(value.url)) || toHttps(text(value.urlPre));
  if (direct) return direct;
  for (const raw of asArray(value.infoList)) {
    const info = asObject(raw);
    if (info && text(info.imageScene) === "WB_DFT") {
      const url = toHttps(text(info.url));
      if (url) return url;
    }
  }
  return "";
}

function pickVideo(video) {
  const streams = asObject(video && video.media && video.media.stream);
  if (!streams) return null;
  let best = null;
  let bestScore = -1;
  for (const codec of ["h264", "h265", "av1"]) {
    for (const raw of asArray(streams[codec])) {
      const stream = asObject(raw);
      const url = toHttps(text(stream && stream.masterUrl));
      if (!url) continue;
      const score = positiveInt(stream && stream.size) || positiveInt(stream && stream.height) || 0;
      if (score > bestScore) {
        best = {
          url,
          width: positiveInt(stream && stream.width),
          height: positiveInt(stream && stream.height),
        };
        bestScore = score;
      }
    }
  }
  return best;
}

function noteUrl(id, token) {
  const base = ORIGIN + "/explore/" + encodeURIComponent(id);
  return token ? base + "?xsec_token=" + encodeURIComponent(token) + "&xsec_source=pc_feed" : base;
}

function parseNoteKey(value) {
  const raw = String(value || "");
  const match = /^note:([0-9a-fA-F]{16,32})(?::(.+))?$/.exec(raw);
  if (match) return { id: match[1], token: match[2] || "" };
  if (/^[0-9a-fA-F]{16,32}$/.test(raw)) return { id: raw, token: "" };
  return null;
}

/* ------------------------------------------------------------------ */
/* Seen set + helpers                                                 */
/* ------------------------------------------------------------------ */

async function rememberTokens(tokens) {
  const entries = Object.entries(tokens || {}).filter(([, token]) => typeof token === "string" && token);
  if (entries.length === 0) return;
  for (const [id, token] of entries) MEMORY_TOKENS.set(id, token);
  try {
    const store = flare.storage.open(TOKEN_NAMESPACE);
    const snapshot = await store.read();
    const existing = asObject(snapshot && snapshot.values) || {};
    const merged = { ...existing };
    for (const [id, token] of entries) merged[id] = token;
    const keys = Object.keys(merged);
    const remove = keys.length > MAX_TOKENS ? keys.slice(0, keys.length - MAX_TOKENS) : [];
    await store.write({
      set: Object.fromEntries(entries),
      ...(remove.length ? { remove } : {}),
    });
  } catch (_) {
    /* storage is best effort; memory still covers this runtime */
  }
}

async function readToken(id) {
  if (MEMORY_TOKENS.has(id)) return MEMORY_TOKENS.get(id);
  try {
    const snapshot = await flare.storage.open(TOKEN_NAMESPACE).read([id]);
    const values = asObject(snapshot && snapshot.values) || {};
    return typeof values[id] === "string" ? values[id] : "";
  } catch (_) {
    return "";
  }
}

async function readCache(key, ttlMs) {
  try {
    const snapshot = await flare.storage.open(CACHE_NAMESPACE).read([key]);
    const values = asObject(snapshot && snapshot.values) || {};
    const entry = asObject(values[key]);
    if (!entry) return null;
    const at = Number(entry.at);
    if (!Number.isFinite(at) || Date.now() - at > ttlMs) return null;
    return entry;
  } catch (_) {
    return null;
  }
}

async function writeCache(key, value) {
  try {
    await flare.storage.open(CACHE_NAMESPACE).write({
      set: { [key]: { at: Date.now(), ...value } },
    });
  } catch (_) {
    /* cache is best effort */
  }
}

async function readSeen(channel) {
  const key = channel || "recommend";
  const memory = MEMORY_SEEN.get(key);
  try {
    const snapshot = await flare.storage.open(SEEN_NAMESPACE).read([key]);
    const values = asObject(snapshot && snapshot.values) || {};
    const stored = asArray(values[key]).map(String);
    if (stored.length) return stored;
  } catch (_) {
    /* fall through to memory */
  }
  return memory ? memory.slice() : [];
}

async function writeSeen(channel, ids) {
  const key = channel || "recommend";
  const bounded = ids.slice(-MAX_SEEN_PER_CHANNEL);
  MEMORY_SEEN.set(key, bounded);
  try {
    await flare.storage.open(SEEN_NAMESPACE).write({ set: { [key]: bounded } });
  } catch (_) {
    /* best effort */
  }
}

function nextCursor(cursor) {
  const value = Number(cursor);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) + 1 : 1;
}

function buildQuery(params) {
  const parts = [];
  for (const key of Object.keys(params || {}).sort()) {
    const value = params[key];
    if (value === undefined || value === null || value === "") continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
  }
  return parts.join("&");
}

function parseRetryAfter(headers) {
  const map = asObject(headers) || {};
  for (const name of Object.keys(map)) {
    if (name.toLowerCase() !== "retry-after") continue;
    const values = Array.isArray(map[name]) ? map[name] : [map[name]];
    const raw = text(values[0]).trim();
    if (!/^\d+$/.test(raw)) return undefined;
    const seconds = Number(raw);
    return seconds >= 0 && seconds <= 604800 ? seconds : undefined;
  }
  return undefined;
}

/** XHS note ids are Mongo-style ObjectIds: the first 8 hex digits are Unix seconds. */
function noteIdTimestamp(id) {
  if (!/^[0-9a-f]{24}$/i.test(id)) return 0;
  const seconds = parseInt(id.slice(0, 8), 16);
  if (!Number.isFinite(seconds) || seconds < 1_000_000_000 || seconds > 4_000_000_000) return 0;
  return seconds * 1000;
}

function timestampToIso(value) {
  const millis = Number(value);
  if (!Number.isFinite(millis) || millis <= 0) return "";
  try {
    return new Date(millis).toISOString();
  } catch (_) {
    return "";
  }
}

function toHttps(value) {
  const raw = text(value).trim();
  if (!raw) return "";
  if (raw.startsWith("https://")) return raw;
  if (raw.startsWith("http://")) return "https://" + raw.slice("http://".length);
  if (raw.startsWith("//")) return "https:" + raw;
  return "";
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function text(value) {
  return value === undefined || value === null ? "" : String(value);
}

function positiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

function fail(code, key, fallback, extra) {
  throw flare.error({
    code,
    message: { key, fallback, ...(extra ? { args: extra } : {}) },
  });
}
