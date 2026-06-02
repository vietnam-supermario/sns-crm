"use strict";

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  apiBaseUrl: "http://localhost:8010",
  autoCapture: true,
  stats: { saved: 0, failed: 0, lastSavedName: null, lastError: null },
};

function setMsg(text, cls) {
  const el = $("msg");
  el.textContent = text || "";
  el.className = cls || "muted";
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// Show exactly what was scraped — i.e. what will be saved — before/while saving.
function renderPreview(d) {
  const rows = [
    ["名前", d.name],
    ["肩書き", d.headline],
    ["現在の会社", d.current_company],
    ["場所", d.location],
    ["大学", d.education],
    ["接続", `${d.connection_status}${d.connection_degree ? ` (${d.connection_degree})` : ""}`],
    ["URL", d.profile_url],
  ];
  const el = $("preview");
  el.hidden = false;
  el.innerHTML =
    '<div class="ptitle">保存される内容（プレビュー）</div>' +
    rows
      .map(([k, v]) => {
        const missing = !v || v === "unknown";
        return `<div class="prow"><span class="pk">${k}</span><span class="pv ${missing ? "miss" : ""}">${
          v ? escapeHtml(v) : "（取得できず）"
        }</span></div>`;
      })
      .join("");
}

async function refresh() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  $("saved").textContent = cfg.stats.saved || 0;
  $("failed").textContent = cfg.stats.failed || 0;
  $("autoCapture").checked = !!cfg.autoCapture;
  $("backendState").textContent = cfg.apiBaseUrl || "Not set";
  $("backendState").className = cfg.apiBaseUrl ? "ok" : "err";
  $("lastSaved").textContent = cfg.stats.lastSavedName || "—";
  if (cfg.stats.lastError) setMsg(`Last error: ${cfg.stats.lastError}`, "err");
}

$("autoCapture").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ autoCapture: e.target.checked });
});

$("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());

function forceScrape(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: "FORCE_SCRAPE" }, (resp) => {
      // lastError fires when no content script is listening on the tab.
      if (chrome.runtime.lastError) resolve(null);
      else resolve(resp);
    });
  });
}

function saveForced(data) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "SAVE_PROFILE_FORCED", data }, (resp) => {
      if (chrome.runtime.lastError) resolve(null);
      else resolve(resp);
    });
  });
}

$("captureNow").addEventListener("click", async () => {
  setMsg("Reading profile…");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/https:\/\/www\.linkedin\.com\/in\//.test(tab.url || "")) {
    setMsg("Open a LinkedIn profile page (linkedin.com/in/…) first.", "err");
    return;
  }

  let resp = await forceScrape(tab.id);
  if (!resp) {
    // The tab was likely open before the extension loaded, so the content
    // script was never injected. Inject it on demand, then retry once.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["src/linkedin.js"] });
      resp = await forceScrape(tab.id);
    } catch (e) {
      setMsg(`Could not inject into the page: ${e.message}`, "err");
      return;
    }
  }
  if (!resp) {
    setMsg("Could not reach the page. Reload the profile and retry.", "err");
    return;
  }
  if (!resp.ok) {
    setMsg(resp.error || "Profile not detected.", "err");
    return;
  }

  // Show what was scraped (preview of what will be saved) before persisting.
  renderPreview(resp.data);

  // Attach the optional memo typed in the popup.
  const note = $("note").value.trim();
  const data = note ? { ...resp.data, note } : resp.data;

  setMsg("保存中…");
  const saveResp = await saveForced(data);
  if (!saveResp) {
    setMsg("Background worker unavailable.", "err");
  } else if (saveResp.ok) {
    setMsg(`Saved: ${resp.data.name} (${resp.data.connection_status})`, "ok");
    $("note").value = "";
  } else {
    setMsg(saveResp.error || "Save failed.", "err");
  }
  refresh();
});

document.addEventListener("DOMContentLoaded", refresh);
