// ============================================================================
// 繁星 · 云端中转箱配置（Google Apps Script Web App）
// 将部署后得到的 https://script.google.com/macros/s/.../exec 填入下方引号内并推送到 GitHub，
// 永久 GitHub Pages 二维码（https://lee666eel-commits.github.io/fanxing-sky/card.html）即可直接免登录收件！
// ============================================================================
export const DEFAULT_CLOUD_API_URL = "https://script.google.com/macros/s/AKfycbwTrfDQW76MrX2ROt5dWkomkHWhnU1QRXI0W3HPygSphV3ehaB7YohNPEq7J44R5T2r/exec";

const STORAGE_KEY = "fanxing_cloud_api_url_v4";

export function normalizeCloudUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https:\/\//i.test(s) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(s)) {
    return s;
  }
  return "";
}

export function getCloudApiUrl() {
  try {
    const params = new URLSearchParams(location.search);
    const fromQuery = normalizeCloudUrl(params.get("api"));
    if (fromQuery) {
      localStorage.setItem(STORAGE_KEY, fromQuery);
      return fromQuery;
    }
  } catch (_) {}
  try {
    const fromStore = normalizeCloudUrl(localStorage.getItem(STORAGE_KEY));
    if (fromStore) return fromStore;
  } catch (_) {}
  return normalizeCloudUrl(DEFAULT_CLOUD_API_URL);
}

export function setCloudApiUrl(url) {
  const clean = normalizeCloudUrl(url);
  try {
    if (clean) localStorage.setItem(STORAGE_KEY, clean);
    else localStorage.removeItem(STORAGE_KEY);
  } catch (_) {}
  return clean;
}

export function isUsingDefaultCloudUrl() {
  const cur = getCloudApiUrl();
  const def = normalizeCloudUrl(DEFAULT_CLOUD_API_URL);
  return Boolean(cur && def && cur === def);
}

// Google Apps Script Web App requires text/plain to avoid CORS OPTIONS preflight!
export async function cloudPost(apiUrl, payload) {
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload),
    redirect: "follow"
  });
  const txt = await res.text();
  try {
    return JSON.parse(txt);
  } catch (_) {
    return { ok: false, error: "Invalid JSON response", status: res.status };
  }
}

export async function cloudGet(apiUrl, params = {}) {
  const u = new URL(apiUrl);
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  });
  u.searchParams.set("_t", String(Date.now()));
  const res = await fetch(u.toString(), {
    method: "GET",
    redirect: "follow",
    cache: "no-store"
  });
  const txt = await res.text();
  try {
    return JSON.parse(txt);
  } catch (_) {
    return { ok: false, error: "Invalid JSON response", status: res.status };
  }
}
