// linkedin-messaging.js — LinkedIn メッセージ画面（/messaging/*）の A/B 監視カード。
//
// 【本文は一切読まない】Zalo 版と同じ設計：
//   (1) 自社テンプレ（channel=linkedin）の挿入補助 — 送信は人間が押す
//   (2) 表示中 DOM の「送信者名（メタ）」だけで送受信の向きを判定 — 本文は読まない
//   (3) メタデータのイベント記録 —「送信した」「返信が来た」を回数/反応時間で
//
// 【返信カウントの条件】返信は「DB に保存済みの人」からのみ有効（BE 側で
//   reply.contact_id IS NOT NULL を要求）。ここでは相手名で CRM を検索して
//   contact_id を解決し、保存済みのときだけ contact_id を載せて reply を記録する。
//
// セレクタは LinkedIn のクラス変動に備えて多重フォールバック。実 DOM で要調整。
(() => {
  "use strict";
  if (window.__liMsgMonitorLoaded) return;
  window.__liMsgMonitorLoaded = true;

  const API_BASE = globalThis.CRM_API_BASE || "http://localhost:8010";
  const PENDING_TTL_MS = 30000;

  let templates = [];
  let viewerName = null;
  let currentName = null;       // 現在開いているスレッドの相手表示名
  let currentContactId = null;  // 解決済み contact_id（未保存なら null）
  let pendingTemplate = null;   // {template_id, name, armedName, armedMs}
  let lastSent = null;          // {id, name, contactId, occurredMs, replied}
  const postedKeys = new Set();
  let ui = {};
  let collapsed = false;

  const clean = (s) => (s ? s.replace(/\s+/g, " ").trim() : null);
  const esc = (s) => (s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "k-" + Date.now() + "-" + Math.random().toString(16).slice(2));

  function alive() { try { return Boolean(chrome.runtime && chrome.runtime.id); } catch (_) { return false; } }
  function send(message) {
    return new Promise((resolve) => {
      if (!alive()) return resolve({ ok: false, error: "拡張を再読み込み後、ページを更新してください" });
      try { chrome.runtime.sendMessage(message, (r) => { void chrome.runtime.lastError; resolve(r || { ok: false }); }); }
      catch (_) { resolve({ ok: false, error: "context invalidated" }); }
    });
  }

  // ---- 名前・向き（本文は読まない） ----
  function getViewerName() {
    const me = document.querySelector("img.global-nav__me-photo");
    const alt = clean(me && me.getAttribute("alt"));
    return alt ? alt.replace(/^photo of\s*/i, "").trim() : null;
  }

  // 開いているスレッドの相手名（ヘッダー／タイトルから・複数フォールバック）。
  function getThreadName() {
    const sels = [
      ".msg-thread .msg-entity-lockup__entity-title",
      ".msg-title-bar .msg-entity-lockup__entity-title",
      ".msg-overlay-bubble-header__title span[aria-hidden='true']",
      "h2.msg-entity-lockup__entity-title",
      ".msg-thread__link-to-profile span[aria-hidden='true']",
    ];
    for (const sel of sels) {
      const t = clean(document.querySelector(sel)?.textContent);
      if (t) return t.split("\n")[0].trim();
    }
    // フォールバック: アクティブな会話リストの選択行
    const active = document.querySelector(".msg-conversations-container__convo-item-link--active .msg-conversation-listitem__participant-names span[aria-hidden='true']");
    return clean(active?.textContent) || null;
  }

  // ある message bubble の送信者名（グループ見出し）を辿って向きを返す。
  function bubbleSenderName(el) {
    const group = el.closest(".msg-s-message-group, .msg-s-event-listitem");
    let nameEl = group && group.querySelector(".msg-s-message-group__name");
    if (!nameEl) {
      // グループ見出しが直前の兄弟にある構造のフォールバック
      const prevGroup = el.closest(".msg-s-event-listitem")?.previousElementSibling;
      nameEl = prevGroup && prevGroup.querySelector?.(".msg-s-message-group__name");
    }
    return clean(nameEl?.textContent);
  }

  // ---- BE 連携（すべて background 経由） ----
  let _tplSig = "";   // 直近に描画したテンプレ署名。admin 更新を取り込みつつ無駄な再描画を避ける。
  async function loadTemplates() {
    const r = await send({ type: "LOAD_TEMPLATES", channel: "linkedin" });
    if (!(r && r.ok)) return;                  // 失敗時は既存テンプレを保持（消さない）
    templates = r.templates || [];
    const sig = JSON.stringify(templates.map((t) => [t.id, t.name, t.body, t.variant]));
    if (sig === _tplSig) return;
    _tplSig = sig;
    renderTemplates();
  }

  // 相手名 → 保存済み contact_id を解決（保存済みでなければ null）。
  async function resolveContact(name) {
    if (!name) { currentContactId = null; return; }
    const r = await send({ type: "FIND_CONTACT_BY_NAME", name });
    const list = r && r.ok ? r.contacts || [] : [];
    // 完全一致を優先、なければ先頭。
    const exact = list.find((c) => (c.name || "").toLowerCase() === name.toLowerCase());
    currentContactId = (exact || list[0])?.id ?? null;
  }

  async function record(payload) {
    // この content script は LinkedIn 専用なので channel=linkedin を常に付与（レポート集計用）。
    const body = { client_key: uuid(), occurred_at: new Date().toISOString(), channel: "linkedin", ...payload };
    if (postedKeys.has(body.client_key)) return null;
    postedKeys.add(body.client_key);
    const r = await send({ type: "RECORD_ACTIVITY", payload: body });
    if (!r || !r.ok) { postedKeys.delete(body.client_key); return null; }
    return r; // {ok, id, saved}
  }

  function fillTemplate(body) {
    const map = { name: currentName || "", phone: "", email: "", company: "", position: "" };
    return (body || "").replace(/\{(\w+)\}/g, (m, k) => (k in map ? map[k] : m));
  }

  // ---- 送信テンプレ挿入＝「送信予定」を装填（実送信は人間が押す） ----
  function insertTemplate(t) {
    const box = document.querySelector(".msg-form__contenteditable, div[contenteditable='true'][role='textbox']");
    const text = fillTemplate(t.body);
    if (box) {
      box.focus();
      // 既存内容を消してテキストノードを入れる（本文は自社文面）。
      box.innerHTML = "";
      const p = document.createElement("p");
      p.textContent = text;
      box.appendChild(p);
      box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    } else {
      copyText(text);
    }
    pendingTemplate = { template_id: t.id, name: t.name, armedName: currentName, armedMs: Date.now() };
    renderConfirm();
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch (_) { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
  }

  async function confirmSent() {
    if (!pendingTemplate) return;
    const tplId = pendingTemplate.template_id;
    const sentName = currentName;
    const contactId = currentContactId;
    pendingTemplate = null;
    renderConfirm();
    const r = await record({ event_type: "sent", contact_id: contactId, template_id: tplId, source: "confirmed" });
    if (r && r.id) lastSent = { id: r.id, name: sentName, contactId, occurredMs: Date.now(), replied: false };
  }

  async function recordReply(source) {
    const link = lastSent && !lastSent.replied && lastSent.name === currentName ? lastSent : null;
    if (link) link.replied = true;
    const respSec = link ? Math.round((Date.now() - link.occurredMs) / 1000) : null;
    await record({
      event_type: "reply",
      contact_id: currentContactId,         // 保存済みのときだけ id（未保存は null→集計対象外）
      replied_to_activity_id: link ? link.id : null,
      response_seconds: respSec != null && respSec >= 0 ? respSec : null,
      source,
    });
  }

  // ---- 新着 bubble を「向きだけ」見て処理（本文は読まない） ----
  function handleBubble(el) {
    const sender = bubbleSenderName(el);
    if (!sender) return;
    const isOutgoing = viewerName && sender.toLowerCase() === viewerName.toLowerCase();
    if (isOutgoing) {
      if (pendingTemplate && currentName === pendingTemplate.armedName) flashConfirm();
      return;
    }
    // received：未応答の sent があり同じ相手なら reply を1件記録（自動）。
    if (lastSent && !lastSent.replied && lastSent.name === currentName) recordReply("inferred");
  }

  function processNode(node) {
    if (!(node instanceof HTMLElement)) return;
    const items = node.classList?.contains("msg-s-event-listitem") ? [node] : [...node.querySelectorAll(".msg-s-event-listitem")];
    for (const it of items) handleBubble(it);
  }

  // =====================================================================
  // UI
  // =====================================================================
  function injectStyles() {
    if (document.getElementById("limsg-style")) return;
    const css = `
    #limsg-card{position:fixed!important;bottom:16px!important;left:16px!important;width:300px!important;background:#fff!important;
      border:1px solid #e5e7eb!important;border-radius:12px!important;box-shadow:0 10px 34px rgba(0,0,0,.2)!important;
      z-index:2147483640!important;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif!important;
      font-size:13px!important;color:#1f2733!important;overflow:hidden!important;}
    #limsg-card *{box-sizing:border-box!important;}
    .limsg-head{display:flex;align-items:center;gap:8px;padding:10px 12px;background:linear-gradient(135deg,#0a66c2,#2563eb);color:#fff;}
    .limsg-head b{font-size:12px;flex:1;letter-spacing:.4px;}
    .limsg-x{cursor:pointer;opacity:.9;font-size:15px;}
    .limsg-body{padding:12px;max-height:62vh;overflow-y:auto;}
    .limsg-name{font-size:15px;font-weight:700;word-break:break-word;}
    .limsg-pill{display:inline-block;margin-top:6px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;}
    .limsg-on{background:#ecfdf5;color:#065f46;} .limsg-off{background:#fef2f2;color:#991b1b;}
    .limsg-lbl{color:#6b7280;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;margin:14px 0 6px;}
    .limsg-tpl{display:flex;align-items:center;gap:8px;border:1px solid #eef0f3;border-radius:7px;padding:6px 8px;margin-bottom:5px;}
    .limsg-tpl .m{flex:1;min-width:0;display:flex;align-items:center;gap:6px;overflow:hidden;}
    .limsg-tpl .nm{font-weight:600;white-space:nowrap;}
    .limsg-tpl .pv{color:#9ca3af;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
    .limsg-var{background:#eef2ff;color:#3730a3;border-radius:6px;padding:1px 6px;font-size:11px;font-weight:600;}
    .limsg-tpl button{padding:5px 8px;border-radius:5px;border:1px solid #d1d5db;background:#fff;cursor:pointer;font-size:11px;flex-shrink:0;}
    .limsg-tpl button.ins{background:#0a66c2;border-color:#0a66c2;color:#fff;}
    .limsg-btn{width:100%;padding:8px;border:1px solid #d1d5db;border-radius:7px;background:#fff;cursor:pointer;font-size:13px;font-weight:600;margin-top:8px;}
    .limsg-btn.ok{background:#16a34a;border-color:#16a34a;color:#fff;}
    .limsg-confirm-row{display:flex;gap:6px;}
    .limsg-confirm-row .limsg-btn{margin-top:0;}
    .limsg-sub{color:#6b7280;font-size:12px;}
    @keyframes limsg-pulse{0%{box-shadow:0 0 0 0 rgba(22,163,74,.5);}70%{box-shadow:0 0 0 8px rgba(22,163,74,0);}100%{box-shadow:0 0 0 0 rgba(22,163,74,0);}}
    .limsg-pulse{animation:limsg-pulse 1s ease-out 2;}
    .limsg-foot{font-size:10px;color:#9ca3af;margin-top:10px;text-align:center;}
    .limsg-foot a{color:#6b7280;}
    .limsg-mini{position:fixed!important;bottom:16px!important;left:16px!important;width:44px!important;height:44px!important;border-radius:50%!important;
      background:linear-gradient(135deg,#0a66c2,#2563eb)!important;color:#fff!important;border:none!important;cursor:pointer!important;
      z-index:2147483640!important;box-shadow:0 6px 20px rgba(0,0,0,.25)!important;font-size:12px!important;display:none!important;align-items:center;justify-content:center;}
    `;
    const s = document.createElement("style"); s.id = "limsg-style"; s.textContent = css;
    document.documentElement.appendChild(s);
  }

  function buildCard() {
    injectStyles();
    const card = document.createElement("div");
    card.id = "limsg-card";
    card.innerHTML = `
      <div class="limsg-head"><b>SNS CRM — LinkedIn</b><span class="limsg-x" id="limsg-min" title="最小化">—</span></div>
      <div class="limsg-body">
        <div id="limsg-contact"></div>
        <div class="limsg-lbl">テンプレート（LinkedIn）<span style="float:right;font-weight:500;text-transform:none"><a href="${API_BASE}/view" target="_blank" style="color:#0a66c2;text-decoration:none">管理 ↗</a></span></div>
        <div id="limsg-confirm"></div>
        <div id="limsg-templates"></div>
        <button class="limsg-btn" id="limsg-reply">＋ 返信が来た（手動）</button>
        <div class="limsg-foot">A/B 集計: <a href="${API_BASE}/view" target="_blank">${API_BASE}/view</a></div>
      </div>`;
    const mini = document.createElement("button");
    mini.className = "limsg-mini"; mini.id = "limsg-mini"; mini.textContent = "CRM"; mini.title = "SNS CRM (LinkedIn) を開く";
    document.body.appendChild(card); document.body.appendChild(mini);
    ui = {
      card, mini,
      contact: card.querySelector("#limsg-contact"),
      confirm: card.querySelector("#limsg-confirm"),
      templates: card.querySelector("#limsg-templates"),
    };
    card.querySelector("#limsg-min").addEventListener("click", () => setCollapsed(true));
    mini.addEventListener("click", () => setCollapsed(false));
    card.querySelector("#limsg-reply").addEventListener("click", () => recordReply("manual"));
    setCollapsed(false); renderContact(); renderTemplates(); renderConfirm();
  }

  function setCollapsed(v) {
    collapsed = v;
    ui.card.style.setProperty("display", v ? "none" : "block", "important");
    ui.mini.style.setProperty("display", v ? "flex" : "none", "important");
  }

  function renderContact() {
    if (!ui.contact) return;
    if (!currentName) { ui.contact.innerHTML = `<div class="limsg-sub">会話を開いてください</div>`; return; }
    const saved = currentContactId != null;
    ui.contact.innerHTML =
      `<div class="limsg-name">${esc(currentName)}</div>` +
      `<div><span class="limsg-pill ${saved ? "limsg-on" : "limsg-off"}">${saved ? "✓ CRM保存済み (#" + currentContactId + ")" : "未保存 — 返信は集計されません"}</span></div>`;
  }

  function renderTemplates() {
    if (!ui.templates) return;
    if (!templates.length) {
      ui.templates.innerHTML = `<div class="limsg-sub">LinkedIn テンプレなし。<a href="${API_BASE}/view" target="_blank">管理画面</a>で追加してください。</div>`;
      return;
    }
    ui.templates.innerHTML = "";
    templates.forEach((t) => {
      const div = document.createElement("div");
      div.className = "limsg-tpl";
      const variant = t.variant ? `<span class="limsg-var">${esc(t.variant)}</span>` : "";
      div.innerHTML =
        `<div class="m" title="${esc(t.body)}"><span class="nm">${esc(t.name)}</span>${variant}<span class="pv">${esc(t.body)}</span></div>` +
        `<button class="ins">挿入</button><button class="cp">⧉</button>`;
      div.querySelector(".ins").addEventListener("click", () => insertTemplate(t));
      div.querySelector(".cp").addEventListener("click", () => copyText(fillTemplate(t.body)));
      ui.templates.appendChild(div);
    });
  }

  function renderConfirm() {
    if (!ui.confirm) return;
    if (!pendingTemplate) { ui.confirm.innerHTML = ""; return; }
    ui.confirm.innerHTML =
      `<div class="limsg-sub">挿入しました → 送信したら確認:</div>` +
      `<div class="limsg-confirm-row">` +
      `<button class="limsg-btn ok" id="limsg-sent">✓ 「${esc(pendingTemplate.name)}」を送信した</button>` +
      `<button class="limsg-btn" id="limsg-cancel" style="width:auto">取消</button></div>`;
    ui.confirm.querySelector("#limsg-sent").addEventListener("click", confirmSent);
    ui.confirm.querySelector("#limsg-cancel").addEventListener("click", () => { pendingTemplate = null; renderConfirm(); });
  }

  function flashConfirm() {
    const b = ui.confirm && ui.confirm.querySelector("#limsg-sent");
    if (b) { b.classList.remove("limsg-pulse"); void b.offsetWidth; b.classList.add("limsg-pulse"); }
  }

  // =====================================================================
  // 起動・監視
  // =====================================================================
  async function onThreadMaybeChanged() {
    if (!alive()) return;
    const name = getThreadName();
    if (name === currentName) return;
    currentName = name;
    pendingTemplate = null;
    lastSent = null;
    await resolveContact(name);
    renderContact(); renderConfirm();
  }

  async function start() {
    buildCard();
    viewerName = getViewerName();
    await loadTemplates();
    await onThreadMaybeChanged();

    const observer = new MutationObserver((muts) => {
      if (!alive()) { observer.disconnect(); return; }
      for (const m of muts) for (const node of m.addedNodes) processNode(node);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    setInterval(onThreadMaybeChanged, 1500);
    setInterval(loadTemplates, 10000);   // admin でのテンプレ更新を ~10 秒で取り込む（変化時のみ再描画）
    // pending の自動失効
    setInterval(() => {
      if (pendingTemplate && Date.now() - pendingTemplate.armedMs > PENDING_TTL_MS) { pendingTemplate = null; renderConfirm(); }
    }, 5000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
