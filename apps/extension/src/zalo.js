// content.js — Zalo Web (chat.zalo.me) のページ内カード（ContactOut 風）。
//
// 【設計の根幹：本文は一切読まない】
//   会話本文（.text-message__container の innerText）は二度と取得しない。
//   拡張がやるのは次の3つだけ：
//     (1) 自社テンプレ（BE 管理）の挿入補助 — 送信ボタンは人間が押す（自動送信しない）
//     (2) 表示中 DOM の「向き（.me の有無）」だけを見る — テキストは読まない
//     (3) メタデータのイベント記録 — 「送信した」「返信が来た」を回数/有無/反応時間で
//   → 「私的会話の収集」に該当せず、A/B テスト（テンプレ別の返信率・反応時間）が成立する。
//
// 【流れ】CRM の DB（マスター）を先に用意 → 拡張で会話を開くと：
//   - 紐付け済み → 「監視中」＋情報表示＋テンプレ＋活動記録
//   - 未紐付け → 表示名で CRM を部分一致検索して候補を出す → 紐付け
//
// 【送信記録＝挿入→ワンタップ確認（主経路）】
//   A/B 精度が命なので「どのテンプレを実際に送ったか」は人間の1タップ確認で確定する。
//   挿入後にカードの「✓ 送信した」を押す＝100%正確。DOM の送信検知は確認ボタンの強調のみ。
// 【返信検知＝向きのみ自動】開いているスレッドに受信吹き出しが出たら reply を1件記録。
//   本文は読まない。誤検知時用に手動「返信きた」ボタンも併設。
//
// 【確定セレクタ（2026-05 実 DOM）】
//   表示名: `.threadChat` 先頭行 / 行: `.chat-item` / 送受信: `.chat-item` の `me`（向きのみ使用）

const API_BASE = globalThis.CRM_API_BASE || "http://localhost:8010"; // config.js が先に読み込まれる
const PENDING_TTL_MS = 30000; // 挿入後この時間で送信確認を自動失効

// --- 状態 ---
const postedKeys = new Set();     // 送信済み client_key（ネットワーク重複回避。真の保証は BE の UNIQUE）
let nameToContact = new Map();     // zalo_name -> contact（紐付け済みのみ）
let activeContactId = null;
let currentName = null;
let templates = [];                // BE から取得した自社テンプレ [{id,name,body,variant,active}]
let pendingTemplate = null;        // {template_id, name, contact_id, armedName, armed_at}
let lastSentActivity = null;       // {id, contactId, sentName, occurredMs, replied} — reply 対応付け用
let collapsed = false;
let ui = {};

// =====================================================================
// 表示名・向き（本文は読まない）
// =====================================================================
function getZaloName() {
  const el = document.querySelector(".threadChat");
  const name = el?.innerText?.trim().split("\n")[0]?.trim();
  if (name) return name;
  const alt = document.querySelector('[class*="conversation-name"], [class*="header-title"]');
  return alt?.innerText?.trim().split("\n")[0]?.trim() || null;
}

// 吹き出しの「向き」だけを判定（テキストは取得しない）。
function bubbleDirection(el) {
  return el.classList.contains("me") ? "sent" : "received";
}

function uuid() {
  if (crypto && crypto.randomUUID) return crypto.randomUUID();
  return "k-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

// =====================================================================
// BE 連携（contacts）
// =====================================================================
async function refreshContacts() {
  try {
    const res = await fetch(`${API_BASE}/contacts`);
    if (!res.ok) return;
    const list = await res.json();
    const map = new Map();
    for (const c of list) if (c.zalo_name && !map.has(c.zalo_name)) map.set(c.zalo_name, c);
    nameToContact = map;
  } catch (e) { console.warn("[Zalo CRM] refreshContacts:", e.message); }
}

async function searchContacts(q) {
  try {
    const res = await fetch(`${API_BASE}/contacts?q=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    return await res.json();
  } catch (e) { return []; }
}

async function linkContact(id) {
  const res = await fetch(`${API_BASE}/contacts/${id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ zalo_name: currentName }),
  });
  if (!res.ok) throw new Error(`BE エラー: ${res.status}`);
  const c = await res.json();
  nameToContact.set(c.zalo_name, c);
  return c;
}

