/**
 * ============================================================================
 * 繁星 · 初一星事卡云端中转箱（Google Sheets + Apps Script Web App）
 * ============================================================================
 * 作用：
 * 1. 学生/老师在任何网络（4G/5G/校园 Wi-Fi）扫 GitHub Pages 二维码即可免登录提交星事卡；
 * 2. 第 1 次发送通过 LockService 原子加锁，从 50 套星象中分配全班绝对不重复的专属星象；
 * 3. 第 2 次发送将公开星事卡写入 PublicCards 表，将录音自动分块存入 AudioChunks 表，
 *    将「对老师说悄悄话」严格隔离写入 PrivateWhispers 表（公开列表接口绝不返回悄悄话内容）；
 * 4. 教师电脑端打开主控页（GitHub Pages 或本机），每 4 秒自动抓取最新卡片上墙与播放录音。
 *
 * 部署步骤（只需 2 分钟）：
 * 1. 新建一份 Google 表格（例如命名「繁星初一星事卡收集箱」）；
 * 2. 顶部菜单点「扩展程序」→「Apps Script」；
 * 3. 删除默认代码，全选粘贴本文件全部内容，按 Ctrl+S 保存；
 * 4. 右上角点「部署」→「新建部署」→ 类型选「Web 应用」：
 *    - 执行身份：我（Me）
 *    - 谁可以访问：所有人（Anyone）
 * 5. 点「部署」并完成授权，复制生成的 Web 应用网址（https://script.google.com/macros/s/.../exec）。
 * ============================================================================
 */

const TEACHER_PASSCODE = "请改成你自己的密码"; // 必填：粘贴进你的 Apps Script 后，请改成只有你知道的密码（未改前将拒绝解锁）
const SHEET_PUBLIC = "PublicCards";
const SHEET_WHISPERS = "PrivateWhispers";
const SHEET_AUDIO = "AudioChunks";
const AUDIO_CHUNK_SIZE = 45000; // 低于 Google Sheets 单格 50,000 字符上限，避免超长录音截断

function checkTeacherPass_(pw) {
  const cfg = String(TEACHER_PASSCODE || "").trim();
  if (!cfg || cfg === "请改成你自己的密码") {
    return { ok: false, error: "请先在 Google Apps Script 第 23 行把 TEACHER_PASSCODE 改成你自己的密码" };
  }
  if (String(pw || "") !== cfg) {
    return { ok: false, error: "Invalid passcode" };
  }
  return { ok: true };
}

// 与 assets/shared_data.js 保持 100% 一致的 50 套星象编号
const PATTERN_IDS = [
  "p01_sailboat", "p02_lighthouse", "p03_whale", "p04_dolphin", "p05_seahorse",
  "p06_nautilus", "p07_anchor", "p08_compass", "p09_jellyfish", "p10_seaturtle",
  "p11_crane", "p12_swallow", "p13_owl", "p14_butterfly", "p15_dragonfly",
  "p16_firefly", "p17_swan", "p18_deer", "p19_fox", "p20_cat",
  "p21_leaf", "p22_lotus", "p23_ginkgo", "p24_clover", "p25_pine",
  "p26_bamboo", "p27_dandelion", "p28_crescent", "p29_mountain", "p30_wave",
  "p31_chime", "p32_lantern", "p33_crown", "p34_bridge", "p35_feather",
  "p36_kite", "p37_hourglass", "p38_umbrella", "p39_key", "p40_book",
  "p41_orion", "p42_pegasus", "p43_phoenix", "p44_harp", "p45_telescope",
  "p46_balloon", "p47_windmill", "p48_bell", "p49_teacup", "p50_starjar"
];

const PUBLIC_HEADERS = [
  "id", "slotIndex", "name", "surname", "strokes", "starCount", "pointsJson",
  "patternId", "patternNameZh", "patternNameEn", "birthday", "residency",
  "favoriteFood", "hasFriend", "friendName", "association",
  "hasAudio", "audioMime", "audioDurationSec", "createdAt", "updatedAt"
];

const WHISPER_HEADERS = ["id", "name", "text", "time"];
const AUDIO_HEADERS = ["cardId", "chunkIndex", "chunkData"];

