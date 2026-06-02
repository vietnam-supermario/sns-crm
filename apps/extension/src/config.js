/* Single source of truth for the unified backend base URL.
 * Loaded before the per-site content scripts; exposed on globalThis so the
 * other content-script files (which share this isolated world) can read it. */
globalThis.CRM_API_BASE = "http://localhost:8010";