async function unlinkContact(id) {
  const res = await fetch(`${API_BASE}/contacts/${id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ zalo_name: null }),
  });
  if (!res.ok) throw new Error(`BE エラー: ${res.status}`);
  if (currentName) nameToContact.delete(currentName);
}

function activeContact() { return currentName ? nameToContact.get(currentName) || null : null; }

function resolveActiveContact() {
  activeContactId = currentName && nameToContact.has(currentName) ? nameToContact.get(currentName).id : null;
}

// テンプレ {name}{phone}{email}{company}{position} を差し込み。
function fillTemplate(body) {
  const c = activeContact() || {};
  const map = {
    name: c.name || c.zalo_name || currentName || "",
    phone: c.phone || "", email: c.email || "",
    company: c.company || "", position: c.position || "",
  };
  return (body || "").replace(/\{(\w+)\}/g, (m, k) => (k in map ? map[k] : m));
}

// =====================================================================
// 活動記録（メタデータのみ・本文なし）
// =====================================================================
async function recordActivity(payload) {
  const body = { client_key: uuid(), occurred_at: new Date().toISOString(), ...payload };
  if (postedKeys.has(body.client_key)) return null;
  postedKeys.add(body.client_key);
  try {
    const res = await fetch(`${API_BASE}/activities`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) { postedKeys.delete(body.client_key); return null; }
    return await res.json(); // {id, saved}
  } catch (e) {
    postedKeys.delete(body.client_key);
    console.warn("[Zalo CRM] recordActivity:", e.message);
    return null;
  }
}

// 「送信した」をワンタップ確認 → sent を確定記録（source: confirmed）。
async function confirmSent() {
  if (!pendingTemplate) return;
  const contactId = activeContactId; // null（未紐付け）でも記録する＝A/B はテンプレ単位
  const sentName = currentName;
  const tplId = pendingTemplate.template_id;
  pendingTemplate = null;
  renderConfirm();
  const result = await recordActivity({
    event_type: "sent",
    contact_id: contactId,
    zalo_name: sentName,
    template_id: tplId,
    source: "confirmed",
  });
  if (result && result.id) {
    lastSentActivity = { id: result.id, contactId, sentName, occurredMs: Date.now(), replied: false };
  }
  if (ui.contact && nameToContact.get(currentName)) renderBody();
}

// 返信を記録（自動 inferred / 手動 manual）。直近の未応答 sent に紐付ける。
async function recordReply(source) {
  const link = lastSentActivity && !lastSentActivity.replied ? lastSentActivity : null;
  if (link) link.replied = true;
  const respSec = link ? Math.round((Date.now() - link.occurredMs) / 1000) : null;
  await recordActivity({
    event_type: "reply",
    contact_id: activeContactId,
    zalo_name: currentName,
    replied_to_activity_id: link ? link.id : null,
    response_seconds: respSec != null && respSec >= 0 ? respSec : null,
    source,
  });
}

// 新しく現れた吹き出しを「向きだけ」見て処理する（本文は読まない）。
function handleNewBubble(el) {
  const dir = bubbleDirection(el);
  if (dir === "sent") {
    // 補助：送信が検知できたら確認ボタンを強調（自動記録はしない）。
    if (pendingTemplate && getZaloName() === pendingTemplate.armedName) flashConfirm();
    return;
  }
  // received：未応答の sent があり、同じスレッドを開いている時だけ reply を1件記録。
  if (lastSentActivity && !lastSentActivity.replied &&
      lastSentActivity.contactId === activeContactId &&
      getZaloName() === lastSentActivity.sentName) {
    recordReply("inferred");
  }
}

function processNode(node) {
  if (!(node instanceof HTMLElement)) return;
  const items = node.classList?.contains("chat-item") ? [node] : [...node.querySelectorAll(".chat-item")];
  for (const item of items) handleNewBubble(item);
}

function onTick() {
  const name = getZaloName();
  if (name !== currentName) {
    currentName = name;
    resolveActiveContact();
    // スレッド切替：誤 attribution を防ぐため保留と reply 対応付けをリセット。
    pendingTemplate = null;
    lastSentActivity = null;
    renderBody();
    renderConfirm();
  }
  // 挿入確認の TTL 失効。
  if (pendingTemplate && Date.now() - pendingTemplate.armed_at > PENDING_TTL_MS) {
    pendingTemplate = null;
    renderConfirm();
  }
}

// =====================================================================
// テンプレート（BE 管理・チーム共通）
// =====================================================================
async function loadTemplates() {
  try {
    const res = await fetch(`${API_BASE}/templates`);
    templates = res.ok ? await res.json() : [];
  } catch (e) { templates = []; console.warn("[Zalo CRM] loadTemplates:", e.message); }
  renderTemplates();
}

async function createTemplate(name, body, variant) {
  try {
    const res = await fetch(`${API_BASE}/templates`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, body, variant: variant || null }),
    });
    if (res.ok) await loadTemplates();
  } catch (e) { console.warn("[Zalo CRM] createTemplate:", e.message); }
}

async function deleteTemplate(id) {
  try {
    await fetch(`${API_BASE}/templates/${id}`, { method: "DELETE" });
    await loadTemplates();
  } catch (e) { console.warn("[Zalo CRM] deleteTemplate:", e.message); }
}

async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch (e) { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
  if (btn) { const o = btn.textContent; btn.textContent = "コピー済"; setTimeout(() => (btn.textContent = o), 1200); }
}

// Zalo のメッセージ入力欄を探す（検索ボックス等は除外、画面下部の編集可能要素を優先）。
function findMessageInput() {
  const cands = [...document.querySelectorAll('[contenteditable="true"],[role="textbox"],textarea')]
    .filter((el) => {
      if (el.closest("#zcrm-card")) return false;                 // 自分のカードは除外
      if ((el.getAttribute("data-id") || "").includes("Search")) return false; // 検索窓は除外
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;                          // 可視
    });
  const vh = window.innerHeight;
  const lower = cands.filter((el) => el.getBoundingClientRect().top > vh * 0.4);
  return lower[lower.length - 1] || cands[cands.length - 1] || null;
}

// メッセージ入力欄にテキストを「挿入」する。成功なら true（送信は人間が Zalo 側で押す）。
function insertIntoInput(text) {
  // Zalo Web の本物の入力欄は #richInput（Zalo 独自エディタ。標準 contenteditable ではない）。
  // ネイティブの paste ハンドラ経由で取り込ませる＝Zalo の内部状態が正しく更新され送信も確実。
  // 合成 DataTransfer を使うだけで実クリップボードは触らない＝clipboard 権限は不要（審査クリーン）。
  const rich = document.getElementById("richInput");
  if (rich) {
    rich.focus();
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      rich.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      return true;
    } catch (e) {
      // フォールバック：内側の行に直接書いて input を発火。
      const line = document.getElementById("input_line_0") || rich;
      line.textContent = (line.textContent || "") + text;
      if (rich.classList) rich.classList.remove("empty");
      rich.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
      return true;
    }
  }
  // 別バージョン/旧 DOM 用の汎用フォールバック。
  const el = findMessageInput();
  if (!el) return false;
  el.focus();
  let ok = false;
  try { ok = document.execCommand("insertText", false, text); } catch (e) { ok = false; }
  if (!ok) {
    if ("value" in el) el.value = (el.value || "") + text;
    else el.textContent = (el.textContent || "") + text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
  }
  return true;
}

// テンプレ挿入 → Zalo の入力欄に文面を入れ、同時に「送信」として記録する。
// 挿入＝そのテンプレを送る操作なので、ここで記録（送信ボタン自体は人間が Zalo 側で押す）。
async function insertTemplate(t, btn) {
  const ok = insertIntoInput(fillTemplate(t.body));
  if (!ok) copyText(fillTemplate(t.body));
  const contactId = activeContactId, sentName = currentName;
  const result = await recordActivity({
    event_type: "sent", contact_id: contactId, zalo_name: sentName,
    template_id: t.id, source: "confirmed",
  });
  if (result && result.id) {
    lastSentActivity = { id: result.id, contactId, sentName, occurredMs: Date.now(), replied: false };
  }
  if (btn) { const o = btn.textContent; btn.textContent = ok ? "挿入＋記録✓" : "コピー＋記録✓"; setTimeout(() => (btn.textContent = o), 1500); }
  if (ui.contact && nameToContact.get(currentName)) renderBody();
}

// =====================================================================
// カード UI
// =====================================================================
function injectStyles() {
  if (document.getElementById("zcrm-style")) return;
  const css = `
  #zcrm-card{position:fixed!important;top:72px!important;right:16px!important;width:320px!important;background:#fff!important;
    border:1px solid #e5e7eb!important;border-radius:12px!important;box-shadow:0 8px 30px rgba(0,0,0,.18)!important;
    z-index:2147483646!important;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif!important;
    font-size:13px!important;color:#1f2733!important;overflow:hidden!important;}
  #zcrm-card *{box-sizing:border-box!important;}
  .zcrm-head{display:flex;align-items:center;gap:8px;padding:10px 12px;background:linear-gradient(135deg,#2563eb,#4f46e5);color:#fff;}
  .zcrm-head b{font-size:13px;flex:1;}
  .zcrm-icon{cursor:pointer;opacity:.9;font-size:15px;padding:2px 4px;}
  .zcrm-body{padding:12px;max-height:74vh;overflow-y:auto;}
  .zcrm-label{color:#6b7280;font-size:11px;margin-bottom:3px;}
  .zcrm-name{font-size:16px;font-weight:700;word-break:break-word;}
  .zcrm-sub{color:#6b7280;font-size:12px;}
  .zcrm-pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;}
  .zcrm-on{background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;}
  .zcrm-off{background:#fef2f2;color:#991b1b;border:1px solid #fecaca;}
  .zcrm-var{background:#eef2ff;color:#3730a3;border:1px solid #c7d2fe;}
  .zcrm-input{width:100%;padding:8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;}
  .zcrm-btn{width:100%;padding:8px;border:none;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer;font-size:13px;margin-top:6px;}
  .zcrm-btn:disabled{opacity:.5;cursor:default;}
  .zcrm-btn.sec{background:#fff;color:#374151;border:1px solid #d1d5db;}
  .zcrm-btn.ok{background:#16a34a;}
  @keyframes zcrm-pulse{0%{box-shadow:0 0 0 0 rgba(22,163,74,.55);}70%{box-shadow:0 0 0 8px rgba(22,163,74,0);}100%{box-shadow:0 0 0 0 rgba(22,163,74,0);}}
  .zcrm-pulse{animation:zcrm-pulse 1s ease-out 2;}
  .zcrm-confirm{margin-top:6px;}
  .zcrm-confirm-row{display:flex;gap:6px;}
  .zcrm-confirm-row .zcrm-btn{margin-top:0;}
  .zcrm-msg{font-size:11px;margin-top:6px;min-height:14px;}
  .zcrm-ok{color:#16a34a;} .zcrm-err{color:#dc2626;}
  .zcrm-hr{border:none;border-top:1px solid #eef0f3;margin:12px 0;}
  .zcrm-row{display:grid;grid-template-columns:auto 1fr;gap:3px 10px;font-size:12px;margin-top:2px;}
  .zcrm-row .k{color:#6b7280;}
  .zcrm-cand{border:1px solid #e5e7eb;border-radius:8px;padding:8px;margin-bottom:6px;display:flex;align-items:center;gap:8px;}
  .zcrm-cand .info{flex:1;min-width:0;}
  .zcrm-cand .nm{font-weight:600;}
  .zcrm-cand .cp{color:#6b7280;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
  .zcrm-cand button{padding:5px 10px;border-radius:6px;border:1px solid #2563eb;background:#2563eb;color:#fff;cursor:pointer;font-size:11px;white-space:nowrap;}
  .zcrm-tpl{border:1px solid #e5e7eb;border-radius:6px;padding:6px 8px;margin-bottom:6px;}
  .zcrm-tpl-head{display:flex;align-items:center;gap:6px;margin-bottom:4px;}
  .zcrm-tpl-nm{font-weight:600;font-size:12px;flex:1;}
  .zcrm-tpl-text{white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:64px;overflow:auto;color:#374151;}
  .zcrm-tpl-row{display:flex;gap:6px;margin-top:6px;}
  .zcrm-tpl-row button{flex:1;padding:5px;border-radius:5px;border:1px solid #d1d5db;background:#fff;cursor:pointer;font-size:11px;}
  .zcrm-tpl-row button.ins{background:#2563eb;border-color:#2563eb;color:#fff;}
  .zcrm-tpl-row button.copy{background:#eef2ff;border-color:#c7d2fe;color:#3730a3;}
  .zcrm-mini{position:fixed!important;top:72px!important;right:16px!important;width:44px!important;height:44px!important;border-radius:50%!important;
    background:linear-gradient(135deg,#2563eb,#4f46e5)!important;color:#fff!important;border:none!important;cursor:pointer!important;
    z-index:2147483646!important;box-shadow:0 6px 20px rgba(0,0,0,.25)!important;font-size:13px!important;display:none!important;}
  .zcrm-foot{font-size:10px;color:#9ca3af;margin-top:8px;text-align:center;}
  .zcrm-foot a{color:#6b7280;}
  `;
  const s = document.createElement("style"); s.id = "zcrm-style"; s.textContent = css;
  document.documentElement.appendChild(s);
}

function buildCard() {
  injectStyles();
  const card = document.createElement("div");
  card.id = "zcrm-card";
  card.innerHTML = `
    <div class="zcrm-head"><b>Zalo CRM</b><span class="zcrm-icon" id="zcrm-min" title="最小化">—</span></div>
    <div class="zcrm-body">
      <div id="zcrm-contact"></div>
      <hr class="zcrm-hr" />
      <div>
        <div class="zcrm-label">メッセージテンプレート（A/B・本文は保存しません）</div>
        <div id="zcrm-confirm" class="zcrm-confirm"></div>
        <div id="zcrm-templates"></div>
        <button class="zcrm-btn sec" id="zcrm-tpl-add">＋ テンプレ追加</button>
        <div id="zcrm-tpl-editor"></div>
      </div>
      <div class="zcrm-foot">CRM一覧/集計: <a href="${API_BASE}/view" target="_blank">${API_BASE}/view</a></div>
    </div>`;
  const mini = document.createElement("button");
  mini.className = "zcrm-mini"; mini.id = "zcrm-mini"; mini.textContent = "CRM"; mini.title = "Zalo CRM を開く";
  document.body.appendChild(card); document.body.appendChild(mini);

  ui = {
    card, mini,
    contact: card.querySelector("#zcrm-contact"),
    confirm: card.querySelector("#zcrm-confirm"),
    templates: card.querySelector("#zcrm-templates"),
    tplAdd: card.querySelector("#zcrm-tpl-add"),
    tplEditor: card.querySelector("#zcrm-tpl-editor"),
  };
  card.querySelector("#zcrm-min").addEventListener("click", () => setCollapsed(true));
  mini.addEventListener("click", () => setCollapsed(false));
  ui.tplAdd.addEventListener("click", openTemplateEditor);
  setCollapsed(false); renderBody(); renderConfirm(); renderTemplates();
}

function setCollapsed(v) {
  collapsed = v;
  ui.card.style.setProperty("display", v ? "none" : "block", "important");
  ui.mini.style.setProperty("display", v ? "flex" : "none", "important");
  ui.mini.style.setProperty("align-items", "center", "important");
  ui.mini.style.setProperty("justify-content", "center", "important");
}

function renderBody() {
  if (!ui.contact) return;
  const name = currentName;
  if (!name) { ui.contact.innerHTML = `<div class="zcrm-label">会話</div><div>会話を開いてください</div>`; return; }
  const c = nameToContact.get(name);
  if (c) renderLinked(name, c); else renderUnlinked(name);
}

function renderLinked(name, c) {
  ui.contact.innerHTML =
    `<div class="zcrm-name">${esc(c.name || name)}</div>` +
    `<div style="margin:4px 0 8px"><span class="zcrm-pill zcrm-on">✓ 監視中</span> <span class="zcrm-sub">活動 ${c.activity_count ?? "-"} 件</span></div>` +
    `<div class="zcrm-row"><span class="k">会社</span><span>${esc(c.company || "-")}</span>` +
    `<span class="k">役職</span><span>${esc(c.position || "-")}</span>` +
    `<span class="k">電話</span><span>${esc(c.phone || "-")}</span>` +
    `<span class="k">メール</span><span>${esc(c.email || "-")}</span>` +
    `<span class="k">LinkedIn</span><span>${c.linkedin ? `<a href="${esc(c.linkedin)}" target="_blank">プロフィール</a>` : "-"}</span>` +
    `<span class="k">Zalo名</span><span>${esc(name)}</span></div>` +
    `<div class="zcrm-tpl-row" style="margin-top:8px">` +
    `<button class="copy" id="zcrm-manual-reply" title="自動検知が外れた時の手動記録">返信きた（手動）</button>` +
    `<button id="zcrm-unlink">リンク解除</button></div>` +
    `<div class="zcrm-msg" id="zcrm-umsg"></div>`;
  ui.contact.querySelector("#zcrm-unlink").addEventListener("click", async () => {
    try { await unlinkContact(c.id); resolveActiveContact(); renderBody(); }
    catch (e) { const m = ui.contact.querySelector("#zcrm-umsg"); m.textContent = e.message; m.className = "zcrm-msg zcrm-err"; }
  });
  ui.contact.querySelector("#zcrm-manual-reply").addEventListener("click", async (e) => {
    await recordReply("manual");
    const b = e.target, o = b.textContent; b.textContent = "記録✓"; setTimeout(() => (b.textContent = o), 1200);
  });
}

function renderUnlinked(name) {
  ui.contact.innerHTML =
    `<div class="zcrm-name">${esc(name)}</div>` +
    `<div style="margin:4px 0 8px"><span class="zcrm-pill zcrm-off">✗ 未紐付け</span></div>` +
    `<div class="zcrm-label">CRM から候補を検索（名前/会社/電話）</div>` +
    `<input class="zcrm-input" id="zcrm-q" value="${esc(name)}" placeholder="名前や電話番号で検索" />` +
    `<div id="zcrm-cands" style="margin-top:8px"></div>`;
  const q = ui.contact.querySelector("#zcrm-q");
  const cands = ui.contact.querySelector("#zcrm-cands");
  const run = async () => {
    const term = q.value.trim();
    cands.innerHTML = `<div class="zcrm-sub">検索中…</div>`;
    const list = term ? await searchContacts(term) : [];
    if (!list.length) {
      cands.innerHTML = `<div class="zcrm-sub">候補なし。CRM に未登録なら <a href="${API_BASE}/view" target="_blank">/view</a> で登録してください。</div>`;
      return;
    }
    cands.innerHTML = "";
    list.slice(0, 8).forEach((c) => {
      const div = document.createElement("div");
      div.className = "zcrm-cand";
      div.innerHTML =
        `<div class="info"><div class="nm">${esc(c.name || c.zalo_name || "(名前なし)")}</div>` +
        `<div class="cp">${esc([c.company, c.position].filter(Boolean).join(" / "))} ・ ${esc(c.phone || "")}</div></div>` +
        `<button>紐付け</button>`;
      div.querySelector("button").addEventListener("click", async () => {
        try { await linkContact(c.id); resolveActiveContact(); renderBody(); }
        catch (e) { cands.innerHTML = `<div class="zcrm-msg zcrm-err">${esc(e.message)}</div>`; }
      });
      cands.appendChild(div);
    });
  };
  let t; q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(run, 250); });
  run();
}

// 送信確認エリア（挿入後に点灯）。
function renderConfirm() {
  if (!ui.confirm) return;
  if (!pendingTemplate) { ui.confirm.innerHTML = ""; return; }
  ui.confirm.innerHTML =
    `<div class="zcrm-sub">挿入しました → 送信したら確認:</div>` +
    `<div class="zcrm-confirm-row">` +
    `<button class="zcrm-btn ok" id="zcrm-confirm-sent">✓ 「${esc(pendingTemplate.name)}」を送信した</button>` +
    `<button class="zcrm-btn sec" id="zcrm-confirm-cancel" style="width:auto">取消</button></div>`;
  ui.confirm.querySelector("#zcrm-confirm-sent").addEventListener("click", confirmSent);
  ui.confirm.querySelector("#zcrm-confirm-cancel").addEventListener("click", () => { pendingTemplate = null; renderConfirm(); });
}

// 送信が DOM で検知できた時に確認ボタンを強調（自動記録はしない）。
function flashConfirm() {
  const b = ui.confirm && ui.confirm.querySelector("#zcrm-confirm-sent");
  if (b) { b.classList.remove("zcrm-pulse"); void b.offsetWidth; b.classList.add("zcrm-pulse"); }
}

function renderTemplates() {
  if (!ui.templates) return;
  if (!templates.length) { ui.templates.innerHTML = `<div class="zcrm-label">（テンプレートなし）</div>`; return; }
  ui.templates.innerHTML = "";
  templates.forEach((t) => {
    const div = document.createElement("div");
    div.className = "zcrm-tpl";
    const variant = t.variant ? `<span class="zcrm-pill zcrm-var">${esc(t.variant)}</span>` : "";
    div.innerHTML =
      `<div class="zcrm-tpl-head"><span class="zcrm-tpl-nm">${esc(t.name)}</span>${variant}</div>` +
      `<div class="zcrm-tpl-text">${esc(t.body)}</div>` +
      `<div class="zcrm-tpl-row"><button class="ins">挿入</button><button class="copy">コピー</button><button class="del">削除</button></div>`;
    div.querySelector(".ins").addEventListener("click", (e) => insertTemplate(t, e.target));
    div.querySelector(".copy").addEventListener("click", (e) => copyText(fillTemplate(t.body), e.target));
    div.querySelector(".del").addEventListener("click", () => deleteTemplate(t.id));
    ui.templates.appendChild(div);
  });
}

function openTemplateEditor() {
  ui.tplEditor.innerHTML =
    `<input class="zcrm-input" id="zcrm-tpl-name" placeholder="テンプレ名（例: 挨拶A）" style="margin-top:6px" />` +
    `<input class="zcrm-input" id="zcrm-tpl-variant" placeholder="A/B グループ（任意・例: A）" style="margin-top:6px" />` +
    `<textarea class="zcrm-input" id="zcrm-tpl-body" rows="3" placeholder="例: Chào {name}, ..." style="margin-top:6px"></textarea>` +
    `<div class="zcrm-label" style="margin-top:4px">変数: {name} {phone} {email} {company} {position}</div>` +
    `<button class="zcrm-btn" id="zcrm-tpl-save">保存</button>` +
    `<button class="zcrm-btn sec" id="zcrm-tpl-cancel">キャンセル</button>`;
  const nm = ui.tplEditor.querySelector("#zcrm-tpl-name");
  const va = ui.tplEditor.querySelector("#zcrm-tpl-variant");
  const bd = ui.tplEditor.querySelector("#zcrm-tpl-body"); nm.focus();
  ui.tplEditor.querySelector("#zcrm-tpl-save").addEventListener("click", async () => {
    const name = nm.value.trim(), body = bd.value.trim(), variant = va.value.trim();
    if (name && body) { await createTemplate(name, body, variant); }
    ui.tplEditor.innerHTML = "";
  });
  ui.tplEditor.querySelector("#zcrm-tpl-cancel").addEventListener("click", () => { ui.tplEditor.innerHTML = ""; });
}

function esc(s) {
  return (s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// =====================================================================
// 起動
// =====================================================================
async function start() {
  buildCard();
  await loadTemplates();
  await refreshContacts();
  resolveActiveContact();

  const observer = new MutationObserver((mutations) => {
    resolveActiveContact();
    for (const m of mutations) for (const node of m.addedNodes) processNode(node);
  });
  observer.observe(document.body, { childList: true, subtree: true });

  setInterval(onTick, 800);
  setInterval(refreshContacts, 10000);
  onTick();
  console.log("[Zalo CRM] カード起動（本文を読まない版・活動メタデータのみ）");
}

if (document.body) start();
else window.addEventListener("DOMContentLoaded", start);
