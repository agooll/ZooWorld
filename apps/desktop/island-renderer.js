const islandEl = document.getElementById("island");
const pulseEl = document.getElementById("pulse");
const titleEl = document.getElementById("title");
const badgeEl = document.getElementById("badge");
const expandBtn = document.getElementById("expand-btn");
const mainBtn = document.getElementById("main-btn");
const hideBtn = document.getElementById("hide-btn");
const threadSelect = document.getElementById("thread-select");
const promptInput = document.getElementById("prompt-input");
const dropZone = document.getElementById("drop-zone");
const feedbackEl = document.getElementById("feedback");
const voiceBtn = document.getElementById("voice-btn");
const sendBtn = document.getElementById("send-btn");
const approvalBar = document.getElementById("approval-bar");
const approvalSummary = document.getElementById("approval-summary");
const approveBtn = document.getElementById("approve-btn");
const denyBtn = document.getElementById("deny-btn");
const stopBtn = document.getElementById("stop-btn");

let currentExpanded = false;
let pendingFiles = [];
let activeRecognition = null;
let latestApproval = null;
let activeThreadId = "";

function stopVoice() {
  if (activeRecognition) {
    try { activeRecognition.stop(); } catch { /* ignore */ }
    activeRecognition = null;
  }
  if (voiceBtn) {
    voiceBtn.classList.remove("is-listening");
    voiceBtn.textContent = "语音";
  }
}

function toggleVoice() {
  if (activeRecognition) {
    stopVoice();
    feedbackEl.textContent = "已停止语音听写";
    return;
  }
  const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Ctor) {
    feedbackEl.textContent = "当前桌面环境暂不支持内置语音听写";
    return;
  }
  const rec = new Ctor();
  rec.lang = "zh-CN";
  rec.continuous = true;
  rec.interimResults = false;
  rec.onstart = () => {
    if (voiceBtn) {
      voiceBtn.classList.add("is-listening");
      voiceBtn.textContent = "停止";
    }
    feedbackEl.textContent = "正在聆听语音…";
  };
  rec.onresult = (event) => {
    let chunk = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      if (event.results[i]?.isFinal) chunk += event.results[i]?.[0]?.transcript || "";
    }
    if (chunk.trim()) {
      const cur = promptInput.value;
      promptInput.value = `${cur}${cur && !/\s$/.test(cur) ? " " : ""}${chunk.trim()}`;
    }
  };
  rec.onerror = (event) => {
    stopVoice();
    feedbackEl.textContent = event?.error === "not-allowed" ? "未授予麦克风权限" : "语音识别不可用";
  };
  rec.onend = () => stopVoice();
  activeRecognition = rec;
  try {
    rec.start();
  } catch {
    stopVoice();
    feedbackEl.textContent = "无法启动麦克风";
  }
}

function renderState(state) {
  if (!state) return;
  currentExpanded = Boolean(state.expanded);
  islandEl.classList.toggle("is-expanded", currentExpanded);
  expandBtn.textContent = currentExpanded ? "收起" : "指令";

  pulseEl.className = "pulse";
  if (!state.daemonOnline) pulseEl.classList.add("is-offline");
  else if (state.pendingApprovals > 0) pulseEl.classList.add("is-approval");
  else if (state.activeCount > 0) pulseEl.classList.add("is-running");

  if (state.pendingApprovals > 0) {
    badgeEl.textContent = `${state.pendingApprovals} 待审批`;
    titleEl.textContent = state.activeTitle || "需要审批";
  } else if (state.activeCount > 0) {
    badgeEl.textContent = `执行中 · ${state.activeCount}`;
    titleEl.textContent = `${state.activeBotName}：${state.activeTitle}`;
  } else {
    badgeEl.textContent = state.daemonOnline ? "在线" : "离线";
    titleEl.textContent = state.activeTitle || "Zoo World 就绪";
  }

  latestApproval = state.firstPendingApproval || null;
  activeThreadId = state.activeThreadId || "";
  if (approvalBar && approvalSummary) {
    approvalBar.classList.toggle("is-visible", Boolean(latestApproval));
    approvalSummary.textContent = latestApproval ? `审批：${latestApproval.summary}` : "";
  }
  if (stopBtn) {
    stopBtn.hidden = state.activeCount <= 0;
  }

  const prevValue = threadSelect.value || state.defaultThreadId;
  const threads = Array.isArray(state.threads) ? state.threads : [];
  threadSelect.replaceChildren();
  for (const item of threads) {
    const opt = document.createElement("option");
    opt.value = item.id;
    opt.textContent = item.title;
    if (item.id === prevValue) opt.selected = true;
    threadSelect.appendChild(opt);
  }
}