function jsonOutput_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSheet_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    const headerRange = sh.getRange(1, 1, 1, headers.length);
    headerRange.setNumberFormat("@");
    headerRange.setValues([headers]);
    sh.setFrozenRows(1);
  } else if (sh.getLastRow() === 0) {
    const headerRange = sh.getRange(1, 1, 1, headers.length);
    headerRange.setNumberFormat("@");
    headerRange.setValues([headers]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function fnv1a_(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function pickUniquePattern_(name, pts, usedSet, preferredId) {
  if (preferredId && PATTERN_IDS.indexOf(preferredId) >= 0 && !usedSet[preferredId]) {
    return preferredId;
  }
  const avail = PATTERN_IDS.filter(function (pid) { return !usedSet[pid]; });
  if (!avail.length) return null;
  const sig = (pts || []).map(function (p) {
    return Math.round((p[0] || 0) * 100) + "," + Math.round((p[1] || 0) * 100);
  }).join(";");
  return avail[fnv1a_(name + "|" + sig) % avail.length];
}

function findFreeSlot_(usedSlots, preferred) {
  if (typeof preferred === "number" && preferred >= 0 && preferred < 50 && !usedSlots[preferred]) {
    return preferred;
  }
  for (let i = 0; i < 50; i++) {
    if (!usedSlots[i]) return i;
  }
  return Object.keys(usedSlots).length % 50;
}

function readPublicRows_() {
  const sh = getOrCreateSheet_(SHEET_PUBLIC, PUBLIC_HEADERS);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  const values = sh.getRange(2, 1, lastRow - 1, PUBLIC_HEADERS.length).getValues();
  const rows = [];
  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    if (!r[0]) continue;
    let pts = [];
    try { pts = JSON.parse(String(r[6] || "[]")); } catch (_) { pts = []; }
    const hasAudio = String(r[16]) === "true" || r[16] === true;
    rows.push({
      rowNumber: i + 2,
      card: {
        format: "fanxing-star-story-card",
        version: 4,
        id: String(r[0]),
        slotIndex: Number(r[1]) || 0,
        name: String(r[2] || ""),
        surname: String(r[3] || ""),
        strokes: r[4] === "" ? null : Number(r[4]),
        starCount: Number(r[5]) || pts.length || 5,
        points: pts,
        patternId: String(r[7] || ""),
        patternNameZh: String(r[8] || ""),
        patternNameEn: String(r[9] || ""),
        birthday: String(r[10] || ""),
        residency: String(r[11] || ""),
        favoriteFood: String(r[12] || ""),
        hasFriend: String(r[13] || ""),
        friendName: String(r[14] || ""),
        association: String(r[15] || ""),
        hasAudio: hasAudio,
        audioMime: String(r[17] || ""),
        audioDurationSec: Number(r[18]) || 0,
        audio: null,
        createdAt: String(r[19] || ""),
        updatedAt: String(r[20] || "")
      }
    });
  }
  return rows;
}

function cardToRow_(c) {
  return [
    String(c.id || ""),
    String(c.slotIndex != null ? c.slotIndex : 0),
    String(c.name || ""),
    String(c.surname || ""),
    c.strokes == null ? "" : String(c.strokes),
    String(c.starCount || (c.points ? c.points.length : 5)),
    JSON.stringify(c.points || []),
    String(c.patternId || ""),
    String(c.patternNameZh || ""),
    String(c.patternNameEn || ""),
    String(c.birthday || ""),
    String(c.residency || ""),
    String(c.favoriteFood || ""),
    String(c.hasFriend || ""),
    String(c.friendName || ""),
    String(c.association || ""),
    c.hasAudio ? "true" : "false",
    String(c.audioMime || ""),
    String(c.audioDurationSec || 0),
    String(c.createdAt || ""),
    String(c.updatedAt || "")
  ];
}

function countWhispers_() {
  const sh = getOrCreateSheet_(SHEET_WHISPERS, WHISPER_HEADERS);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return 0;
  const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
  let n = 0;
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || "").trim()) n++;
  }
  return n;
}

