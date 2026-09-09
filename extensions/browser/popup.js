// popup.js — Closure Capture popup UI.
//
// The heavy lifting (extract active tab + POST to the daemon) lives in the
// background service worker; the popup just sends messages and renders results.

const noteInput = document.getElementById("note");
const form = document.getElementById("capture-form");
const captureBtn = document.getElementById("capture-btn");
const statusEl = document.getElementById("status");
const recentSection = document.getElementById("recent-section");
const recentList = document.getElementById("recent-list");
const optionsLink = document.getElementById("options-link");

function send(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp) => {
        const err = chrome.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        resolve(resp || { ok: false, error: "No response from background." });
      });
    } catch (e) {
      resolve({ ok: false, error: (e && e.message) || String(e) });
    }
  });
}

function setStatus(text, kind) {
  statusEl.hidden = false;
  statusEl.textContent = text;
  statusEl.className = "status" + (kind ? " " + kind : "");
}

function clearStatus() {
  statusEl.hidden = true;
  statusEl.textContent = "";
  statusEl.className = "status";
}

async function doCapture() {
  captureBtn.disabled = true;
  noteInput.disabled = true;
  setStatus("Capturing…", "info");

  const resp = await send({ type: "capture", note: noteInput.value });

  if (resp && resp.ok) {
    const parts = [];
    parts.push(resp.deduped ? "Already captured" : "Captured");
    if (resp.id) parts.push(`· ${resp.id}`);
    let line = parts.join(" ");
    const extras = [];
    if (resp.deduped && resp.noteUpdated) extras.push("note updated");
    if (resp.tier) extras.push(`tier ${resp.tier}`);
    if (extras.length) line += `\n(${extras.join(", ")})`;
    if (Array.isArray(resp.warnings) && resp.warnings.length) {
      line += `\n⚠ ${resp.warnings.join("; ")}`;
    }
    setStatus(line, "ok");
    // Refresh the recent list to reflect the new capture.
    loadRecent();
  } else {
    const err = (resp && resp.error) || "Capture failed.";
    setStatus(err, "err");
    captureBtn.disabled = false;
    noteInput.disabled = false;
    return;
  }

  captureBtn.disabled = false;
  noteInput.disabled = false;
}

function escapeText(s) {
  return String(s == null ? "" : s);
}

async function loadRecent() {
  const resp = await send({ type: "recent", n: 5 });
  if (!resp || !resp.ok || !Array.isArray(resp.items) || resp.items.length === 0) {
    // Best-effort: hide entirely if the daemon is down or has nothing.
    recentSection.hidden = true;
    recentList.replaceChildren();
    return;
  }
  recentList.replaceChildren();
  for (const item of resp.items) {
    const li = document.createElement("li");
    li.className = "recent-item";

    const titleDiv = document.createElement("div");
    titleDiv.className = "r-title";
    titleDiv.textContent = escapeText(item.title || item.snippet || item.source || item.id);
    li.appendChild(titleDiv);

    const sub = item.note || item.snippet;
    if (sub) {
      const noteDiv = document.createElement("div");
      noteDiv.className = "r-note";
      noteDiv.textContent = escapeText(sub);
      li.appendChild(noteDiv);
    }
    recentList.appendChild(li);
  }
  recentSection.hidden = false;
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  doCapture();
});

optionsLink.addEventListener("click", (e) => {
  e.preventDefault();
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    window.open(chrome.runtime.getURL("options.html"));
  }
});

// Focus the note field and load the recent list on open.
noteInput.focus();
loadRecent();