async function handleFiles(fileList) {
  const next = [];
  for (const file of Array.from(fileList || []).slice(0, 5)) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    next.push({ name: file.name, mimeType: file.type || "", base64: btoa(binary) });
  }
  pendingFiles = next;
  dropZone.textContent = pendingFiles.length > 0
    ? `已准备 ${pendingFiles.length} 个文件：${pendingFiles.map((f) => f.name).join("、")}`
    : "拖入文档 / 图片到此处即可随指令发送";
}

async function submitPrompt() {
  const text = promptInput.value.trim();
  if (!text && pendingFiles.length === 0) return;
  sendBtn.disabled = true;
  feedbackEl.textContent = "正在派发到对话…";
  try {
    await window.asterIsland.sendPrompt({
      threadId: threadSelect.value,
      text,
      files: pendingFiles,
    });
    promptInput.value = "";
    pendingFiles = [];
    dropZone.textContent = "拖入文档 / 图片到此处即可随指令发送";
    feedbackEl.textContent = "已发送！任务正在执行";
  } catch (error) {
    feedbackEl.textContent = error?.message || "发送失败";
  } finally {
    sendBtn.disabled = false;
  }
}

expandBtn.addEventListener("click", () => {
  void window.asterIsland.setExpanded(!currentExpanded);
});
mainBtn.addEventListener("click", () => {
  void window.asterIsland.openMain();
});
hideBtn.addEventListener("click", () => {
  void window.asterIsland.hide();
});
if (approveBtn) {
  approveBtn.addEventListener("click", () => {
    if (!latestApproval) return;
    void window.asterIsland.decideApproval({ approvalId: latestApproval.id, decision: "allow", version: latestApproval.version })
      .then(() => { feedbackEl.textContent = "已允许审批"; })
      .catch((e) => { feedbackEl.textContent = e?.message || "审批失败"; });
  });
}
if (denyBtn) {
  denyBtn.addEventListener("click", () => {
    if (!latestApproval) return;
    void window.asterIsland.decideApproval({ approvalId: latestApproval.id, decision: "deny", version: latestApproval.version })
      .then(() => { feedbackEl.textContent = "已拒绝审批"; })
      .catch((e) => { feedbackEl.textContent = e?.message || "审批失败"; });
  });
}
if (stopBtn) {
  stopBtn.addEventListener("click", () => {
    void window.asterIsland.interruptTurn({ threadId: activeThreadId || threadSelect.value })
      .then(() => { feedbackEl.textContent = "已发送停止指令"; })
      .catch((e) => { feedbackEl.textContent = e?.message || "停止失败"; });
  });
}
if (voiceBtn) {
  voiceBtn.addEventListener("click", () => toggleVoice());
}
sendBtn.addEventListener("click", () => {
  stopVoice();
  void submitPrompt();
});
promptInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void submitPrompt();
  }
});
document.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropZone.classList.add("is-over");
  if (!currentExpanded) void window.asterIsland.setExpanded(true);
});
document.addEventListener("dragleave", () => {
  dropZone.classList.remove("is-over");
});
document.addEventListener("drop", (event) => {
  event.preventDefault();
  dropZone.classList.remove("is-over");
  if (event.dataTransfer?.files?.length) void handleFiles(event.dataTransfer.files);
});

window.asterIsland.onState(renderState);
void window.asterIsland.getState().then(renderState);
