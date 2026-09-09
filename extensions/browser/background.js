// background.js — Closure Capture service worker (MV3, module).
//
// Central helper for the extension. The popup talks to it over
// chrome.runtime.sendMessage; keeping the logic here means the extraction +
// POST flow lives in one place and can be reused (e.g. by a future keyboard
// command that captures without opening the popup).
//
// Messages handled (all resolve to a plain object, never throw across the port):
//   { type: "capture", note }   -> extract active tab + POST /capture
//   { type: "context" }         -> just extract the active tab context
//   { type: "health" }          -> GET /health
//   { type: "recent", n }       -> GET /recent?n=N
//
// The command "_execute_action" (Alt+Shift+C) is handled by Chrome itself:
// it opens the action popup, so no listener is required here. We still keep a
// commands.onCommand listener as a defensive no-op / logging hook in case the
// binding is ever repointed to a custom command.

const DEFAULT_ENDPOINT = "http://127.0.0.1:8787";

// The function injected into the page. Defined inline (not imported) so it is
// serializable for chrome.scripting.executeScript. Kept in sync with content.js.
function extractPageContext() {
  function metaContent(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const c = el.getAttribute("content") || el.getAttribute("href");
        if (c && c.trim()) return c.trim();
      }
    }
    return "";
  }
  const url =
    metaContent(['link[rel="canonical"]', 'meta[property="og:url"]']) ||
    document.location.href;
  const title =
    metaContent(['meta[property="og:title"]', 'meta[name="twitter:title"]']) ||
    document.title ||
    "";
  const author = metaContent([
    'meta[name="author"]',
    'meta[property="article:author"]',
    'meta[name="twitter:creator"]',
  ]);
  let selectionText = "";
  try {
    const sel = window.getSelection();
    if (sel) selectionText = sel.toString().trim();
  } catch (_) {
    selectionText = "";
  }
  let html = "";
  try {
    html = document.documentElement ? document.documentElement.outerHTML : "";
  } catch (_) {
    html = "";
  }
  return { url, title, author, selectionText, html };
}

async function getEndpoint() {
  try {
    const { endpoint } = await chrome.storage.local.get("endpoint");
    if (typeof endpoint === "string" && endpoint.trim()) {
      return endpoint.trim().replace(/\/+$/, "");
    }
  } catch (_) {
    /* fall through to default */
  }
  return DEFAULT_ENDPOINT;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

// Run extractPageContext in the active tab and return its result.
async function extractActiveTab() {
  const tab = await getActiveTab();
  if (!tab || tab.id == null) {
    throw new Error("No active tab to capture.");
  }
  if (/^(chrome|edge|about|chrome-extension|moz-extension|view-source):/i.test(tab.url || "")) {
    throw new Error("This page can't be captured (browser-internal URL).");
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: extractPageContext,
  });
  const ctx = results && results[0] && results[0].result;
  if (!ctx) throw new Error("Could not read the page contents.");
  return { tab, ctx };
}

function friendlyNetworkError(err) {
  // fetch() to a down daemon rejects with a TypeError ("Failed to fetch").
  const msg = (err && err.message) || String(err);
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return "Can't reach the Closure daemon. Is it running? Start it with:  closure daemon";
  }
  return msg;
}

async function postCapture(note) {
  const endpoint = await getEndpoint();
  const { ctx } = await extractActiveTab();
  const hasSelection = !!(ctx.selectionText && ctx.selectionText.length);
  const payload = {
    // `kind` here is the media hint the daemon maps to source.medium.
    kind: hasSelection ? "selection" : "url",
    url: ctx.url || "",
    html: ctx.html || "",
    text: hasSelection ? ctx.selectionText : "",
    why: (note || "").trim(),
    harness: "browser",
    title: ctx.title || "",
    author: ctx.author || "",
  };

  let res;
  try {
    res = await fetch(`${endpoint}/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return { ok: false, error: friendlyNetworkError(err) };
  }

  let data;
  try {
    data = await res.json();
  } catch (_) {
    return {
      ok: false,
      error: `Daemon returned a non-JSON response (HTTP ${res.status}).`,
    };
  }
  if (!res.ok && data && data.ok !== false) {
    return { ok: false, error: `Daemon error (HTTP ${res.status}).` };
  }
  return data;
}

async function getHealth() {
  const endpoint = await getEndpoint();
  try {
    const res = await fetch(`${endpoint}/health`, { method: "GET" });
    const data = await res.json();
    return data;
  } catch (err) {
    return { ok: false, error: friendlyNetworkError(err) };
  }
}

async function getRecent(n) {
  const endpoint = await getEndpoint();
  const count = Number.isFinite(n) && n > 0 ? Math.floor(n) : 5;
  try {
    const res = await fetch(`${endpoint}/recent?n=${count}`, { method: "GET" });
    const data = await res.json();
    return data;
  } catch (err) {
    return { ok: false, error: friendlyNetworkError(err) };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case "capture":
          sendResponse(await postCapture(msg.note));
          break;
        case "context":
          sendResponse({ ok: true, context: (await extractActiveTab()).ctx });
          break;
        case "health":
          sendResponse(await getHealth());
          break;
        case "recent":
          sendResponse(await getRecent(msg.n));
          break;
        default:
          sendResponse({ ok: false, error: `Unknown message: ${msg && msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: (err && err.message) || String(err) });
    }
  })();
  // Keep the message channel open for the async sendResponse above.
  return true;
});

// Defensive: if the Alt+Shift+C binding is ever repointed away from
// _execute_action to a named command, we won't silently do nothing.
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    // _execute_action is handled by the browser (opens the popup); nothing to do.
    if (command && command !== "_execute_action") {
      // Placeholder for a future "quick capture" command.
      // eslint-disable-next-line no-console
      console.debug("Closure Capture: unhandled command", command);
    }
  });
}
