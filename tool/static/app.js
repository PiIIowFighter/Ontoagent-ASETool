const API_BASE = "";
const CHATS_KEY = "ontoagent_chats";
const LS_OUTPUT_ROOT = "ontoagent_output_root";
const LS_TREE_READ_DIR = "ontoagent_tree_read_dir";

/** 与后端 tool 目录相对默认一致（API 失败时仍保证「默认」可用） */
const DEFAULT_RELATIVE_OUTPUT_ROOT = "output";
const DEFAULT_RELATIVE_TREE_READ_DIR = "output/save_tree";
const DEFAULT_RELATIVE_PROJECT_OUTPUT = "../output";
const DEFAULT_RELATIVE_PROJECT_TREE = "../output/save_tree";

function normalizeStorageMode(v) {
  if (!v || v === "tool") return "default";
  if (v === "default" || v === "project" || v === "custom") return v;
  return "default";
}

const state = {
  sessionId: null,
  apiKey: localStorage.getItem("ontoagent_api_key") || "",
  baseUrl: localStorage.getItem("ontoagent_base_url") || "",
  modelName: localStorage.getItem("ontoagent_model_name") || "gpt-4o",
  lang: "en",
  appearance: localStorage.getItem("ontoagent_appearance") || "system",
  accentColor: localStorage.getItem("ontoagent_accent") || "default",
  outputRootPath: "",
  treeReadDirPath: "",
  defaultsOutputRoot: "",
  defaultsTreeReadDir: "",
  projectOutputRoot: "",
  projectTreeReadDir: "",
  treePath: localStorage.getItem("ontoagent_tree_path") || "",
  treeName: localStorage.getItem("ontoagent_tree_name") || "",
  currentChatId: null,
  chats: [],
};

/** 会话请求中止与「发送 / 停止」按钮状态（在 applyTranslations 中也会读取） */
let chatAbortController = null;
let chatRequestInFlight = false;

async function fetchSettingsDefaults() {
  try {
    const res = await fetch(API_BASE + "/api/settings-defaults");
    const data = await res.json();
    state.defaultsOutputRoot = data.output_root || DEFAULT_RELATIVE_OUTPUT_ROOT;
    state.defaultsTreeReadDir = data.tree_read_dir || DEFAULT_RELATIVE_TREE_READ_DIR;
    state.projectOutputRoot = data.project_output_root || DEFAULT_RELATIVE_PROJECT_OUTPUT;
    state.projectTreeReadDir = data.project_tree_read_dir || DEFAULT_RELATIVE_PROJECT_TREE;
  } catch (_) {
    state.defaultsOutputRoot = DEFAULT_RELATIVE_OUTPUT_ROOT;
    state.defaultsTreeReadDir = DEFAULT_RELATIVE_TREE_READ_DIR;
    state.projectOutputRoot = DEFAULT_RELATIVE_PROJECT_OUTPUT;
    state.projectTreeReadDir = DEFAULT_RELATIVE_PROJECT_TREE;
  }
}

function pathForLegacyMode(mode, which, custom) {
  if (mode === "project") {
    return which === "output" ? state.projectOutputRoot : state.projectTreeReadDir;
  }
  if (mode === "custom") {
    return custom || (which === "output" ? state.defaultsOutputRoot : state.defaultsTreeReadDir);
  }
  return which === "output" ? state.defaultsOutputRoot : state.defaultsTreeReadDir;
}

function migrateStoragePathsIfNeeded() {
  if (localStorage.getItem(LS_OUTPUT_ROOT) && localStorage.getItem(LS_TREE_READ_DIR)) {
    state.outputRootPath = localStorage.getItem(LS_OUTPUT_ROOT) || "";
    state.treeReadDirPath = localStorage.getItem(LS_TREE_READ_DIR) || "";
  } else {
    const modeD = normalizeStorageMode(localStorage.getItem("ontoagent_data_storage"));
    const modeT = normalizeStorageMode(localStorage.getItem("ontoagent_tree_read_path"));
    const custom = (localStorage.getItem("ontoagent_custom_storage_path") || "").trim();
    state.outputRootPath = pathForLegacyMode(modeD, "output", custom);
    state.treeReadDirPath = pathForLegacyMode(modeT, "tree", custom);
    localStorage.setItem(LS_OUTPUT_ROOT, state.outputRootPath);
    localStorage.setItem(LS_TREE_READ_DIR, state.treeReadDirPath);
  }
  if (!state.outputRootPath) state.outputRootPath = state.defaultsOutputRoot || "";
  if (!state.treeReadDirPath) state.treeReadDirPath = state.defaultsTreeReadDir || "";
  localStorage.setItem(LS_OUTPUT_ROOT, state.outputRootPath);
  localStorage.setItem(LS_TREE_READ_DIR, state.treeReadDirPath);
}

async function browseFolderApi(initialDir) {
  const res = await fetch(API_BASE + "/api/browse-folder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ initial_dir: initialDir || "" }),
  });
  let data;
  try {
    data = await res.json();
  } catch (_) {
    throw new Error(t("browseBadResponse"));
  }
  if (data.cancelled === true || data.cancelled === 1) {
    return null;
  }
  if (!res.ok) throw new Error(data.error || "browse failed");
  return data.path;
}

function t(key) {
  return (I18N[state.lang] || I18N.en)[key] ?? key;
}

