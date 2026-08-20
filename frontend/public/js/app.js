// CodeKav  -  frontend
// All communication with the FastAPI backend happens through the helpers
// defined here.  Project analysis uses an SSE stream so progress is shown
// line-by-line in the log panel as each file is processed.

const API_BASE = window.location.origin.includes("null") ? "http://localhost:8888" : "";

// - shared state -
const state = {
  projectPath:        null,
  activeFile:         null,
  browseCurrentPath:  null,
  lastReportMarkdown: null,   // set after any successful analysis
};

// - DOM refs -
const el = {
  openFolderBtn:          document.getElementById("openFolderBtn"),
  analyzeBtn:             document.getElementById("analyzeBtn"),
  analyzeFileBtn:         document.getElementById("analyzeFileBtn"),
  currentProjectLabel:    document.getElementById("currentProjectLabel"),
  fileTree:               document.getElementById("fileTree"),
  codeContent:            document.getElementById("codeContent"),
  activeFileLabel:        document.getElementById("activeFileLabel"),
  reportContent:          document.getElementById("reportContent"),
  progressLog:            document.getElementById("progressLog"),
  traceHeader:            document.getElementById("traceHeader"),
  traceHeaderText:        document.getElementById("traceHeaderText"),
  traceBody:              document.getElementById("traceBody"),
  finalReport:            document.getElementById("finalReport"),
  modelBadge:             document.getElementById("modelBadge"),
  downloadReportBtn:      document.getElementById("downloadReportBtn"),
  languageSelect:         document.getElementById("languageSelect"),
  statusText:             document.getElementById("statusText"),
  ollamaStatus:           document.getElementById("ollamaStatus"),
  browseModal:            document.getElementById("browseModal"),
  browsePath:             document.getElementById("browsePath"),
  browseList:             document.getElementById("browseList"),
  closeBrowseModal:       document.getElementById("closeBrowseModal"),
  selectCurrentFolderBtn: document.getElementById("selectCurrentFolderBtn"),
};

// - generic utilities -

