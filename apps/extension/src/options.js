"use strict";

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  apiBaseUrl: "http://localhost:8010",
  accountLabel: "",
};

function setStatus(text, cls) {
  const el = $("status");
  el.textContent = text;
  el.className = cls || "";
}

async function load() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  $("apiBaseUrl").value = cfg.apiBaseUrl;
  $("accountLabel").value = cfg.accountLabel;
}

$("save").addEventListener("click", async () => {
  const apiBaseUrl = $("apiBaseUrl").value.trim().replace(/\/$/, "");
  const accountLabel = $("accountLabel").value.trim();
  await chrome.storage.local.set({ apiBaseUrl, accountLabel });
  setStatus("Saved.", "ok");
});

$("test").addEventListener("click", async () => {
  const apiBaseUrl = $("apiBaseUrl").value.trim().replace(/\/$/, "");
  setStatus("Testing…");
  try {
    // No auth (local-only). GET /contacts confirms the unified backend is up.
    const res = await fetch(`${apiBaseUrl}/contacts`);
    if (res.ok) {
      const body = await res.json();
      setStatus(`OK — backend reachable (${body.length} contacts).`, "ok");
    } else {
      setStatus(`Server returned HTTP ${res.status}.`, "err");
    }
  } catch (e) {
    setStatus(`Cannot reach backend: ${e.message}`, "err");
  }
});

document.addEventListener("DOMContentLoaded", load);