function applyTranslations() {
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const val = t(key);
    if (val) el.textContent = val;
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.placeholder = t(el.getAttribute("data-i18n-placeholder")) || el.placeholder;
  });
  document.querySelectorAll("[data-i18n-html]").forEach((el) => {
    const val = t(el.getAttribute("data-i18n-html"));
    if (val) el.innerHTML = val;
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    if (el.id === "sendBtn") {
      const label = chatRequestInFlight ? t("stopGenerating") : t("send");
      el.setAttribute("title", label);
      el.setAttribute("aria-label", label);
      return;
    }
    const key = el.getAttribute("data-i18n-title");
    const val = t(key);
    if (val) el.setAttribute("title", val);
  });
  document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
    if (el.id === "sendBtn") return;
    const key = el.getAttribute("data-i18n-aria-label");
    const val = t(key);
    if (val) el.setAttribute("aria-label", val);
  });
  document.title = t("appTitle");
}

async function loadChats() {
  try {
    const res = await fetch(API_BASE + "/api/ui-chats");
    const data = await res.json();
    if (Array.isArray(data.chats) && data.chats.length > 0) {
      state.chats = data.chats;
      return;
    }
  } catch (_) {
    /* 后端不可用时退回本地 */
  }
  try {
    const legacy = JSON.parse(localStorage.getItem(CHATS_KEY) || "[]");
    if (Array.isArray(legacy) && legacy.length > 0) {
      state.chats = legacy;
      localStorage.removeItem(CHATS_KEY);
      try {
        await fetch(API_BASE + "/api/ui-chats", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chats: state.chats }),
        });
      } catch (_) {}
      return;
    }
  } catch (_) {}
  state.chats = [];
}

function saveChats() {
  fetch(API_BASE + "/api/ui-chats", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chats: state.chats }),
  }).catch(() => {});
}

// Sidebar
const sidebar = document.getElementById("sidebar");
const sidebarRail = document.getElementById("sidebarRail");
document.getElementById("sidebarClose").addEventListener("click", () => {
  sidebar.classList.add("collapsed");
  sidebarRail.classList.add("visible");
});
function openSidebar() {
  sidebar.classList.remove("collapsed");
  sidebarRail.classList.remove("visible");
}
document.getElementById("sidebarOpen")?.addEventListener("click", openSidebar);
document.getElementById("sidebarOpenBtn")?.addEventListener("click", openSidebar);
document.getElementById("railNewChatBtn")?.addEventListener("click", () => {
  createChat();
  openSidebar();
});
document.getElementById("railSearchBtn")?.addEventListener("click", () => {
  openSidebar();
  requestAnimationFrame(() => {
    const inp = document.getElementById("chatSearchInput");
    if (inp) {
      inp.focus();
      inp.select();
    }
  });
});

const chatSearchInput = document.getElementById("chatSearchInput");
chatSearchInput?.addEventListener("input", () => renderChatList());

function chatMatchesQuery(chat, qLower) {
  const parts = [chat.title || "", ...((chat.messages || []).map((m) => m.content || ""))];
  const hay = parts.join("\n").toLowerCase();
  return hay.includes(qLower);
}

function getChatsForSidebarList() {
  const raw = (document.getElementById("chatSearchInput")?.value || "").trim();
  const qLower = raw.toLowerCase();
  if (!qLower) return [...state.chats];
  return state.chats.filter((c) => chatMatchesQuery(c, qLower));
}

function deleteChat(chatId, e) {
  if (e) e.stopPropagation();
  state.chats = state.chats.filter((c) => c.id !== chatId);
  saveChats();
  if (state.currentChatId === chatId) {
    state.currentChatId = null;
    state.sessionId = null;
    const chat = state.chats[0];
    if (chat) {
      loadChat(chat.id);
    } else {
      createChat();
    }
  } else {
    renderChatList();
  }
}

function renderChatList() {
  const list = document.getElementById("chatList");
  list.innerHTML = "";
  const qRaw = (document.getElementById("chatSearchInput")?.value || "").trim();
  const chatsToShow = getChatsForSidebarList();
  if (qRaw && chatsToShow.length === 0) {
    const empty = document.createElement("div");
    empty.className = "chat-list-empty";
    empty.setAttribute("data-i18n", "noChatsMatch");
    empty.textContent = t("noChatsMatch");
    list.appendChild(empty);
    return;
  }
  chatsToShow.forEach((chat) => {
    const div = document.createElement("div");
    div.className = "chat-list-item" + (chat.id === state.currentChatId ? " active" : "");
    div.dataset.id = chat.id;
    div.innerHTML = `<span class="chat-list-item-title">${escapeHtml(chat.title || "Untitled")}</span><button class="chat-list-item-delete" title="${t("deleteChat")}" aria-label="${t("deleteChat")}">✕</button>`;
    div.addEventListener("click", (e) => {
      if (e.target.closest(".chat-list-item-delete")) return;
      loadChat(chat.id);
    });
    div.querySelector(".chat-list-item-delete").addEventListener("click", (e) => deleteChat(chat.id, e));
    list.appendChild(div);
  });
}

function createChat() {
  const id = "chat_" + Date.now();
  const chat = { id, title: t("newChat"), messages: [], treePath: state.treePath, treeName: state.treeName, createdAt: Date.now() };
  state.chats.unshift(chat);
  saveChats();
  state.currentChatId = id;
  state.sessionId = null;
  renderChatList();
  loadChat(id);
}

function loadChat(id) {
  const chat = state.chats.find((c) => c.id === id);
  if (!chat) return;
  state.currentChatId = id;
  state.sessionId = chat.sessionId || null;
  renderChatMessagesFromState();
  renderChatList();
}

