import { connectSettings } from "./sdk.mjs";

const DEFAULTS = { hideVideos: false, blockedKeywords: "" };
const hideVideos = document.querySelector("#hideVideos");
const keywords = document.querySelector("#blockedKeywords");
const save = document.querySelector("#save");
const status = document.querySelector("#status");
let store;
let snapshot;

function setStatus(text) { status.textContent = text; }

try {
  const sdk = await connectSettings();
  store = sdk.storage.open("options");
  snapshot = await store.read();
  hideVideos.checked = typeof snapshot.values.hideVideos === "boolean" ? snapshot.values.hideVideos : DEFAULTS.hideVideos;
  keywords.value = typeof snapshot.values.blockedKeywords === "string" ? snapshot.values.blockedKeywords : DEFAULTS.blockedKeywords;
} catch (error) {
  save.disabled = true;
  setStatus("无法连接 Flare 设置桥接：" + (error?.message ?? String(error)));
}

async function persist(patch, message) {
  if (!store) return;
  save.disabled = true;
  try {
    const result = await store.write({ set: patch }, { expectedRevision: snapshot.revision });
    snapshot = { values: { ...snapshot.values, ...patch }, revision: result.revision };
    setStatus(message);
  } catch (error) {
    if (error?.code === "storage.conflict") {
      snapshot = await store.read();
      setStatus("设置已在别处更改，已重新加载。");
    } else {
      setStatus(error?.message ?? "保存失败");
    }
  } finally {
    save.disabled = false;
  }
}

hideVideos?.addEventListener("change", () => persist({ hideVideos: hideVideos.checked }, "已保存"));
save?.addEventListener("click", () => persist({ blockedKeywords: keywords.value.trim() }, "已保存"));