function setStatus(text) {
  el.statusText.textContent = text;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Render a Markdown string to HTML.
 *  Uses window.marked if available (any API shape), otherwise falls back
 *  to a built-in lightweight renderer that covers headings, bold, italic,
 *  inline-code, fenced code blocks, and bullet lists. */
function renderMarkdown(md) {
  if (!md) return "";

  // Try every known marked API shape (v1/v2/v4/v9/v12 all differ)
  if (window.marked) {
    try {
      if (typeof window.marked.parse  === "function") return window.marked.parse(md);
      if (typeof window.marked.marked === "function") return window.marked.marked(md);
      if (typeof window.marked        === "function") return window.marked(md);
    } catch (_) { /* fall through */ }
  }

  // Built-in fallback — good enough for Ollama Markdown output
  let html = md;

  // Fenced code blocks first (before anything else touches backticks)
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const cls = lang ? ` class="language-${lang}"` : "";
    return `<pre><code${cls}>${escapeHtml(code.trimEnd())}</code></pre>`;
  });

  // Headings
  html = html.replace(/^(#{1,6})\s+(.+)$/gm, (_, h, t) =>
    `<h${h.length}>${t.trim()}</h${h.length}>`);

  // Bold / italic / inline-code
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/\*(.+?)\*/g,     "<em>$1</em>");
  html = html.replace(/`([^`\n]+)`/g,   "<code>$1</code>");

  // Bullet lists — collect consecutive li items into one ul
  html = html.replace(/((?:^[ \t]*[-*]\s+.+\n?)+)/gm, block => {
    const items = block.replace(/^[ \t]*[-*]\s+(.+)$/gm, "<li>$1</li>");
    return `<ul>${items}</ul>`;
  });

  // Paragraphs — double newline -> paragraph break
  html = html
    .split(/\n{2,}/)
    .map(chunk => chunk.trim())
    .filter(Boolean)
    .map(chunk => {
      // Don't wrap block-level tags in <p>
      if (/^<(h[1-6]|ul|ol|li|pre|blockquote)/i.test(chunk)) return chunk;
      return `<p>${chunk.replace(/\n/g, "<br>")}</p>`;
    })
    .join("\n");

  return html;
}

/** Trigger a browser download of markdownText as a .md file. */
function downloadMarkdown(filename, markdownText) {
  const blob = new Blob([markdownText], { type: "text/markdown;charset=utf-8" });
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement("a"),
                             { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// - JSON API helper (non-streaming) -

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `Request failed (${res.status})`);
  }
  return res.json();
}

// - activity trace (Claude-Code-style tool log) -
//
// Renders each file being read/analyzed as its own row with a status dot
// (pending -> active/pulsing -> done), the way an agent's tool-call trace
// looks. The whole panel auto-collapses into a one-line summary once the
// report is ready, and stays expanded (with an error row) if something
// goes wrong.

const trace = {
  rows: new Map(),   // key -> row element
};

function splitPath(relPath) {
  const idx = Math.max(relPath.lastIndexOf("/"), relPath.lastIndexOf("\\"));
  if (idx === -1) return { dir: "", base: relPath };
  return { dir: relPath.slice(0, idx + 1), base: relPath.slice(idx + 1) };
}

function resetTrace() {
  trace.rows.clear();
  el.traceBody.innerHTML = "";
  el.progressLog.classList.remove("hidden", "collapsed");
  el.progressLog.classList.add("active");
  el.traceHeaderText.textContent = "Analyzing…";
}

function setTraceHeader(text) {
  el.traceHeaderText.textContent = text;
}

/** Create or update a trace row. state: "pending" | "active" | "done" | "errored" */
function upsertTraceRow(key, { label, file, state }) {
  let row = trace.rows.get(key);
  if (!row) {
    row = document.createElement("div");
    row.className = "trace-row";

    const bullet = document.createElement("span");
    bullet.className = "trace-bullet";

    const labelEl = document.createElement("span");
    labelEl.className = "trace-label";

    const fileEl = document.createElement("span");
    fileEl.className = "trace-file";

    row.append(bullet, labelEl, fileEl);
    el.traceBody.appendChild(row);
    trace.rows.set(key, row);
  }

  row.className = `trace-row ${state}`;
  row.querySelector(".trace-label").textContent = label;

  const fileEl = row.querySelector(".trace-file");
  if (file) {
    const { dir, base } = splitPath(file);
    fileEl.innerHTML = "";
    if (dir) {
      const dirSpan = document.createElement("span");
      dirSpan.className = "trace-dir";
      dirSpan.textContent = dir;
      fileEl.appendChild(dirSpan);
    }
    fileEl.appendChild(document.createTextNode(base));
  }

  el.traceBody.scrollTop = el.traceBody.scrollHeight;
  return row;
}

/** Collapse the trace into a single summary line once analysis finishes. */
function collapseTrace(summaryText) {
  el.progressLog.classList.remove("active");
  el.progressLog.classList.add("collapsed");
  setTraceHeader(summaryText);
}

/** Keep the trace expanded and mark the active row (if any) as failed. */
function markTraceErrored(detail) {
  el.progressLog.classList.remove("active", "collapsed");
  for (const row of trace.rows.values()) {
    if (row.classList.contains("active")) {
      row.className = "trace-row errored";
    }
  }
  upsertTraceRow("__error__", { label: "Error", file: detail, state: "errored" });
  setTraceHeader("Analysis failed");
}

el.traceHeader.addEventListener("click", () => {
  el.progressLog.classList.toggle("collapsed");
});

// - final-report display -

function showReport(markdown, footerHtml = "") {
  const html = renderMarkdown(markdown);
  el.finalReport.innerHTML =
    html +
    (footerHtml
      ? `<div class="report-footer">${footerHtml}</div>`
      : "");
}

// - Ollama health -

async function checkHealth() {
  try {
    const d = await api("/api/health");
    el.ollamaStatus.textContent = `${d.ollama_model}  ready`;
    el.ollamaStatus.className   = "ollama-status online";
    el.modelBadge.textContent   = d.ollama_model;
  } catch (_) {
    el.ollamaStatus.textContent = "backend unreachable";
    el.ollamaStatus.className   = "ollama-status offline";
  }
}

// - folder browser modal -

async function openBrowseModal(path = null) {
  el.browseModal.classList.remove("hidden");
  await loadBrowseDir(path);
}

function closeBrowseModal() {
  el.browseModal.classList.add("hidden");
}

async function loadBrowseDir(path) {
  const data = await api("/api/browse", {
    method: "POST",
    body: JSON.stringify({ path }),
  });
  state.browseCurrentPath   = data.current;
  el.browsePath.textContent = data.current || "Choose a starting point";
  el.browseList.innerHTML   = "";

  if (data.parent) {
    const up = document.createElement("div");
    up.className   = "browse-item";
    up.textContent = ".. (up one level)";
    up.onclick = () => loadBrowseDir(data.parent);
    el.browseList.appendChild(up);
  }

  for (const dir of data.directories) {
    const item = document.createElement("div");
    item.className   = "browse-item";
    item.textContent = dir.name;
    item.onclick = () => loadBrowseDir(dir.path);
    el.browseList.appendChild(item);
  }
}

el.openFolderBtn.addEventListener("click", () => openBrowseModal(state.projectPath));
el.closeBrowseModal.addEventListener("click", closeBrowseModal);
el.selectCurrentFolderBtn.addEventListener("click", () => {
  if (state.browseCurrentPath) {
    loadProject(state.browseCurrentPath);
    closeBrowseModal();
  }
});

// - file tree -

async function loadProject(path) {
  setStatus(`Loading ${path}...`);
  try {
    const tree = await api(`/api/tree?path=${encodeURIComponent(path)}`);
    state.projectPath = path;
    el.currentProjectLabel.textContent = path;
    el.fileTree.innerHTML = "";
    el.fileTree.appendChild(renderNode(tree, true));
    el.analyzeBtn.disabled = false;
    setStatus("Ready");
  } catch (e) {
    setStatus(`Error: ${e.message}`);
  }
}

function renderNode(node, isRoot = false) {
  const wrapper = document.createElement("div");
  wrapper.className = "tree-node";

  const row = document.createElement("div");
  row.className = "tree-row";

  if (node.type === "directory") {
    const icon  = Object.assign(document.createElement("span"), { className: "icon", textContent: "+" });
    const label = Object.assign(document.createElement("span"), { textContent: node.name });
    row.append(icon, label);

    const kids = document.createElement("div");
    kids.className    = "tree-children";
    kids.style.display = isRoot ? "block" : "none";

    let loaded = false;
    row.addEventListener("click", async () => {
      const open = kids.style.display === "block";
      if (!loaded) {
        const children = node.children
          ?? (await api(`/api/tree/children?path=${encodeURIComponent(node.path)}`));
        children.forEach(c => kids.appendChild(renderNode(c)));
        loaded = true;
      }
      kids.style.display  = open ? "none" : "block";
      icon.textContent    = open ? "+" : "-";
    });

    wrapper.append(row, kids);

    if (isRoot && node.children) {
      node.children.forEach(c => kids.appendChild(renderNode(c)));
      loaded = true;
      icon.textContent = "-";
    }
  } else {
    const icon  = Object.assign(document.createElement("span"), { className: "icon", textContent: " " });
    const label = Object.assign(document.createElement("span"), { textContent: node.name });
    row.append(icon, label);
    row.addEventListener("click", () => openFile(node.path, row));
    wrapper.appendChild(row);
  }

  return wrapper;
}

// - code viewer -

async function openFile(path, rowEl) {
  document.querySelectorAll(".tree-row.active").forEach(r => r.classList.remove("active"));
  if (rowEl) rowEl.classList.add("active");

  setStatus(`Opening ${path}...`);
  try {
    const data = await api(`/api/file?path=${encodeURIComponent(path)}`);
    state.activeFile = data.path;
    el.activeFileLabel.textContent = data.path;

    const lang = extToLang(data.extension);

    // Reset the element completely so hljs re-highlights from scratch.
    // hljs skips elements that already have data-highlighted="yes".
    el.codeContent.removeAttribute("data-highlighted");
    el.codeContent.className   = lang ? `language-${lang}` : "";
    el.codeContent.textContent = data.content;

    if (window.hljs) window.hljs.highlightElement(el.codeContent);

    el.analyzeFileBtn.disabled = false;
    setStatus("Ready");
  } catch (e) {
    el.codeContent.textContent = `// Could not open file: ${e.message}`;
    setStatus(`Error: ${e.message}`);
  }
}