function renderChatMessagesFromState() {
  const messagesEl = document.getElementById("chatMessages");
  const chat = state.chats.find((c) => c.id === state.currentChatId);
  messagesEl.innerHTML = "";
  if (!chat?.messages?.length) {
    const welcome = document.createElement("div");
    welcome.id = "welcome";
    welcome.className = "welcome";
    welcome.innerHTML = `
      <h1 data-i18n="welcomeTitle">Ontoagent Requirement Elicitation</h1>
    `;
    messagesEl.appendChild(welcome);
    applyTranslations();
    return;
  }
  chat.messages.forEach((m) => appendMessage(m.role, m.content, false, false));
  updateUserMessageEditControls();
}

function appendMessage(role, content, isLoading = false, save = true) {
  const chatMessages = document.getElementById("chatMessages");
  const welcome = chatMessages.querySelector("#welcome");
  if (welcome) welcome.style.display = "none";
  const div = document.createElement("div");
  div.className = `message ${role}${isLoading ? " loading" : ""}`;
  const avatar = role === "user" ? "👤" : "◇";
  if (role === "user") {
    div.innerHTML = `<div class="message-avatar">${avatar}</div><div class="message-user-bubble-wrap"><div class="message-content">${escapeHtml(content || "")}</div></div>`;
  } else {
    div.innerHTML = `<div class="message-avatar">${avatar}</div><div class="message-content">${escapeHtml(content || "")}</div>`;
  }
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  if (save && state.currentChatId) {
    const chat = state.chats.find((c) => c.id === state.currentChatId);
    if (chat) {
      if (!chat.messages) chat.messages = [];
      chat.messages.push({ role, content });
      if (role === "user" && content && String(content).trim()) {
        const defNew = t("newChat");
        if (!chat.title || chat.title === defNew) {
          const oneLine = String(content).trim().split(/\s+/).join(" ");
          chat.title =
            oneLine.length > 48 ? oneLine.slice(0, 47) + "\u2026" : oneLine;
        }
      }
      saveChats();
      renderChatList();
    }
  }
  return div;
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML.replace(/\n/g, "<br>");
}

function updateLoadingToContent(el, content) {
  el.classList.remove("loading");
  el.querySelector(".message-content").innerHTML = escapeHtml(content || "").replace(/\n/g, "<br>");
}

function updateUserMessageEditControls() {
  document.querySelectorAll(".message-user-edit").forEach((el) => el.remove());
  if (chatRequestInFlight || !state.currentChatId) return;
  const chat = state.chats.find((c) => c.id === state.currentChatId);
  if (!chat?.messages?.length) return;
  const msgs = chat.messages;
  if (msgs[msgs.length - 1].role !== "user") return;
  const rows = [...document.querySelectorAll("#chatMessages > .message")].filter((el) => !el.classList.contains("loading"));
  if (rows.length !== msgs.length) return;
  const targetRow = rows[rows.length - 1];
  if (!targetRow.classList.contains("user")) return;
  const wrap = targetRow.querySelector(".message-user-bubble-wrap");
  if (!wrap) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "message-user-edit";
  btn.setAttribute("data-i18n-title", "editLastUserMessage");
  btn.setAttribute("title", t("editLastUserMessage"));
  btn.setAttribute("aria-label", t("editLastUserMessage"));
  btn.textContent = "✎";
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (chatRequestInFlight) return;
    const c = state.chats.find((x) => x.id === state.currentChatId);
    if (!c?.messages?.length) return;
    const li = c.messages.length - 1;
    if (c.messages[li].role !== "user") return;
    const original = c.messages[li].content || "";
    c.messages = c.messages.slice(0, li);
    c.sessionId = null;
    state.sessionId = null;
    const inputEl = document.getElementById("chatInput");
    if (inputEl) {
      inputEl.value = original;
      inputEl.focus();
    }
    renderChatMessagesFromState();
    saveChats();
    renderChatList();
  });
  wrap.appendChild(btn);
}

document.getElementById("newChatBtn").addEventListener("click", createChat);

// Tree selector & preview
let treePreviewCache = { path: "", tree: null };

async function fetchTrees() {
  const p = (state.treeReadDirPath || "").trim();
  if (!p) {
    console.warn("tree read path empty");
    return [];
  }
  const url = API_BASE + "/api/trees?path=" + encodeURIComponent(p);
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) {
    console.warn(data.error || "trees request failed");
    return [];
  }
  return data.trees || [];
}

const treeSelectorBtn = document.getElementById("treeSelectorBtn");
const treeSelectorChevron = document.getElementById("treeSelectorChevron");
const treePreviewBtn = document.getElementById("treePreviewBtn");
const treePreviewModal = document.getElementById("treePreviewModal");
const treeSelectorDropdown = document.getElementById("treeSelectorDropdown");
const treeList = document.getElementById("treeList");
const selectedTreeName = document.getElementById("selectedTreeName");
const treeSearch = document.getElementById("treeSearch");

function toggleTreeSelectorDropdown() {
  treeSelectorDropdown.classList.toggle("open");
  if (treeSelectorDropdown.classList.contains("open")) loadTreeList();
}

function updateTreePreviewButtonState() {
  if (!treePreviewBtn) return;
  const hasPath = !!(state.treePath && String(state.treePath).trim());
  treePreviewBtn.disabled = !hasPath;
}

treeSelectorBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleTreeSelectorDropdown();
});

treeSelectorChevron.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleTreeSelectorDropdown();
});

document.addEventListener("click", () => treeSelectorDropdown.classList.remove("open"));