function upsertWhisper_(stuId, name, text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  const sh = getOrCreateSheet_(SHEET_WHISPERS, WHISPER_HEADERS);
  const timeStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Kuala_Lumpur", "yyyy-MM-dd HH:mm");
  const lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === String(stuId)) {
        const rng = sh.getRange(i + 2, 1, 1, WHISPER_HEADERS.length);
        rng.setNumberFormat("@");
        rng.setValues([[String(stuId), String(name), clean, timeStr]]);
        return;
      }
    }
  }
  const newRow = sh.getLastRow() + 1;
  const rng = sh.getRange(newRow, 1, 1, WHISPER_HEADERS.length);
  rng.setNumberFormat("@");
  rng.setValues([[String(stuId), String(name), clean, timeStr]]);
}

function deleteRowsById_(sheetName, headers, targetId) {
  const sh = getOrCreateSheet_(sheetName, headers);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]) === String(targetId)) {
      sh.deleteRow(i + 2);
    }
  }
}

function saveAudioChunks_(cardId, dataUrl) {
  deleteRowsById_(SHEET_AUDIO, AUDIO_HEADERS, cardId);
  if (!dataUrl || String(dataUrl).indexOf("data:audio/") !== 0) return false;
  const str = String(dataUrl);
  const sh = getOrCreateSheet_(SHEET_AUDIO, AUDIO_HEADERS);
  const out = [];
  let idx = 0;
  for (let pos = 0; pos < str.length; pos += AUDIO_CHUNK_SIZE) {
    out.push([String(cardId), String(idx), str.slice(pos, pos + AUDIO_CHUNK_SIZE)]);
    idx++;
  }
  if (out.length) {
    const startRow = sh.getLastRow() + 1;
    const rng = sh.getRange(startRow, 1, out.length, AUDIO_HEADERS.length);
    rng.setNumberFormat("@");
    rng.setValues(out);
  }
  return true;
}

function loadAudioDataUrl_(cardId) {
  const sh = getOrCreateSheet_(SHEET_AUDIO, AUDIO_HEADERS);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return "";
  const vals = sh.getRange(2, 1, lastRow - 1, AUDIO_HEADERS.length).getValues();
  const pieces = [];
  for (let i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === String(cardId)) {
      pieces.push({ idx: Number(vals[i][1]) || 0, data: String(vals[i][2] || "") });
    }
  }
  pieces.sort(function (a, b) { return a.idx - b.idx; });
  return pieces.map(function (p) { return p.data; }).join("");
}

function doGet(e) {
  const params = (e && e.parameter) || {};
  const action = String(params.action || "list");

  if (action === "ping") {
    return jsonOutput_({
      ok: true,
      service: "fanxing-gas-relay",
      version: 4,
      patternsTotal: PATTERN_IDS.length
    });
  }

  if (action === "list") {
    const rows = readPublicRows_();
    const students = rows.map(function (r) { return r.card; });
    return jsonOutput_({
      ok: true,
      students: students,
      whisperCount: countWhispers_()
    });
  }

  if (action === "audio") {
    const cardId = String(params.id || "").trim();
    if (!cardId) return jsonOutput_({ ok: false, error: "Missing id" });
    const rows = readPublicRows_();
    let meta = null;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].card.id === cardId) { meta = rows[i].card; break; }
    }
    const dataUrl = loadAudioDataUrl_(cardId);
    if (!dataUrl) return jsonOutput_({ ok: false, error: "No audio found" });
    return jsonOutput_({
      ok: true,
      id: cardId,
      audio: {
        mimeType: (meta && meta.audioMime) || "audio/webm",
        durationSec: (meta && meta.audioDurationSec) || 0,
        dataUrl: dataUrl
      }
    });
  }

  if (action === "whispers") {
    const auth = checkTeacherPass_(params.pass);
    if (!auth.ok) {
      return jsonOutput_(auth);
    }
    const sh = getOrCreateSheet_(SHEET_WHISPERS, WHISPER_HEADERS);
    const lastRow = sh.getLastRow();
    const list = [];
    if (lastRow >= 2) {
      const vals = sh.getRange(2, 1, lastRow - 1, WHISPER_HEADERS.length).getValues();
      for (let i = 0; i < vals.length; i++) {
        if (!vals[i][0]) continue;
        list.push({
          id: String(vals[i][0]),
          name: String(vals[i][1] || ""),
          text: String(vals[i][2] || ""),
          time: String(vals[i][3] || "")
        });
      }
    }
    return jsonOutput_({ ok: true, whispers: list });
  }

  return jsonOutput_({ ok: false, error: "Unknown action" });
}

