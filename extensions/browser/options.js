// Options: set and test the Closure capture daemon endpoint.
// The endpoint is stored in chrome.storage.local under "endpoint"; the popup
// and background worker read it from there.

const DEFAULT_ENDPOINT = "http://127.0.0.1:8787";

const endpointInput = document.getElementById("endpoint");
const saveBtn = document.getElementById("save");
const testBtn = document.getElementById("test");
const msg = document.getElementById("msg");

function setMsg(text, kind) {
  msg.textContent = text;
  msg.className = "msg" + (kind ? " " + kind : "");
}

/** Normalize to an allowed loopback origin, or throw a helpful error. */
function normalizeEndpoint(raw) {
  const value = (raw || "").trim().replace(/\/+$/, "") || DEFAULT_ENDPOINT;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("That doesn't look like a URL.");
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new Error("Only 127.0.0.1 and localhost are permitted.");
  }
  return value;
}

async function load() {
  const { endpoint } = await chrome.storage.local.get("endpoint");
  endpointInput.value = endpoint || DEFAULT_ENDPOINT;
}

saveBtn.addEventListener("click", async () => {
  try {
    const endpoint = normalizeEndpoint(endpointInput.value);
    await chrome.storage.local.set({ endpoint });
    endpointInput.value = endpoint;
    setMsg("Saved.", "ok");
  } catch (err) {
    setMsg(err.message, "err");
  }
});

testBtn.addEventListener("click", async () => {
  let endpoint;
  try {
    endpoint = normalizeEndpoint(endpointInput.value);
  } catch (err) {
    setMsg(err.message, "err");
    return;
  }
  setMsg("Testing…");
  try {
    const res = await fetch(`${endpoint}/health`, { method: "GET" });
    if (!res.ok) throw new Error(`daemon responded ${res.status}`);
    const data = await res.json();
    setMsg(`Connected. canon: ${data.canon ?? "?"}, inbox: ${data.inbox ?? "?"}`, "ok");
  } catch {
    setMsg(`Could not reach ${endpoint}. Is \`closure daemon\` running?`, "err");
  }
});

load();
