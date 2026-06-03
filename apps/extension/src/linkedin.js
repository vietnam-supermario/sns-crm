/*
 * Content script — runs on https://www.linkedin.com/in/*
 *
 * Scrapes the profile top card (name, headline, location, education) plus the
 * connection state as seen from the logged-in account, then hands the data to
 * the background service worker which persists it to the backend.
 *
 * LinkedIn is a single-page app: the URL changes via the History API without a
 * full reload, so we poll location.href and re-scrape on change. Selectors are
 * intentionally defensive (multiple fallbacks) because LinkedIn rotates class
 * names; the full top-card text is also shipped in `raw` for debugging.
 */
(() => {
  "use strict";

  // Guard against double-injection: the manifest injects this on fresh loads,
  // and the popup re-injects it on tabs that predate the extension. Without the
  // guard we'd register duplicate intervals/listeners.
  if (window.__liProfileCollectorLoaded) return;
  window.__liProfileCollectorLoaded = true;

  const SCRAPE_RETRY_MS = 800;
  const SCRAPE_MAX_TRIES = 12; // ~10s for lazy-loaded top card
  let lastSentKey = null;
  let currentHref = null;
  let panel = null; // floating side panel API (set by buildPanel)

  const clean = (s) => (s ? s.replace(/\s+/g, " ").trim() : null);

  function text(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const t = clean(el && el.textContent);
      if (t) return t;
    }
    return null;
  }

  function canonicalProfileUrl() {
    const m = location.pathname.match(/\/in\/([^/]+)/);
    if (!m) return null;
    return `${location.origin}/in/${m[1]}/`;
  }

  function nameFromTitle() {
    // LinkedIn tab title is reliably "Name - Headline | LinkedIn" or
    // "(3) Name | LinkedIn" — a robust fallback when CSS class names rotate.
    let t = document.title || "";
    t = t.replace(/^\(\d+\+?\)\s*/, ""); // strip unread-count prefix
    t = t.replace(/\s*[|·]\s*LinkedIn.*$/i, ""); // strip "| LinkedIn"
    t = t.split(" - ")[0]; // strip "- headline"
    t = clean(t);
    return t && !/^linkedin$/i.test(t) ? t : null;
  }

  function getName() {
    return (
      text([
        "main h1",
        ".text-heading-xlarge",
        ".pv-text-details__left-panel h1",
        ".artdeco-entity-lockup__title",
        "h1",
      ]) || nameFromTitle()
    );
  }

  function headlineFromTitle() {
    // "Name - Headline | LinkedIn" -> "Headline"
    let t = document.title || "";
    t = t.replace(/^\(\d+\+?\)\s*/, "");
    t = t.replace(/\s*[|·]\s*LinkedIn.*$/i, "");
    const idx = t.indexOf(" - ");
    return idx >= 0 ? clean(t.slice(idx + 3)) : null;
  }

  // Lines like "500+ connections" / "1,234 フォロビュアー" / "Mutual" are meta,
  // not the headline or location — filter them out of the loose selectors.
  function looksLikeMeta(t) {
    return /follower|connection|mutual|つながり|フォロ|相互|người theo dõi|kết nối|người/i.test(t);
  }

  function getHeadline() {
    // The headline sits in the top card, distinct from the location line.
    const sels = [
      ".pv-text-details__left-panel .text-body-medium",
      ".text-body-medium.break-words",
      "main .text-body-medium",
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        const t = clean(el.textContent);
        if (t && !looksLikeMeta(t)) return t;
      }
    }
    return headlineFromTitle();
  }

  function getLocation() {
    const sels = [
      ".text-body-small.inline.t-black--light.break-words",
      ".pv-text-details__left-panel .text-body-small.t-black--light",
      "main .text-body-small.t-black--light",
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        const t = clean(el.textContent);
        // Location is free text; reject meta rows and counts ("500+ …").
        if (t && !looksLikeMeta(t) && !/^\d/.test(t)) return t;
      }
    }
    return null;
  }

  function getEducation() {
    // Primary: the dedicated Education section.
    const anchor = document.getElementById("education");
    const section = anchor && anchor.closest("section");
    if (section) {
      const el = section.querySelector(
        ".hoverable-link-text span[aria-hidden='true'], .t-bold span[aria-hidden='true'], .pvs-entity span[aria-hidden='true']"
      );
      const t = clean(el && el.textContent);
      if (t) return t;
    }
    // Fallback: top-card education pill (button next to school logo).
    const eduBtn = document.querySelector(
      "[aria-label*='Education'] span[aria-hidden='true'], .pv-text-details__right-panel button[aria-label*='Education']"
    );
    return clean(eduBtn && eduBtn.textContent) || null;
  }

  function isSelfProfile() {
    // "Add profile section" / "Open to" / "Enhance profile" appear only on
    // your own profile; the action bar there has no Connect/Message buttons.
    const labels = Array.from(document.querySelectorAll("main button, main a"))
      .map((b) => clean(b.getAttribute("aria-label") || b.textContent) || "")
      .join(" | ")
      .toLowerCase();
    return (
      labels.includes("add profile section") ||
      labels.includes("enhance profile") ||
      labels.includes("edit intro")
    );
  }

  function getConnectionDegree() {
    // .dist-value / .distance-badge are language-independent containers, but
    // their text is localized ("1st" / "1次" / "cấp 1" …). Normalise by the
    // leading digit so the value is "1st" | "2nd" | "3rd" regardless of locale.
    const el = document.querySelector(".distance-badge, .dist-value");
    const raw = clean(el && el.textContent);
    if (!raw) return null;
    const m = raw.match(/[123]/);
    if (!m) return null;
    return { 1: "1st", 2: "2nd", 3: "3rd" }[m[0]];
  }

  function hasActionLabel(needles) {
    const main = document.querySelector("main");
    if (!main) return false;
    const list = (Array.isArray(needles) ? needles : [needles]).map((s) => s.toLowerCase());
    return Array.from(main.querySelectorAll("button, a")).some((el) => {
      const label = (el.getAttribute("aria-label") || el.textContent || "").toLowerCase();
      return list.some((n) => label.includes(n));
    });
  }

  /**
   * A top-card "Connect" / invite action is offered ONLY for people the viewer
   * is NOT yet connected to — it never appears for an existing 1st-degree
   * connection (which shows Message / Remove connection instead). So its mere
   * presence is the authoritative "not a friend" signal.
   *
   * We match the action label carefully so it is NOT triggered by the
   * "500+ connections" count link, which also contains the substring "connect":
   *   - \bconnect\b excludes the plural "connections"
   *   - labels containing digits (counts like "500+ connections" / "kết nối") are skipped
   */
  function hasConnectAction() {
    const main = document.querySelector("main");
    if (!main) return false;
    return Array.from(main.querySelectorAll("button, a")).some((el) => {
      const l = (el.getAttribute("aria-label") || el.textContent || "").toLowerCase();
      if (/\d/.test(l)) return false; // skip "500+ connections / kết nối" counts
      return (
        /\bconnect\b/.test(l) || // en: "Connect" / "Invite … to connect"
        /つながりを申請|つながる|つながりに招待/.test(l) || // ja
        /\bkết nối\b|\bket noi\b/.test(l) // vi
      );
    });
  }

  /**
   * 友達済みか — the connection state from the viewer's account:
   *   self | connected (1st) | pending | not_connected | unknown
   * The Connect/invite action and a Pending invite are the most reliable
   * signals and take priority over the degree badge, because the badge text can
   * be mis-read (e.g. a "1st" inside a headline). Only when no such action is
   * present do we trust the degree.
   */
  function getConnectionStatus(degree) {
    if (isSelfProfile()) return "self";
    // 友達申請を送った相手 → pending。送信後の UI は環境により様々なので、
    // 「保留中」表示だけでなく「取り消す / Withdraw」「招待を送信済み」も拾う。
    // これらのラベルは未承認の招待が出ている相手にしか現れないため pending の確実な signal。
    if (hasActionLabel([
      "pending", "保留",                                  // en / ja: Pending / 保留中
      "đang chờ", "dang cho",                              // vi: Đang chờ
      "withdraw", "招待を取り消", "申請を取り消", "取り消", // 取り消し（Withdraw invitation）
      "rút lại", "rut lai", "hủy lời mời", "huy loi moi",  // vi: 取り消し
      "invitation sent", "招待を送信", "申請済み", "送信済み", // 送信済み表示
      "đã gửi lời mời", "da gui loi moi",                  // vi: 送信済み
    ])) return "pending";
    // A Connect action means we are NOT connected — overrides any degree value.
    if (hasConnectAction()) return "not_connected";
    if (degree === "1st") return "connected";
    if (degree === "2nd" || degree === "3rd") return "not_connected";
    return "unknown";
  }

  function getViewerLabel() {
    const me = document.querySelector("img.global-nav__me-photo");
    const alt = clean(me && me.getAttribute("alt"));
    if (!alt) return null;
    return alt.replace(/^photo of\s*/i, "").trim() || null;
  }

  // LinkedIn now ships obfuscated, rotating CSS class names (e.g. "_6bc9d9b3
  // d66d9a40 …"), so class-based selectors are unreliable. Instead we read the
  // top card's leaf text nodes in document order and classify them by POSITION,
  // which survives class churn. The identity block always runs:
  //   name → [degree] → headline → [current "Company · School"] → location
  // and ends at "Contact info" / followers / connections.
  function leafTexts(root) {
    const out = [];
    root.querySelectorAll("*").forEach((el) => {
      if (el.children.length === 0) {
        const t = clean(el.textContent);
        if (t) out.push(t);
      }
    });
    return out;
  }

  function parseIdentity(leaves, name) {
    const res = {
      headline: null,
      location: null,
      education: null,
      current_company: null,
      degree: null,
    };
    if (!leaves.length) return res;

    let start = name ? leaves.findIndex((t) => t.toLowerCase() === name.toLowerCase()) : 0;
    if (start < 0) start = 0;

    const isContactInfo = (t) => /contact info|連絡先|thông tin liên hệ|liên hệ/i.test(t);
    const isCount = (t) =>
      /\d[\d,. ]*\s*(followers|connections|フォロワー|つながり|người theo dõi|người|kết nối)/i.test(t) ||
      /^(followers|connections)$/i.test(t);
    const isSectionHdr = (t) => /^(about|概要|activity|featured|アクティビティ|注目)$/i.test(t);
    const isBoundary = (t) => isContactInfo(t) || isCount(t) || isSectionHdr(t);

    const block = [];
    let bi = leaves.length;
    for (let i = start + 1; i < leaves.length && block.length < 10; i++) {
      if (isBoundary(leaves[i])) {
        bi = i;
        break;
      }
      block.push(leaves[i]);
    }

    // Top-card "pills" below the identity block: current company, then school.
    // LinkedIn renders them in that order between "Contact info" and the
    // follower/connection counts.
    const pills = [];
    let j = bi;
    if (j < leaves.length && isContactInfo(leaves[j])) j++;
    for (; j < leaves.length && pills.length < 3; j++) {
      const t = leaves[j];
      if (/^[·•‧]\s*$/.test(t)) continue;
      if (isCount(t) || isSectionHdr(t)) break;
      if (t.length > 1) pills.push(t);
    }
    if (pills.length) res.current_company = pills[0];

    // Connection degree, locale-normalised ("· 3rd" / "2次" / "cấp 1" → 1st/2nd/3rd).
    for (const t of block) {
      const m = t.match(/^[·•‧\s]*([123])(st|nd|rd)/i) || t.match(/\b([123])(st|nd|rd|次)\b/i);
      if (m) {
        res.degree = { 1: "1st", 2: "2nd", 3: "3rd" }[m[1]];
        break;
      }
    }

    const isDotOrDegree = (t) =>
      /^[·•‧]\s*$/.test(t) || /^[·•‧\s]*[123](st|nd|rd|次)?[·•‧\s]*$/i.test(t);
    const cand = block.filter((t) => !isDotOrDegree(t) && t.length > 1);

    if (cand.length) res.headline = cand[0]; // line right after the name

    // Location: last candidate that looks like a place (no "·"/"|" separators,
    // and either has a comma or is short).
    for (let i = cand.length - 1; i >= 1; i--) {
      const t = cand[i];
      if (/[·|]/.test(t)) continue;
      if (/,/.test(t) || t.split(/\s+/).length <= 4) {
        res.location = t;
        break;
      }
    }

    // Education: a candidate or pill naming a school. Prefer a school-keyword
    // match (in the identity block or pills); fall back to the 2nd pill, which
    // is LinkedIn's education slot.
    const eduKw = /(university|college|institute|đại học|cao đẳng|大学|学院|trường|school)/i;
    const eduFrom = (t) => {
      const parts = t.split(/\s*[·•]\s*/);
      return clean(parts.find((p) => eduKw.test(p)) || t);
    };
    const kwHit = [...cand, ...pills].find((t) => eduKw.test(t));
    if (kwHit) res.education = eduFrom(kwHit);
    else if (pills.length >= 2) res.education = pills[1];

    return res;
  }

  function scrapeOnce() {
    const profile_url = canonicalProfileUrl();
    if (!profile_url) return null;
    const name = getName();
    if (!name) return null; // top card not ready yet

    const main = document.querySelector("main");
    const parsed = main ? parseIdentity(leafTexts(main), name) : {};

    // Prefer the dedicated distance badge (.dist-value/.distance-badge) over the
    // leaf-text degree, which can pick up a stray "1st" from a headline.
    let degree = getConnectionDegree() || parsed.degree;
    const connection_status = getConnectionStatus(degree);
    // Reconcile a mis-read badge with the authoritative status so the stored
    // degree never contradicts it (e.g. "not_connected" + "1st").
    if (connection_status === "not_connected" && degree === "1st") degree = null;
    if (connection_status === "connected") degree = "1st";

    return {
      profile_url,
      name,
      // Position-based first (class-independent), with class/title fallbacks.
      headline: parsed.headline || getHeadline(),
      location: parsed.location || getLocation(),
      education: parsed.education || getEducation(),
      current_company: parsed.current_company || null,
      connection_degree: degree,
      connection_status,
      captured_by: getViewerLabel(),
      // Data minimization: only the named public fields above plus lightweight
      // capture metadata — no free-text DOM dump.
      raw: {
        page_title: document.title,
        scraped_at: new Date().toISOString(),
      },
    };
  }

  // After the extension is reloaded/updated, content scripts injected into
  // already-open tabs keep running but their chrome.runtime context is gone
  // (chrome.runtime.id becomes undefined). Touching chrome APIs then throws
  // and the browser logs "chrome-extension://invalid/". We detect that and
  // shut our timers down instead of looping forever.
  function extensionAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function send(data, { force } = {}) {
    if (!extensionAlive()) return;
    const key = `${data.profile_url}|${data.connection_status}|${data.name}`;
    if (!force && key === lastSentKey) return;
    lastSentKey = key;
    try {
      chrome.runtime.sendMessage({ type: "PROFILE_SCRAPED", data }, () => {
        // Swallow "receiving end does not exist" races during navigation.
        void chrome.runtime.lastError;
      });
    } catch (_) {
      // Context invalidated mid-call — ignore; the poller will self-stop.
    }
  }

  // "Rich" = the top card's TEXT has rendered. We deliberately exclude the
  // connection signal here: the degree badge / Connect button paint early, so
  // including them would let us send a name+status record before the headline
  // and location text blocks finish rendering (the bug that left those empty).
  function isRich(data) {
    return Boolean(data && (data.headline || data.location || data.education));
  }

  function attempt({ force } = {}, tries = 0) {
    const data = scrapeOnce();
    // Wait for the top card to render; only accept a thin (title-only) record
    // once we've exhausted the retry budget.
    if (data && (isRich(data) || tries >= SCRAPE_MAX_TRIES)) {
      send(data, { force });
      return;
    }
    if (tries < SCRAPE_MAX_TRIES) {
      setTimeout(() => attempt({ force }, tries + 1), SCRAPE_RETRY_MS);
    }
  }

  // Auto-capture only on the profile root (/in/<slug>/), NOT sub-pages like
  // /in/<slug>/recent-activity/ or post overlays — those have non-profile
  // titles (e.g. "Post") and would create junk bookmarks.
  function isProfileRoot() {
    return /^\/in\/[^/]+\/?$/.test(location.pathname);
  }

  function onLocationMaybeChanged() {
    // Stale instance from a previous extension version — stop polling.
    if (!extensionAlive()) {
      clearInterval(pollTimer);
      return;
    }
    if (location.href === currentHref) return;
    currentHref = location.href;
    lastSentKey = null;
    if (panel) panel.onNavigate(); // re-read profile + refresh 登録済み/NEW state
    if (isProfileRoot()) {
      attempt();
    }
  }

  // Promise wrapper around chrome.runtime.sendMessage for the panel actions.
  function sendBg(message) {
    return new Promise((resolve) => {
      if (!extensionAlive()) return resolve({ ok: false, error: "拡張を再読み込み後、ページを更新してください" });
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          void chrome.runtime.lastError;
          resolve(resp || { ok: false, error: "no response" });
        });
      } catch (_) {
        resolve({ ok: false, error: "拡張を再読み込み後、ページを更新してください" });
      }
    });
  }

  // ── Floating side panel (Lusha / ContactOut style): a right-edge launcher
  // that opens a panel to save the profile and then add phone / email obtained
  // from those tools. Built in a Shadow DOM so LinkedIn's CSS can't bleed in.
  function buildPanel() {
    if (document.getElementById("__crm_host")) return;
    const host = document.createElement("div");
    host.id = "__crm_host";
    (document.body || document.documentElement).appendChild(host);
    const sh = host.attachShadow({ mode: "open" });
    sh.innerHTML = `
      <style>
        :host { color-scheme: light; }
        * { box-sizing:border-box; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
        .launcher { position:fixed; right:0; top:460px; z-index:2147483646; display:flex;
          flex-direction:column; align-items:center; gap:6px; padding:11px 7px; cursor:pointer;
          background:#2563eb; color:#fff; border-radius:10px 0 0 10px; box-shadow:-2px 2px 10px rgba(0,0,0,.22); }
        .launcher:hover { filter:brightness(1.08); }
        .launcher .logo { font-size:16px; line-height:1; }
        .launcher .vlabel { writing-mode:vertical-rl; text-orientation:mixed; font-size:12px; font-weight:700; letter-spacing:1px; }
        .launcher .st { writing-mode:vertical-rl; text-orientation:mixed; font-size:10px; font-weight:800;
          letter-spacing:1px; padding:3px 3px; border-radius:6px; min-height:14px; }
        .launcher.new .st { background:#fff; color:#b45309; }
        .launcher.saved { background:#0a7d33; }
        .launcher.saved .st { background:rgba(255,255,255,.22); color:#fff; }
        /* Expanded view: a small card pinned to the BOTTOM-RIGHT (not a full-height drawer). */
        .panel { position:fixed; right:16px; bottom:16px; width:330px; max-width:88vw; max-height:78vh; z-index:2147483647;
          background:#fff; color:#1f2733; border:1px solid #e6e8ec; border-radius:14px; box-shadow:0 14px 44px rgba(0,0,0,.28);
          display:flex; flex-direction:column; font-size:14px; overflow:hidden;
          opacity:0; transform:translateY(12px) scale(.98); pointer-events:none;
          transition:opacity .18s ease, transform .18s ease; }
        .panel.open { opacity:1; transform:none; pointer-events:auto; }
        .phead { display:flex; align-items:center; gap:8px; padding:13px 14px; border-bottom:1px solid #eef0f3; }
        .phead .t { font-weight:700; font-size:13px; letter-spacing:.5px; flex:1; }
        .phead .state { font-size:10px; font-weight:800; padding:3px 8px; border-radius:999px; }
        .phead .state.new { background:#fff3e0; color:#b45309; } .phead .state.saved { background:#e6f7ec; color:#0a7d33; }
        .phead .x { cursor:pointer; color:#b0b7c0; font-size:18px; line-height:1; }
        .phead .x:hover { color:#5e6d77; }
        .pbody { padding:14px; overflow-y:auto; display:flex; flex-direction:column; gap:16px; }
        /* profile header */
        .prof .nm { font-weight:700; font-size:16px; line-height:1.2; }
        .prof .hl { color:#5e6d77; font-size:12px; margin-top:4px; }
        .pill { display:inline-block; margin-top:8px; padding:2px 9px; border-radius:999px; font-size:11px; font-weight:600; }
        .cs-connected { background:#d6f5e0; color:#0a7d33; } .cs-pending { background:#fff1cc; color:#8a6100; }
        .cs-not_connected { background:#ffe0e0; color:#b00020; } .cs-self { background:#e3e8ff; color:#2741b0; }
        .cs-unknown { background:#eceff1; color:#8a93a2; }
        /* sections */
        .sec { display:flex; flex-direction:column; gap:8px; }
        .seclbl { font-size:11px; font-weight:700; color:#8a93a2; text-transform:uppercase; letter-spacing:.6px; }
        .seclbl .sub2 { font-weight:500; text-transform:none; letter-spacing:0; color:#aeb4bd; margin-left:6px; }
        .row { display:flex; gap:6px; }
        input.f { width:100%; padding:9px 11px; border:1px solid #dfe3e8; border-radius:9px; font-size:13px; background:#fff; color:#1f2733; }
        input.f::placeholder { color:#9aa3ad; }
        input.f:focus { outline:none; border-color:#2563eb; }
        .row input.f { flex:1; }
        .colist { max-height:148px; overflow-y:auto; border:1px solid #eef0f3; border-radius:9px; }
        .colist:empty { display:none; }
        .coitem { padding:9px 11px; cursor:pointer; font-size:13px; border-bottom:1px solid #f3f4f6; display:flex; align-items:center; justify-content:space-between; gap:8px; }
        .coitem:last-child { border-bottom:none; }
        .coitem:hover { background:#f5f8ff; }
        .coitem.sel { background:#e7efff; font-weight:600; color:#1d4ed8; }
        .coitem .cnt { color:#aeb4bd; font-size:11px; font-weight:500; }
        .coitem.note { cursor:default; color:#aeb4bd; font-size:12px; }
        .coitem.note:hover { background:none; }
        .coitem.add { color:#1d4ed8; font-weight:600; }
        .coitem.add:hover { background:#eef4ff; }
        /* footer action */
        .pfoot { border-top:1px solid #eef0f3; padding:12px 14px; }
        .msg { font-size:12px; color:#5e6d77; min-height:16px; margin-bottom:8px; }
        .msg:empty { display:none; }
        .msg.err { color:#b00020; } .msg.ok { color:#0a7d33; }
        .b { width:100%; padding:11px; border-radius:9px; border:1px solid #dfe3e8; background:#fff; cursor:pointer; font-size:14px; font-weight:600; }
        .b:hover { background:#f3f4f6; }
        .b.primary { background:#2563eb; color:#fff; border-color:#2563eb; }
        .b.primary:hover { background:#1d4ed8; }
        .b:disabled { opacity:.5; cursor:default; }
        .b.sm { width:auto; padding:9px 13px; font-size:13px; }
      </style>
      <div class="launcher" id="cl" title="CRM に保存 / 電話・メール更新">
        <span class="logo">◎</span><span class="vlabel">CRM</span><span class="st" id="cstat"></span>
      </div>
      <div class="panel" id="cp">
        <div class="phead">
          <span class="t">CRM</span>
          <span class="state" id="cstate"></span>
          <span class="x" id="cx">✕</span>
        </div>
        <div class="pbody">
          <div class="prof" id="cprof"><div class="nm">プロフィール未検出</div></div>
          <div class="sec">
            <div class="seclbl">会社（マスターに紐付け）</div>
            <div class="row">
              <input class="f" id="cco" placeholder="会社名の一部で検索…" />
              <button class="b sm" id="ccobtn">検索</button>
            </div>
            <div class="colist" id="ccolist"></div>
          </div>
          <div class="sec">
            <div class="seclbl">連絡先<span class="sub2">Lusha / ContactOut の値を手入力</span></div>
            <input class="f" id="cphone" placeholder="電話番号  +84 …" />
            <input class="f" id="cemail" type="email" placeholder="メール  name@example.com" />
          </div>
        </div>
        <div class="pfoot">
          <div class="msg" id="csmsg"></div>
          <button class="b primary" id="csave">CRM に保存</button>
        </div>
      </div>`;

    const $ = (id) => sh.getElementById(id);
    const launcher = $("cl"), pnl = $("cp"), statEl = $("cstat"), stateEl = $("cstate");
    const profEl = $("cprof"), saveBtn = $("csave"), saveMsg = $("csmsg");
    const phoneIn = $("cphone"), emailIn = $("cemail");
    const coIn = $("cco"), coBtn = $("ccobtn"), coList = $("ccolist");
    let savedId = null;
    let current = null; // last scraped profile
    let selectedCompany = null; // { id, name } chosen from the master

    function setMsg(text, kind) { saveMsg.textContent = text || ""; saveMsg.className = "msg" + (kind ? " " + kind : ""); }
    // Header chip + right-edge launcher badge, kept in sync.
    function setState(kind) {
      launcher.classList.remove("new", "saved");
      stateEl.classList.remove("new", "saved");
      if (kind === "saved") { launcher.classList.add("saved"); statEl.textContent = "済"; stateEl.className = "state saved"; stateEl.textContent = "登録済み"; }
      else if (kind === "new") { launcher.classList.add("new"); statEl.textContent = "NEW"; stateEl.className = "state new"; stateEl.textContent = "NEW"; }
      else { statEl.textContent = kind === "loading" ? "…" : ""; stateEl.className = "state"; stateEl.textContent = ""; }
    }

    // ---- 会社マッピング（部分一致でマスター検索）----
    // addName を渡すと「＋『name』を新規登録」の行を出し、その場でマスターに作成できる。
    function renderCompanyMatches(list, note, addName) {
      const rows = [`<div class="coitem ${selectedCompany ? "" : "sel"}" data-id="">— 紐付けなし</div>`];
      (list || []).forEach((co) => {
        const sel = selectedCompany && selectedCompany.id === co.id ? "sel" : "";
        const nm = (co.name || "").replace(/[&<>"]/g, "");
        rows.push(`<div class="coitem ${sel}" data-id="${co.id}" data-name="${nm}">${nm}<span class="cnt">${co.contact_count ?? 0}</span></div>`);
      });
      if (addName) {
        const an = addName.replace(/[&<>"]/g, "");
        rows.push(`<div class="coitem add" data-add="${an}">＋「${an}」を新規登録</div>`);
      }
      if (note) rows.push(`<div class="coitem note">${note}</div>`);
      coList.innerHTML = rows.join("");
      coList.querySelectorAll(".coitem:not(.note):not(.add)").forEach((el) =>
        el.addEventListener("click", () => {
          const id = el.dataset.id;
          selectedCompany = id ? { id: Number(id), name: el.dataset.name } : null;
          coList.querySelectorAll(".coitem").forEach((x) => x.classList.toggle("sel", x === el));
        })
      );
      const addEl = coList.querySelector(".coitem.add");
      if (addEl) addEl.addEventListener("click", () => createCompany(addEl.dataset.add));
    }
    // マスターに無い会社をその場で登録（POST /companies は大小無視で重複排除）。
    async function createCompany(name) {
      name = (name || "").trim();
      if (!name) return;
      setMsg("会社を登録中…");
      const resp = await sendBg({ type: "CREATE_COMPANY", name });
      if (!resp || !resp.ok || !resp.company) {
        return setMsg("会社登録に失敗: " + (resp && resp.error ? resp.error : "unknown"), "err");
      }
      selectedCompany = { id: resp.company.id, name: resp.company.name };
      setMsg(`会社「${resp.company.name}」を登録しました`, "ok");
      searchCompanies(resp.company.name); // 一覧を更新（登録した会社が選択済みで出る）
    }
    async function searchCompanies(q) {
      const resp = await sendBg({ type: "SEARCH_COMPANIES", q });
      if (!resp || !resp.ok) return renderCompanyMatches([], "会社検索に失敗");
      const list = resp.companies || [];
      // 入力語と完全一致（大小無視）が無ければ「新規登録」を出す。
      const typed = (q || "").trim();
      const exact = typed && list.some((c) => (c.name || "").toLowerCase() === typed.toLowerCase());
      renderCompanyMatches(
        list,
        typed && !list.length ? "一致なし — 下の行で新規登録できます" : "",
        typed && !exact ? typed : null
      );
    }
    coBtn.addEventListener("click", () => searchCompanies(coIn.value));
    coIn.addEventListener("keydown", (e) => { if (e.key === "Enter") searchCompanies(coIn.value); });

    async function syncLauncher(tries = 0) {
      const d = scrapeOnce();
      const url = d && d.profile_url;
      if (!url) { // top card not ready yet — retry a few times
        if (tries < SCRAPE_MAX_TRIES) return void setTimeout(() => syncLauncher(tries + 1), SCRAPE_RETRY_MS);
        return setState("");
      }
      setState("loading");
      const resp = await sendBg({ type: "LOOKUP_CONTACT", url });
      if (!resp || !resp.ok) return setState("");
      setState(resp.found ? "saved" : "new");
    }

    async function refresh() {
      current = scrapeOnce();
      savedId = null;
      selectedCompany = null;
      setMsg("");
      phoneIn.value = ""; emailIn.value = ""; coList.innerHTML = ""; coIn.value = "";
      if (!current || !current.name) {
        profEl.innerHTML = `<div class="nm">プロフィール未検出</div>`;
        saveBtn.disabled = true;
        saveBtn.textContent = "CRM に保存";
        setState("");
        return;
      }
      const st = current.connection_status || "unknown";
      profEl.innerHTML =
        `<div class="nm"></div><div class="hl"></div>` +
        `<span class="pill cs-${st}">${st}${current.connection_degree ? " " + current.connection_degree : ""}</span>`;
      profEl.querySelector(".nm").textContent = current.name;
      profEl.querySelector(".hl").textContent = current.headline || current.current_company || "";
      saveBtn.disabled = false;
      // Already registered? Prefill phone / email / company and switch to update mode.
      const resp = await sendBg({ type: "LOOKUP_CONTACT", url: current.profile_url });
      if (resp && resp.ok && resp.found && resp.contact) {
        savedId = resp.contact.id;
        phoneIn.value = resp.contact.phone || "";
        emailIn.value = resp.contact.email || "";
        if (resp.contact.company_id) selectedCompany = { id: resp.contact.company_id, name: resp.contact.company_name };
        setState("saved");
        saveBtn.textContent = "更新（上書き保存）";
      } else {
        setState("new");
        saveBtn.textContent = "CRM に保存";
      }
      // Prefill + auto-search the company master with the scraped/linked name.
      coIn.value = (selectedCompany && selectedCompany.name) || current.current_company || "";
      if (coIn.value.trim()) searchCompanies(coIn.value);
    }

    function open() { pnl.classList.add("open"); refresh(); }
    function close() { pnl.classList.remove("open"); }
    launcher.addEventListener("click", () => (pnl.classList.contains("open") ? close() : open()));
    $("cx").addEventListener("click", close);

    // One action: upsert the profile, then apply company / phone / email in a
    // single follow-up PATCH. No separate "update" step — re-saving overwrites.
    saveBtn.addEventListener("click", async () => {
      if (!current) return;
      saveBtn.disabled = true;
      setMsg("保存中…");
      const resp = await sendBg({ type: "SAVE_PROFILE_FORCED", data: current });
      if (!resp || !resp.ok || !resp.saved) {
        saveBtn.disabled = false;
        return setMsg("失敗: " + (resp && resp.error ? resp.error : "unknown"), "err");
      }
      savedId = resp.saved.id;
      setState("saved");
      saveBtn.textContent = "更新（上書き保存）";

      const patch = {};
      const ph = phoneIn.value.trim(), em = emailIn.value.trim();
      if (ph) patch.phone = ph;
      if (em) patch.email = em;
      if (selectedCompany && selectedCompany.id) patch.company_id = selectedCompany.id;
      let extra = null;
      if (Object.keys(patch).length) {
        const pr = await sendBg({ type: "UPDATE_CONTACT", id: savedId, patch });
        if (!pr || !pr.ok) extra = "（電話/メール/会社の保存に失敗: " + (pr && pr.error) + "）";
      }
      saveBtn.disabled = false;
      const co = selectedCompany ? ` · ${selectedCompany.name}` : "";
      setMsg(extra ? `保存（#${savedId}）${extra}` : `保存しました（#${savedId}${co}）`, extra ? "err" : "ok");
    });

    panel = {
      onNavigate: () => {
        if (pnl.classList.contains("open")) refresh();
        syncLauncher();
      },
    };
    syncLauncher(); // initial 登録済み / NEW state
  }

  // Initial run.
  currentHref = location.href;
  buildPanel();
  if (isProfileRoot()) attempt();

  // SPA navigation detection: poll + patch history methods.
  const pollTimer = setInterval(onLocationMaybeChanged, 1500);
  for (const fn of ["pushState", "replaceState"]) {
    const orig = history[fn];
    history[fn] = function () {
      const r = orig.apply(this, arguments);
      setTimeout(onLocationMaybeChanged, 50);
      return r;
    };
  }
  window.addEventListener("popstate", onLocationMaybeChanged);

  // Manual capture triggered from the popup: just return the scraped data so
  // the popup can forward it to the background as a forced save (bypassing the
  // auto-capture toggle). We don't send() here to avoid a duplicate POST.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "FORCE_SCRAPE") {
      const data = scrapeOnce();
      if (data) {
        sendResponse({ ok: true, data });
      } else {
        sendResponse({ ok: false, error: "Profile not detected on this page yet." });
      }
    }
    return true;
  });
})();