function renderGenericJsonNode(key, value, depth) {
  const wrap = document.createElement("div");
  wrap.className = "rt-generic rt-depth-" + Math.min(depth, 6);
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const det = document.createElement("details");
    det.className = "rt-generic-details";
    const sm = document.createElement("summary");
    sm.innerHTML = `<span class="rt-summary-label">${escapeHtml(key)}</span><span class="rt-badge">${keys.length}</span>`;
    det.appendChild(sm);
    keys.sort().forEach((k) => {
      det.appendChild(renderGenericJsonNode(k, value[k], depth + 1));
    });
    wrap.appendChild(det);
  } else if (Array.isArray(value)) {
    const det = document.createElement("details");
    det.className = "rt-generic-details";
    const sm = document.createElement("summary");
    sm.innerHTML = `<span class="rt-summary-label">${escapeHtml(key)}</span><span class="rt-badge">${value.length}</span>`;
    det.appendChild(sm);
    value.forEach((item, idx) => {
      det.appendChild(renderGenericJsonNode(String(idx), item, depth + 1));
    });
    wrap.appendChild(det);
  } else {
    const row = document.createElement("div");
    row.className = "rt-generic-leaf";
    const disp = typeof value === "string" ? value : JSON.stringify(value);
    row.innerHTML = `<span class="rt-gen-key">${escapeHtml(key)}</span><span class="rt-gen-val">${escapeHtml(disp)}</span>`;
    wrap.appendChild(row);
  }
  return wrap;
}

function renderStructureView(data, container) {
  container.innerHTML = "";
  if (data === null || typeof data !== "object") {
    container.appendChild(renderGenericJsonNode("value", data, 0));
    return;
  }
  if (Array.isArray(data)) {
    container.appendChild(renderGenericJsonNode("items", data, 0));
    return;
  }
  Object.keys(data)
    .sort()
    .forEach((catKey) => {
      const catVal = data[catKey];
      const det = document.createElement("details");
      det.className = "rt-level1";
      det.open = false;
      const sm = document.createElement("summary");
      const n =
        catVal && typeof catVal === "object" && !Array.isArray(catVal) ? Object.keys(catVal).length : 0;
      sm.innerHTML = `<span class="rt-summary-label">${escapeHtml(catKey)}</span><span class="rt-badge">${n}</span>`;
      det.appendChild(sm);
      if (catVal && typeof catVal === "object" && !Array.isArray(catVal)) {
        Object.keys(catVal)
          .sort()
          .forEach((subKey) => {
            const subVal = catVal[subKey];
            const det2 = document.createElement("details");
            det2.className = "rt-level2";
            const sm2 = document.createElement("summary");
            const n2 =
              subVal && typeof subVal === "object" && !Array.isArray(subVal)
                ? Object.keys(subVal).length
                : 0;
            sm2.innerHTML = `<span class="rt-summary-label">${escapeHtml(subKey)}</span><span class="rt-badge">${n2}</span>`;
            det2.appendChild(sm2);
            if (subVal && typeof subVal === "object" && !Array.isArray(subVal)) {
              Object.keys(subVal)
                .sort()
                .forEach((leafKey) => {
                  const q = subVal[leafKey];
                  const leaf = document.createElement("div");
                  leaf.className = "rt-leaf";
                  if (typeof q === "string") {
                    leaf.innerHTML = `<div class="rt-leaf-id">${escapeHtml(leafKey)}</div><div class="rt-leaf-q">${escapeHtml(q)}</div>`;
                  } else {
                    leaf.innerHTML = `<div class="rt-leaf-id">${escapeHtml(leafKey)}</div>`;
                    const nest = document.createElement("div");
                    nest.className = "rt-leaf-nested";
                    nest.appendChild(renderGenericJsonNode("…", q, 0));
                    leaf.appendChild(nest);
                  }
                  det2.appendChild(leaf);
                });
            } else {
              det2.appendChild(renderGenericJsonNode("value", subVal, 0));
            }
            det.appendChild(det2);
          });
      } else {
        det.appendChild(renderGenericJsonNode("value", catVal, 0));
      }
      container.appendChild(det);
    });
}

function resetTreePreviewTabs() {
  document.querySelectorAll(".tree-preview-tab").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.tabpanel === "structure");
  });
  const ps = document.getElementById("treePreviewPanelStructure");
  const pr = document.getElementById("treePreviewPanelRaw");
  if (ps) ps.classList.add("active");
  if (pr) pr.classList.remove("active");
}

async function loadTreePreviewContent() {
  const structureEl = document.getElementById("treePreviewStructure");
  const preEl = document.getElementById("treePreviewPre");
  if (!structureEl || !preEl) return;

  const path = (state.treePath || "").trim();
  if (!path) {
    structureEl.innerHTML = `<p class="tree-preview-msg">${escapeHtml(t("treePreviewNoPath"))}</p>`;
    preEl.textContent = "";
    return;
  }

  structureEl.innerHTML = `<p class="tree-preview-msg">${escapeHtml(t("treePreviewLoading"))}</p>`;
  preEl.textContent = "";

  let treeData;
  if (treePreviewCache.path === path && treePreviewCache.tree !== null) {
    treeData = treePreviewCache.tree;
  } else {
    try {
      const res = await fetch(API_BASE + "/api/tree-json?path=" + encodeURIComponent(path));
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("requestFailed"));
      treeData = data.tree;
      treePreviewCache = { path, tree: treeData };
    } catch (e) {
      structureEl.innerHTML = `<p class="tree-preview-msg error">${escapeHtml(t("treePreviewFetchError"))}: ${escapeHtml(e.message)}</p>`;
      preEl.textContent = "";
      return;
    }
  }

  renderStructureView(treeData, structureEl);
  try {
    preEl.textContent = JSON.stringify(treeData, null, 2);
  } catch (_) {
    preEl.textContent = String(treeData);
  }
}