function extToLang(ext) {
  return ({
    ".py":"python", ".js":"javascript", ".jsx":"javascript",
    ".ts":"typescript", ".tsx":"typescript", ".json":"json",
    ".md":"markdown", ".html":"xml", ".css":"css", ".scss":"scss",
    ".yaml":"yaml", ".yml":"yaml", ".sh":"bash", ".bat":"dos",
    ".java":"java", ".c":"c", ".cpp":"cpp", ".h":"c", ".hpp":"cpp",
    ".cs":"csharp", ".go":"go", ".rs":"rust", ".rb":"ruby",
    ".php":"php", ".sql":"sql", ".xml":"xml",
  })[ext] || "";
}

// - whole-project analysis (SSE stream) -

el.analyzeBtn.addEventListener("click", async () => {
  if (!state.projectPath) return;
  const language = el.languageSelect.value;

  el.analyzeBtn.disabled        = true;
  el.analyzeBtn.textContent     = "Analyzing...";
  el.downloadReportBtn.disabled = true;
  el.reportContent.dir          = language === "fa" ? "rtl" : "ltr";
  state.lastReportMarkdown      = null;

  resetTrace();
  el.finalReport.innerHTML = "";
  setStatus("Running analysis...");

  try {
    const res = await fetch(`${API_BASE}/api/analyze`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ project_path: state.projectPath, language }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }

    // Read SSE stream.
    // A "data:" line may span multiple TCP chunks, so we buffer until we
    // see a complete line (ending with \n) before trying to parse.
    const reader  = res.body.getReader();
    const decoder = new TextDecoder();
    let   buffer  = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Process every complete line in the buffer
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer     = buffer.slice(newlineIdx + 1);

        if (!line.startsWith("data:")) continue;
        let msg;
        try { msg = JSON.parse(line.slice(5).trim()); }
        catch (_) { continue; }
        handleSseEvent(msg);
      }
    }

    // Flush any remaining complete data line
    const remaining = buffer.trim();
    if (remaining.startsWith("data:")) {
      try { handleSseEvent(JSON.parse(remaining.slice(5).trim())); }
      catch (_) { /* ignore */ }
    }

  } catch (e) {
    markTraceErrored(e.message);
    el.finalReport.innerHTML = `<div class="empty-state">Analysis failed: ${escapeHtml(e.message)}</div>`;
    setStatus(`Error: ${e.message}`);
  } finally {
    el.analyzeBtn.disabled    = false;
    el.analyzeBtn.textContent = "Analyze Project";
  }
});