function doPost(e) {
  let body = null;
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    body = JSON.parse(raw);
  } catch (err) {
    return jsonOutput_({ ok: false, error: "Invalid JSON body" });
  }

  const action = String((body && body.action) || "");
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
  } catch (err) {
    return jsonOutput_({ ok: false, error: "Busy, please retry" });
  }

  try {
    const pubSheet = getOrCreateSheet_(SHEET_PUBLIC, PUBLIC_HEADERS);

    // Stage 1: Atomic lock of 1 unique constellation out of 50!
    if (action === "lock") {
      const name = String(body.name || "").trim();
      if (!name) return jsonOutput_({ ok: false, error: "Name required" });
      const pts = Array.isArray(body.points) ? body.points.slice(0, 8) : [];
      const rows = readPublicRows_();
      const usedPats = {};
      const usedSlots = {};
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].card.patternId) usedPats[rows[i].card.patternId] = true;
        usedSlots[rows[i].card.slotIndex] = true;
      }

      const pid = pickUniquePattern_(name, pts, usedPats, null);
      if (!pid) return jsonOutput_({ ok: false, error: "All 50 unique constellations assigned" });
      const slotIndex = findFreeSlot_(usedSlots, null);
      const stuId = "stu_" + Date.now() + "_" + ("0000" + (fnv1a_(name + String(Math.random())) % 10000)).slice(-4);
      const nowIso = new Date().toISOString();

      const rec = {
        id: stuId,
        slotIndex: slotIndex,
        name: name,
        surname: String(body.surname || name.slice(0, 1)),
        strokes: body.strokes == null ? null : Number(body.strokes),
        starCount: pts.length || Number(body.starCount) || 5,
        points: pts,
        patternId: pid,
        patternNameZh: "",
        patternNameEn: "",
        birthday: "",
        residency: "",
        favoriteFood: "",
        hasFriend: "",
        friendName: "",
        association: "",
        hasAudio: false,
        audioMime: "",
        audioDurationSec: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      const nextRow = pubSheet.getLastRow() + 1;
      const rng = pubSheet.getRange(nextRow, 1, 1, PUBLIC_HEADERS.length);
      rng.setNumberFormat("@");
      rng.setValues([cardToRow_(rec)]);
      return jsonOutput_({ ok: true, id: stuId, slotIndex: slotIndex, patternId: pid });
    }

    // Stage 2: Full Star Story Card submit (public data -> PublicCards; audio -> AudioChunks; whisper -> PrivateWhispers ONLY!)
    if (action === "submit") {
      const name = String(body.name || "").trim();
      if (!name) return jsonOutput_({ ok: false, error: "Name required" });

      const rows = readPublicRows_();
      const reqId = String(body.id || "").trim();
      let existing = null;
      const usedPats = {};
      const usedSlots = {};
      for (let i = 0; i < rows.length; i++) {
        if (reqId && rows[i].card.id === reqId) {
          existing = rows[i];
        } else {
          if (rows[i].card.patternId) usedPats[rows[i].card.patternId] = true;
          usedSlots[rows[i].card.slotIndex] = true;
        }
      }

      const pts = Array.isArray(body.points) && body.points.length
        ? body.points.slice(0, 8)
        : (existing ? existing.card.points : []);
      const prefPid = String(body.patternId || (existing ? existing.card.patternId : "")).trim() || null;
      const pid = pickUniquePattern_(name, pts, usedPats, prefPid);
      if (!pid) return jsonOutput_({ ok: false, error: "No unique pattern remaining" });

      const stuId = existing ? existing.card.id : (reqId || ("stu_" + Date.now()));
      const slotIndex = existing ? existing.card.slotIndex : findFreeSlot_(usedSlots, typeof body.slotIndex === "number" ? body.slotIndex : null);
      const nowIso = new Date().toISOString();

      let hasAudio = existing ? Boolean(existing.card.hasAudio) : false;
      let audioMime = existing ? existing.card.audioMime : "";
      let audioDurationSec = existing ? existing.card.audioDurationSec : 0;

      if (body.audio && typeof body.audio === "object" && typeof body.audio.dataUrl === "string" && body.audio.dataUrl.indexOf("data:audio/") === 0) {
        hasAudio = saveAudioChunks_(stuId, body.audio.dataUrl);
        audioMime = String(body.audio.mimeType || "audio/webm");
        audioDurationSec = Number(body.audio.durationSec) || 0;
      } else if (body.clearAudio === true) {
        deleteRowsById_(SHEET_AUDIO, AUDIO_HEADERS, stuId);
        hasAudio = false;
        audioMime = "";
        audioDurationSec = 0;
      }

      const rec = {
        id: stuId,
        slotIndex: slotIndex,
        name: name,
        surname: String(body.surname || (existing ? existing.card.surname : name.slice(0, 1))),
        strokes: body.strokes != null ? Number(body.strokes) : (existing ? existing.card.strokes : null),
        starCount: pts.length || Number(body.starCount) || 5,
        points: pts,
        patternId: pid,
        patternNameZh: String(body.patternNameZh || ""),
        patternNameEn: String(body.patternNameEn || ""),
        birthday: String(body.birthday || ""),
        residency: String(body.residency || ""),
        favoriteFood: String(body.favoriteFood || "").trim(),
        hasFriend: String(body.hasFriend || ""),
        friendName: String(body.friendName || "").trim(),
        association: String(body.association || "").trim(),
        hasAudio: hasAudio,
        audioMime: audioMime,
        audioDurationSec: audioDurationSec,
        createdAt: existing ? existing.card.createdAt : nowIso,
        updatedAt: nowIso
      };

      const targetRow = existing ? existing.rowNumber : (pubSheet.getLastRow() + 1);
      const rng = pubSheet.getRange(targetRow, 1, 1, PUBLIC_HEADERS.length);
      rng.setNumberFormat("@");
      rng.setValues([cardToRow_(rec)]);

      // STRICT PRIVACY: Whisper ONLY written to PrivateWhispers tab, NEVER PublicCards!
      const whisperText = String(body.whisper || "").trim();
      if (whisperText) {
        upsertWhisper_(stuId, name, whisperText);
      }

      return jsonOutput_({ ok: true, id: stuId, slotIndex: slotIndex, patternId: pid, hasAudio: hasAudio });
    }

    // Teacher-only delete (requires TEACHER_PASSCODE)
    if (action === "delete") {
      const auth = checkTeacherPass_(body.pass);
      if (!auth.ok) {
        return jsonOutput_(auth);
      }
      const delId = String(body.id || "").trim();
      if (!delId) return jsonOutput_({ ok: false, error: "Missing id" });
      deleteRowsById_(SHEET_PUBLIC, PUBLIC_HEADERS, delId);
      deleteRowsById_(SHEET_AUDIO, AUDIO_HEADERS, delId);
      deleteRowsById_(SHEET_WHISPERS, WHISPER_HEADERS, delId);
      return jsonOutput_({ ok: true, deleted: delId });
    }

    // Teacher-only reset (requires TEACHER_PASSCODE; preserves whispers unless clearWhispers: true)
    if (action === "reset") {
      const auth = checkTeacherPass_(body.pass);
      if (!auth.ok) {
        return jsonOutput_(auth);
      }
      if (pubSheet.getLastRow() >= 2) pubSheet.deleteRows(2, pubSheet.getLastRow() - 1);
      const audSheet = getOrCreateSheet_(SHEET_AUDIO, AUDIO_HEADERS);
      if (audSheet.getLastRow() >= 2) audSheet.deleteRows(2, audSheet.getLastRow() - 1);
      if (body.clearWhispers === true) {
        const wSheet = getOrCreateSheet_(SHEET_WHISPERS, WHISPER_HEADERS);
        if (wSheet.getLastRow() >= 2) wSheet.deleteRows(2, wSheet.getLastRow() - 1);
      }
      return jsonOutput_({ ok: true });
    }

    return jsonOutput_({ ok: false, error: "Unknown action" });
  } finally {
    lock.releaseLock();
  }
}