if (treePreviewBtn && treePreviewModal) {
  treePreviewBtn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    treeSelectorDropdown.classList.remove("open");
    if (treePreviewBtn.disabled) return;
    resetTreePreviewTabs();
    treePreviewModal.classList.add("active");
    await loadTreePreviewContent();
  });

  document.getElementById("treePreviewClose")?.addEventListener("click", () => {
    treePreviewModal.classList.remove("active");
  });

  treePreviewModal.addEventListener("click", (e) => {
    if (e.target === treePreviewModal) treePreviewModal.classList.remove("active");
  });

  document.querySelectorAll(".tree-preview-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const id = tab.dataset.tabpanel;
      document.querySelectorAll(".tree-preview-tab").forEach((x) => x.classList.toggle("active", x === tab));
      const ps = document.getElementById("treePreviewPanelStructure");
      const pr = document.getElementById("treePreviewPanelRaw");
      if (ps) ps.classList.toggle("active", id === "structure");
      if (pr) pr.classList.toggle("active", id === "raw");
    });
  });
}

async function loadTreeList() {
  const trees = await fetchTrees();
  const filter = (treeSearch.value || "").toLowerCase();
  treeList.innerHTML = "";
  trees
    .filter((treeItem) => !filter || treeItem.name.toLowerCase().includes(filter))
    .forEach((tree) => {
      const div = document.createElement("div");
      div.className = "tree-item" + (tree.path === state.treePath ? " selected" : "");
      div.innerHTML = `<span class="tree-icon">🌳</span><span>${tree.name}</span>`;
      div.addEventListener("click", () => {
        state.treePath = tree.path;
        state.treeName = tree.name;
        localStorage.setItem("ontoagent_tree_path", tree.path);
        localStorage.setItem("ontoagent_tree_name", tree.name);
        selectedTreeName.textContent = tree.name;
        treeSelectorDropdown.classList.remove("open");
        updateTreePreviewButtonState();
        loadTreeList();
      });
      treeList.appendChild(div);
    });
}

treeSearch.addEventListener("input", loadTreeList);

document.getElementById("constructTreeBtn").addEventListener("click", () => {
  document.getElementById("chat-panel").classList.remove("active");
  document.getElementById("build-panel").classList.add("active");
  treeSelectorDropdown.classList.remove("open");
});

document.getElementById("backToChatBtn").addEventListener("click", (e) => {
  e.preventDefault();
  e.stopPropagation();
  document.getElementById("build-panel").classList.remove("active");
  document.getElementById("chat-panel").classList.add("active");
});

function initTreeSelector() {
  updateTreePreviewButtonState();
  if (state.treeName) {
    selectedTreeName.textContent = state.treeName;
  } else {
    fetchTrees().then((trees) => {
      if (trees.length) {
        state.treePath = trees[0].path;
        state.treeName = trees[0].name;
        selectedTreeName.textContent = trees[0].name;
      } else {
        selectedTreeName.textContent = t("selectTree");
      }
      updateTreePreviewButtonState();
    });
  }
}

// Settings
const settingsModal = document.getElementById("settingsModal");
/** 系统文件夹对话框关闭后的点击常会落在半透明遮罩上；短暂忽略，避免误关设置导致界面卡在异常状态。 */
let suppressSettingsBackdropCloseUntil = 0;

/** 服务端阻塞弹出系统文件夹对话框时，先收起设置半透明遮罩，避免暗幕压住原生窗口或误判为卡死。 */
async function withSettingsHiddenForBrowsePicker(work) {
  const wasActive = settingsModal?.classList.contains("active");
  if (wasActive) {
    settingsModal.classList.remove("active");
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }
  try {
    return await work();
  } finally {
    if (wasActive) {
      settingsModal.classList.add("active");
      suppressSettingsBackdropCloseUntil = Date.now() + 800;
    }
  }
}

function openSettingsModal() {
  const apiKeyInput = document.getElementById("apiKey");
  const baseUrlInput = document.getElementById("baseUrl");
  apiKeyInput.value = state.apiKey;
  baseUrlInput.value = state.baseUrl;
  document.getElementById("modelName").value = state.modelName;
  const outIn = document.getElementById("outputRootPathInput");
  const treeIn = document.getElementById("treeReadDirPathInput");
  if (outIn) outIn.value = state.outputRootPath;
  if (treeIn) treeIn.value = state.treeReadDirPath;
  document.getElementById("appearanceSelect").value = state.appearance;
  document.getElementById("accentSelect").value = state.accentColor;
  document.getElementById("languageSelect").value = state.lang;
  document.getElementById("testResult").textContent = "";
  document.getElementById("testResult").className = "test-result";
  const bfs = document.getElementById("browseFolderStatus");
  if (bfs) {
    bfs.textContent = "";
    bfs.classList.remove("error");
  }
  settingsModal.classList.add("active");
  applyTranslations();
  syncCustomSelects();
  fetchSettingsDefaults().catch(() => {});
}
function syncCustomSelects() {
  document.querySelectorAll(".custom-select").forEach(function(wrap) {
    var sel = document.getElementById(wrap.dataset.select);
    if (!sel) return;
    var trigger = wrap.querySelector(".custom-select-trigger");
    var opt = wrap.querySelector('.custom-select-option[data-value="' + sel.value + '"]');
    wrap.querySelectorAll(".custom-select-option").forEach(function(o) {
      o.classList.toggle("selected", o.dataset.value === sel.value);
    });
    trigger.textContent = opt ? opt.textContent : sel.value;
  });
}
document.getElementById("settingsBtn").addEventListener("click", openSettingsModal);
document.getElementById("settingsBtnBuild")?.addEventListener("click", openSettingsModal);

