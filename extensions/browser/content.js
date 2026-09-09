// content.js
//
// This function is injected into the active tab via
// chrome.scripting.executeScript({ target, func: extractPageContext }).
// It must be fully self-contained: no imports, no closures over extension
// scope, no external references. Its return value is structured-cloned back
// to the caller (the popup / background), so it may only return JSON-safe data.
//
// Returns: { url, title, author, selectionText, html }
//   - url:           document.location.href (canonical/og:url preferred if present)
//   - title:         document.title (og:title preferred if present)
//   - author:        <meta name="author"> or <meta property="article:author">, else ""
//   - selectionText: window.getSelection().toString() (trimmed), else ""
//   - html:          document.documentElement.outerHTML (full page; the daemon's
//                    normalizer runs Readability, so we send everything).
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
    metaContent([
      'link[rel="canonical"]',
      'meta[property="og:url"]',
    ]) || document.location.href;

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

// Make the function reachable both as an injected `func` (preferred) and, if
// this file is ever loaded as a classic content script, via a global.
if (typeof globalThis !== "undefined") {
  globalThis.__closureExtractPageContext = extractPageContext;
}
