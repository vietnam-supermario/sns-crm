/*
 * Background service worker.
 *
 * Receives scraped LinkedIn profiles from the content script and POSTs them to
 * the unified CRM backend (POST /contacts/linkedin). No API key (local-only).
 * Keeps lightweight stats in chrome.storage for the popup to display.
 */
"use strict";

const DEFAULTS = {
  apiBaseUrl: "http://localhost:8010",
  accountLabel: "",
  autoCapture: true,
  stats: { saved: 0, failed: 0, lastSavedName: null, lastError: null, lastAt: null },
};

async function getConfig() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

async function updateStats(patch) {
  const { stats } = await chrome.storage.local.get({ stats: DEFAULTS.stats });
  const next = { ...DEFAULTS.stats, ...stats, ...patch, lastAt: new Date().toISOString() };
  await chrome.storage.local.set({ stats: next });
  return next;
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

async function saveProfile(data) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) {
    throw new Error("Backend not configured — set the API URL in Options.");
  }

  // Let the popup-provided account label win over the scraped viewer name.
  const payload = { ...data, captured_by: cfg.accountLabel || data.captured_by || null };

  const res = await fetch(`${cfg.apiBaseUrl.replace(/\/$/, "")}/contacts/linkedin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      detail = body?.error?.message || body?.detail || detail;
    } catch (_) {
      /* non-JSON error body */
    }
    throw new Error(detail);
  }
  return res.json();
}

// Update an existing contact (add phone / email obtained from Lusha,
// ContactOut, etc.). Manual entry — not scraped from LinkedIn.
async function updateContact(id, patch) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) throw new Error("Backend not configured — set the API URL in Options.");
  const res = await fetch(`${cfg.apiBaseUrl.replace(/\/$/, "")}/contacts/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      detail = body?.error?.message || body?.detail || detail;
    } catch (_) {
      /* non-JSON error body */
    }
    throw new Error(detail);
  }
  return res.json();
}

// Partial-match search of the company master (maps a person to a company).
async function searchCompanies(q) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) throw new Error("Backend not configured — set the API URL in Options.");
  const base = cfg.apiBaseUrl.replace(/\/$/, "");
  const url = q && q.trim() ? `${base}/companies?q=${encodeURIComponent(q.trim())}` : `${base}/companies`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json(); // [{ id, name, domain, contact_count }]
}

// Create a company in the master (no matching company found in the picker).
// POST /companies dedups case-insensitively, so re-creating an existing name
// just returns the existing row.
async function createCompany(name) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) throw new Error("Backend not configured — set the API URL in Options.");
  const base = cfg.apiBaseUrl.replace(/\/$/, "");
  const res = await fetch(`${base}/companies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      detail = body?.error?.message || body?.detail || detail;
    } catch (_) {
      /* non-JSON error body */
    }
    throw new Error(detail);
  }
  return res.json(); // { id, name, domain, note, created_at }
}

// Look up whether a LinkedIn URL is already saved (registered vs new).
async function lookupByLinkedin(url) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) throw new Error("Backend not configured — set the API URL in Options.");
  const base = cfg.apiBaseUrl.replace(/\/$/, "");
  const res = await fetch(`${base}/contacts/by-linkedin?url=${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json(); // { found, contact }
}

// --- LinkedIn messaging A/B helpers (channel="linkedin") ---

// Templates for a channel (linkedin / zalo).
async function loadTemplates(channel) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) throw new Error("Backend not configured — set the API URL in Options.");
  const base = cfg.apiBaseUrl.replace(/\/$/, "");
  const url = channel ? `${base}/templates?channel=${encodeURIComponent(channel)}` : `${base}/templates`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Record a metadata-only activity (sent / reply). No message body.
async function recordActivity(payload) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) throw new Error("Backend not configured — set the API URL in Options.");
  const base = cfg.apiBaseUrl.replace(/\/$/, "");
  const res = await fetch(`${base}/activities`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json(); // { id, saved }
}

// Precise name search (name/zalo_name, all tokens) to resolve a contact_id.
async function findContactByName(name) {
  const cfg = await getConfig();
  if (!cfg.apiBaseUrl) throw new Error("Backend not configured — set the API URL in Options.");
  const base = cfg.apiBaseUrl.replace(/\/$/, "");
  const res = await fetch(`${base}/contacts?name=${encodeURIComponent(name)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json(); // [contacts]
}

async function handleScraped(data) {
  const cfg = await getConfig();
  if (!cfg.autoCapture) return { skipped: true };
  try {
    const saved = await saveProfile(data);
    await updateStats({ saved: (await currentSaved()) + 1, lastSavedName: data.name, lastError: null });
    setBadge("✓", "#0a7d33");
    setTimeout(() => setBadge(""), 2500);
    return { ok: true, saved };
  } catch (err) {
    await updateStats({ failed: (await currentFailed()) + 1, lastError: String(err.message || err) });
    setBadge("!", "#b00020");
    return { ok: false, error: String(err.message || err) };
  }
}

async function currentSaved() {
  const { stats } = await chrome.storage.local.get({ stats: DEFAULTS.stats });
  return stats.saved || 0;
}
async function currentFailed() {
  const { stats } = await chrome.storage.local.get({ stats: DEFAULTS.stats });
  return stats.failed || 0;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === "PROFILE_SCRAPED") {
    handleScraped(msg.data).then(sendResponse);
    return true; // async response
  }

  if (msg.type === "SEARCH_COMPANIES") {
    searchCompanies(msg.q)
      .then((companies) => sendResponse({ ok: true, companies }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "CREATE_COMPANY") {
    createCompany(msg.name)
      .then((company) => sendResponse({ ok: true, company }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "LOAD_TEMPLATES") {
    loadTemplates(msg.channel)
      .then((templates) => sendResponse({ ok: true, templates }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "RECORD_ACTIVITY") {
    recordActivity(msg.payload)
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "FIND_CONTACT_BY_NAME") {
    findContactByName(msg.name)
      .then((contacts) => sendResponse({ ok: true, contacts }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "LOOKUP_CONTACT") {
    lookupByLinkedin(msg.url)
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "UPDATE_CONTACT") {
    // Add phone / email to an already-saved contact.
    updateContact(msg.id, msg.patch)
      .then((contact) => sendResponse({ ok: true, contact }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "SAVE_PROFILE_FORCED") {
    // Manual capture from popup — bypasses the autoCapture toggle.
    saveProfile(msg.data)
      .then(async (saved) => {
        await updateStats({ saved: (await currentSaved()) + 1, lastSavedName: msg.data.name, lastError: null });
        sendResponse({ ok: true, saved });
      })
      .catch(async (err) => {
        await updateStats({ failed: (await currentFailed()) + 1, lastError: String(err.message || err) });
        sendResponse({ ok: false, error: String(err.message || err) });
      });
    return true;
  }

  return false;
});