function closeSettingsModal() {
  settingsModal.classList.remove("active");
  document.querySelectorAll(".custom-select.open").forEach((w) => w.classList.remove("open"));
}
document.getElementById("settingsClose").addEventListener("click", closeSettingsModal);
settingsModal.addEventListener("click", (e) => {
  if (e.target !== settingsModal) return;
  if (Date.now() < suppressSettingsBackdropCloseUntil) return;
  closeSettingsModal();
});
const settingsContent = document.getElementById("settingsModal")?.querySelector(".settings-content");
settingsContent?.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!e.target.closest(".custom-select")) {
    document.querySelectorAll(".custom-select.open").forEach((w) => w.classList.remove("open"));
  }
});

document.querySelectorAll(".settings-nav").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".settings-nav").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".settings-section").forEach((s) => s.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("section-" + btn.dataset.section).classList.add("active");
  });
});

document.querySelectorAll(".custom-select").forEach((wrap) => {
  const sel = document.getElementById(wrap.dataset.select);
  if (!sel) return;
  const trigger = wrap.querySelector(".custom-select-trigger");
  const opts = wrap.querySelectorAll(".custom-select-option");
  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    document.querySelectorAll(".custom-select").forEach((w) => w.classList.remove("open"));
    wrap.classList.toggle("open");
  });
  opts.forEach((opt) => {
    opt.addEventListener("click", () => {
      sel.value = opt.dataset.value;
      syncCustomSelects();
      wrap.classList.remove("open");
    });
  });
});
document.addEventListener("click", () => {
  document.querySelectorAll(".custom-select.open").forEach((w) => w.classList.remove("open"));
});
document.querySelectorAll(".custom-select .custom-select-trigger, .custom-select .custom-select-dropdown").forEach((el) => {
  el.addEventListener("click", (e) => e.stopPropagation());
});

function saveAllSettings() {
  state.apiKey = document.getElementById("apiKey").value.trim();
  state.baseUrl = document.getElementById("baseUrl").value.trim();
  state.modelName = document.getElementById("modelName").value.trim() || "gpt-4o";
  const outIn = document.getElementById("outputRootPathInput");
  const treeIn = document.getElementById("treeReadDirPathInput");
  if (outIn && treeIn) {
    state.outputRootPath = outIn.value.trim();
    state.treeReadDirPath = treeIn.value.trim();
    localStorage.setItem(LS_OUTPUT_ROOT, state.outputRootPath);
    localStorage.setItem(LS_TREE_READ_DIR, state.treeReadDirPath);
  }
  state.appearance = document.getElementById("appearanceSelect").value;
  state.accentColor = document.getElementById("accentSelect").value;
  state.lang = document.getElementById("languageSelect").value;
  localStorage.setItem("ontoagent_api_key", state.apiKey);
  localStorage.setItem("ontoagent_base_url", state.baseUrl);
  localStorage.setItem("ontoagent_model_name", state.modelName);
  localStorage.setItem("ontoagent_appearance", state.appearance);
  localStorage.setItem("ontoagent_accent", state.accentColor);
  localStorage.setItem("ontoagent_lang", state.lang);
  applyTranslations();
  renderChatList();
  applyAppearance();
  applyAccent();
  closeSettingsModal();
}

document.getElementById("saveGeneralBtn").addEventListener("click", saveAllSettings);
document.getElementById("saveDataBtn").addEventListener("click", saveAllSettings);
document.getElementById("saveSettingsBtn").addEventListener("click", saveAllSettings);

document.getElementById("browseOutputRootBtn")?.addEventListener("click", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  const btn = e.currentTarget;
  const input = document.getElementById("outputRootPathInput");
  const statusEl = document.getElementById("browseFolderStatus");
  try {
    btn.disabled = true;
    if (statusEl) {
      statusEl.classList.remove("error");
      statusEl.textContent = t("browseOpening");
    }
    const p = await withSettingsHiddenForBrowsePicker(() => browseFolderApi(input.value.trim()));
    if (p != null) input.value = p;
    if (statusEl) {
      statusEl.textContent = "";
      statusEl.classList.remove("error");
    }
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = t("errorPrefix") + err.message;
      statusEl.classList.add("error");
    }
  } finally {
    btn.disabled = false;
  }
});
document.getElementById("browseTreeReadDirBtn")?.addEventListener("click", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  const btn = e.currentTarget;
  const input = document.getElementById("treeReadDirPathInput");
  const statusEl = document.getElementById("browseFolderStatus");
  try {
    btn.disabled = true;
    if (statusEl) {
      statusEl.classList.remove("error");
      statusEl.textContent = t("browseOpening");
    }
    const p = await withSettingsHiddenForBrowsePicker(() => browseFolderApi(input.value.trim()));
    if (p != null) input.value = p;
    if (statusEl) {
      statusEl.textContent = "";
      statusEl.classList.remove("error");
    }
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = t("errorPrefix") + err.message;
      statusEl.classList.add("error");
    }
  } finally {
    btn.disabled = false;
  }
});
document.getElementById("defaultOutputRootBtn")?.addEventListener("click", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  await fetchSettingsDefaults();
  const input = document.getElementById("outputRootPathInput");
  if (input) {
    input.value = state.defaultsOutputRoot || DEFAULT_RELATIVE_OUTPUT_ROOT;
  }
});
document.getElementById("defaultTreeReadDirBtn")?.addEventListener("click", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  await fetchSettingsDefaults();
  const input = document.getElementById("treeReadDirPathInput");
  if (input) {
    input.value = state.defaultsTreeReadDir || DEFAULT_RELATIVE_TREE_READ_DIR;
  }
});