function handleSseEvent(msg) {
  switch (msg.event) {

    case "start":
      setTraceHeader(`Analyzing 0 / ${msg.total} files \u00b7 ${msg.model}`);
      setStatus(`Analyzing 0 / ${msg.total}...`);
      break;

    case "reading":
      upsertTraceRow(msg.file, { label: "Read", file: msg.file, state: "active" });
      setTraceHeader(`Analyzing ${msg.index} / ${msg.total} files`);
      setStatus(`Analyzing ${msg.index} / ${msg.total}...`);
      break;

    case "analyzed":
      upsertTraceRow(msg.file, { label: "Read", file: msg.file, state: "done" });
      break;

    case "merging":
      upsertTraceRow("__merge__", {
        label: "Synthesizing",
        file: "architecture report",
        state: "active",
      });
      setTraceHeader(`Synthesizing report from ${msg.files_analyzed} file(s)...`);
      setStatus("Merging analysis...");
      break;

    case "report":
      upsertTraceRow("__merge__", {
        label: "Synthesized",
        file: "architecture report",
        state: "done",
      });
      el.modelBadge.textContent    = msg.model;
      state.lastReportMarkdown     = msg.report || "";
      showReport(
        state.lastReportMarkdown,
        `Model: <strong>${msg.model}</strong> &nbsp; Files: <strong>${msg.files_analyzed}</strong> / ${msg.max_files}`
      );
      collapseTrace(
        `\u2713 Analyzed ${msg.files_analyzed} file(s) \u00b7 ${msg.model}`
      );
      el.downloadReportBtn.disabled    = false;
      el.downloadReportBtn.textContent = "Download Report";
      setStatus("Analysis complete");
      break;

    case "error":
      markTraceErrored(msg.detail);
      el.finalReport.innerHTML =
        `<div class="empty-state">Analysis failed: ${escapeHtml(msg.detail)}</div>`;
      setStatus(`Error: ${msg.detail}`);
      break;
  }
}

// - download -

el.downloadReportBtn.addEventListener("click", () => {
  if (!state.lastReportMarkdown) return;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  downloadMarkdown(`CodeKav_Report_${ts}.md`, state.lastReportMarkdown);
});

// - single-file analysis -

el.analyzeFileBtn.addEventListener("click", async () => {
  if (!state.activeFile) return;
  const language = el.languageSelect.value;

  el.analyzeFileBtn.disabled        = true;
  el.analyzeFileBtn.textContent     = "Analyzing...";
  el.downloadReportBtn.disabled     = true;
  el.reportContent.dir              = language === "fa" ? "rtl" : "ltr";

  resetTrace();
  el.finalReport.innerHTML = "";
  upsertTraceRow(state.activeFile, { label: "Read", file: state.activeFile, state: "active" });
  setTraceHeader("Analyzing file...");
  setStatus("Analyzing file...");

  try {
    const data = await api("/api/analyze_file", {
      method: "POST",
      body:   JSON.stringify({ file_path: state.activeFile, language }),
    });

    state.lastReportMarkdown = data.report || "";
    el.modelBadge.textContent = data.model;
    upsertTraceRow(state.activeFile, { label: "Read", file: state.activeFile, state: "done" });

    showReport(
      state.lastReportMarkdown,
      `File: <code>${escapeHtml(data.file_name)}</code> &nbsp; Model: <strong>${data.model}</strong>`
    );
    collapseTrace(`\u2713 Analyzed ${data.file_name} \u00b7 ${data.model}`);

    el.downloadReportBtn.disabled    = false;
    el.downloadReportBtn.textContent = "Download Report";
    setStatus("File analysis complete");
  } catch (e) {
    markTraceErrored(e.message);
    el.finalReport.innerHTML =
      `<div class="empty-state">Analysis failed: ${escapeHtml(e.message)}</div>`;
    setStatus(`Error: ${e.message}`);
  } finally {
    el.analyzeFileBtn.disabled    = false;
    el.analyzeFileBtn.textContent = "Analyze File";
  }
});

// - init -

checkHealth();
setInterval(checkHealth, 15_000);