document.getElementById("testApiBtn").addEventListener("click", async () => {
  const apiKey = document.getElementById("apiKey").value.trim();
  const testResult = document.getElementById("testResult");
  if (!apiKey) {
    testResult.textContent = t("fillApiKey");
    testResult.className = "test-result error";
    return;
  }
  const btn = document.getElementById("testApiBtn");
  btn.disabled = true;
  testResult.textContent = t("testing");
  testResult.className = "test-result";
  try {
    const res = await fetch(API_BASE + "/api/test-api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        base_url: document.getElementById("baseUrl").value.trim() || undefined,
        model: (document.getElementById("modelName").value.trim() || state.modelName || "gpt-4o"),
      }),
    });
    const data = await res.json();
    if (data.ok) {
      testResult.textContent = t("testSuccess");
      testResult.className = "test-result success";
    } else {
      testResult.textContent = t("testFailed") + ": " + (data.error || "");
      testResult.className = "test-result error";
    }
  } catch (e) {
    testResult.textContent = t("testFailed") + ": " + e.message;
    testResult.className = "test-result error";
  }
  btn.disabled = false;
});

function applyAppearance() {
  const v = state.appearance;
  const dark = v === "dark" || (v === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.body.classList.toggle("light-theme", !dark);
}
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (state.appearance === "system") applyAppearance();
});

function applyAccent() {
  document.body.dataset.accent = state.accentColor;
}

const chatInput = document.getElementById("chatInput");
const sendBtn = document.getElementById("sendBtn");

const SVG_CHAT_SEND =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" /></svg>';
const SVG_CHAT_STOP =
  '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>';

function setSendButtonSending(isSending) {
  chatRequestInFlight = !!isSending;
  sendBtn.classList.toggle("send-btn--stop", chatRequestInFlight);
  sendBtn.innerHTML = chatRequestInFlight ? SVG_CHAT_STOP : SVG_CHAT_SEND;
  const label = chatRequestInFlight ? t("stopGenerating") : t("send");
  sendBtn.setAttribute("title", label);
  sendBtn.setAttribute("aria-label", label);
}

function abortInFlightChat() {
  if (chatAbortController) chatAbortController.abort();
}

async function startChat(initialReq) {
  if (chatRequestInFlight) return;
  chatAbortController = new AbortController();
  const signal = chatAbortController.signal;
  appendMessage("user", initialReq);
  setSendButtonSending(true);
  updateUserMessageEditControls();
  const loadingEl = appendMessage("assistant", "", true, false);
  try {
    const res = await fetch(API_BASE + "/api/chat/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        initial_requirements: initialReq,
        api_key: state.apiKey,
        base_url: state.baseUrl || undefined,
        model_name: state.modelName || "gpt-4o",
        tree_path: state.treePath || undefined,
        tree_read_dir: state.treeReadDirPath || undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Request failed");
    state.sessionId = data.session_id;
    const chat = state.chats.find((c) => c.id === state.currentChatId);
    if (chat) {
      chat.sessionId = data.session_id;
      if (data.chat_title) chat.title = data.chat_title;
      chat.messages.push({ role: "assistant", content: data.response || t("conversationEnded") });
      saveChats();
      renderChatList();
    }
    updateLoadingToContent(loadingEl, data.response || t("conversationEnded"));
  } catch (e) {
    if (e.name === "AbortError") {
      updateLoadingToContent(loadingEl, t("requestCancelled"));
    } else {
      updateLoadingToContent(loadingEl, t("errorPrefix") + e.message);
    }
  } finally {
    chatAbortController = null;
    setSendButtonSending(false);
    updateUserMessageEditControls();
    document.getElementById("chatMessages").scrollTop = 1e9;
  }
}

async function sendMessage() {
  if (chatRequestInFlight) return;
  const text = chatInput.value.trim();
  if (!text) return;
  if (!state.apiKey) {
    settingsModal.classList.add("active");
    document.querySelector('.settings-nav[data-section="api"]').click();
    return;
  }
  chatAbortController = new AbortController();
  const signal = chatAbortController.signal;
  appendMessage("user", text);
  chatInput.value = "";
  setSendButtonSending(true);
  updateUserMessageEditControls();
  const loadingEl = appendMessage("assistant", "", true, false);
  try {
    const chat = state.chats.find((c) => c.id === state.currentChatId);
    const msgs = (chat && chat.messages) || [];
    const historyBeforeNew = msgs.slice(0, -1);
    const conversation_history = historyBeforeNew.map((m) => ({
      role: m.role === "assistant" ? "interviewer" : m.role,
      content: m.content || "",
    }));
    let url;
    let body;
    if (state.sessionId) {
      url = "/api/chat";
      body = {
        message: text,
        session_id: state.sessionId,
        conversation_history,
        api_key: state.apiKey,
        base_url: state.baseUrl || undefined,
        model_name: state.modelName || "gpt-4o",
        tree_path: state.treePath || undefined,
        tree_read_dir: state.treeReadDirPath || undefined,
      };
    } else if (historyBeforeNew.length === 0) {
      url = "/api/chat/init";
      body = {
        initial_requirements: text,
        api_key: state.apiKey,
        base_url: state.baseUrl || undefined,
        model_name: state.modelName || "gpt-4o",
        tree_path: state.treePath || undefined,
        tree_read_dir: state.treeReadDirPath || undefined,
      };
    } else {
      url = "/api/chat";
      body = {
        message: text,
        session_id: null,
        conversation_history,
        api_key: state.apiKey,
        base_url: state.baseUrl || undefined,
        model_name: state.modelName || "gpt-4o",
        tree_path: state.treePath || undefined,
        tree_read_dir: state.treeReadDirPath || undefined,
      };
    }

    const res = await fetch(API_BASE + url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Request failed");
    if (data.session_id) {
      state.sessionId = data.session_id;
      const chatAfter = state.chats.find((c) => c.id === state.currentChatId);
      if (chatAfter) {
        chatAfter.sessionId = data.session_id;
        if (data.chat_title) chatAfter.title = data.chat_title;
        chatAfter.messages.push({ role: "assistant", content: data.response || t("conversationEnded") });
        saveChats();
        renderChatList();
      }
    }
    updateLoadingToContent(loadingEl, data.response || t("conversationEnded"));
  } catch (e) {
    if (e.name === "AbortError") {
      updateLoadingToContent(loadingEl, t("requestCancelled"));
    } else {
      updateLoadingToContent(loadingEl, t("errorPrefix") + e.message);
    }
  } finally {
    chatAbortController = null;
    setSendButtonSending(false);
    updateUserMessageEditControls();
    document.getElementById("chatMessages").scrollTop = 1e9;
  }
}

sendBtn.addEventListener("click", () => {
  if (chatRequestInFlight) {
    abortInFlightChat();
    return;
  }
  sendMessage();
});
chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (chatRequestInFlight) return;
    sendMessage();
  }
});

// Build tree (uses API key from state)
const uploadZone = document.getElementById("uploadZone");
const fileInput = document.getElementById("fileInput");
const buildBtn = document.getElementById("buildBtn");
const buildLog = document.getElementById("buildLog");
const enableSamplingEl = document.getElementById("enableSampling");
const samplingRatioInput = document.getElementById("samplingRatioInput");

function syncSamplingRatioInputEnabled() {
  if (!samplingRatioInput || !enableSamplingEl) return;
  samplingRatioInput.disabled = !enableSamplingEl.checked;
}

if (enableSamplingEl) {
  enableSamplingEl.addEventListener("change", syncSamplingRatioInputEnabled);
  syncSamplingRatioInputEnabled();
}

let uploadedContent = null;

// File input covers the zone (absolute inset:0); do not delegate click — bubble would trigger a second programmatic click().
uploadZone.addEventListener("dragover", (e) => { e.preventDefault(); uploadZone.classList.add("dragover"); });
uploadZone.addEventListener("dragleave", () => uploadZone.classList.remove("dragover"));
uploadZone.addEventListener("drop", (e) => {
  e.preventDefault();
  uploadZone.classList.remove("dragover");
  const file = e.dataTransfer.files[0];
  if (file) readFile(file);
});
fileInput.addEventListener("change", () => { const f = fileInput.files[0]; if (f) readFile(f); });

function readFile(file) {
  const reader = new FileReader();
  reader.onload = (e) => {
    uploadedContent = e.target.result;
    buildBtn.disabled = !uploadedContent || !state.apiKey;
    uploadZone.querySelector(".upload-content p:first-of-type").textContent = t("selectedFile") + file.name;
  };
  reader.readAsText(file, "UTF-8");
}

buildBtn.addEventListener("click", async () => {
  if (!state.apiKey) {
    buildLog.textContent = t("fillApiKey");
    return;
  }
  if (!uploadedContent) {
    buildLog.textContent = t("uploadFirst");
    return;
  }
  buildBtn.disabled = true;
  buildLog.textContent = t("building");
  const formData = new FormData();
  formData.append("content", uploadedContent);
  formData.append("api_key", state.apiKey);
  formData.append("output_root", (state.outputRootPath || "").trim());
  formData.append("tree_read_dir", (state.treeReadDirPath || "").trim());
  if (state.baseUrl.trim()) {
    formData.append("base_url", state.baseUrl.trim());
  }
  if ((state.modelName || "").trim()) {
    formData.append("model", state.modelName.trim());
  }
  const treeName = (document.getElementById("treeNameInput").value || "").trim();
  if (treeName) formData.append("tree_name", treeName);
  formData.append("use_layer2", document.getElementById("useLayer2").checked);
  formData.append("use_layer3", document.getElementById("useLayer3").checked);
  formData.append("enable_sampling", enableSamplingEl.checked);
  if (enableSamplingEl && enableSamplingEl.checked && samplingRatioInput) {
    const ratioRaw = (samplingRatioInput.value || "").trim();
    if (ratioRaw) formData.append("sampling_ratio", ratioRaw);
  }
  try {
    const res = await fetch(API_BASE + "/api/build-tree", { method: "POST", body: formData });
    const data = await res.json();
    buildLog.textContent = res.ok ? t("buildSuccess") + (data.tree_path || "") : t("buildFailed") + (data.error || "");
    if (res.ok) {
      treePreviewCache = { path: "", tree: null };
      loadTreeList();
    }
  } catch (e) {
    const msg = typeof e.message === "string" ? e.message : String(e);
    const maybeNetwork =
      /failed\s+to\s+fetch/i.test(msg) ||
      /networkerror|load\s+failed/i.test(msg) ||
      e.name === "TypeError";
    buildLog.textContent =
      t("requestFailed") + msg + (maybeNetwork ? "\n" + t("buildNetworkHint") : "");
  }
  buildBtn.disabled = false;
});

// Init
(async function initApp() {
  await fetchSettingsDefaults();
  migrateStoragePathsIfNeeded();
  await loadChats();
  applyTranslations();
  applyAppearance();
  applyAccent();
  initTreeSelector();
  renderChatList();
  if (!state.chats.length) createChat();
})();
