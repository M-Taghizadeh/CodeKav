"""
CodeKav Backend
FastAPI server that powers the CodeKav desktop app:
  - Browses a project's file tree
  - Serves file contents for the code viewer
  - Streams real-time per-file analysis progress + final report via SSE
"""

import json
import os
import asyncio
from pathlib import Path
from typing import Generator, List, Optional

import requests
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

load_dotenv()

OLLAMA_MODEL     = os.getenv("OLLAMA_MODEL",    "gemma3:12b")
OLLAMA_BASE_URL  = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")

# Directories we never walk into
IGNORE_DIRS = {
    ".git", "node_modules", "__pycache__", "venv", ".venv", "env",
    "dist", "build", ".idea", ".vscode", ".pytest_cache", "site-packages",
}

# Extensions treated as viewable text/code
TEXT_EXTENSIONS = {
    ".py", ".js", ".jsx", ".ts", ".tsx", ".json", ".md", ".txt", ".html",
    ".css", ".scss", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".sh",
    ".bat", ".java", ".c", ".cpp", ".h", ".hpp", ".cs", ".go", ".rs",
    ".rb", ".php", ".sql", ".xml", ".env", ".gitignore", ".vue", ".svelte",
}

MAX_FILE_SIZE           = 1_000_000   # 1 MB cap
MAX_FILES_FOR_ANALYSIS  = 80
MAX_FILE_CONTENT_CHARS  = 6_000
MAX_PER_FILE_ANALYSIS_CHARS = 1_200
PER_FILE_NUM_PREDICT    = 500
FINAL_REPORT_NUM_PREDICT = 3_000

# Ollama's num_ctx is the TOTAL context window (prompt + completion combined).
# It must be configurable because it depends on the model the user has
# pulled — override via OLLAMA_NUM_CTX in .env if the model supports more
# (or less) than this default.
OLLAMA_NUM_CTX = int(os.getenv("OLLAMA_NUM_CTX", "16384"))

# Hard ceiling (in characters, ~4 chars/token) on how much per-file-analysis
# text gets stitched into the merge prompt. Without this, a large project
# (up to MAX_FILES_FOR_ANALYSIS files x MAX_PER_FILE_ANALYSIS_CHARS each)
# can produce an input alone larger than the whole context window, leaving
# zero room for the model to actually write the report - which is exactly
# what caused reports to come back truncated even after raising num_predict.
# Budget: reserve ~35% of the context window for input tokens here, leaving
# the rest for the structure summary, instructions, and the output itself.
MERGE_INPUT_CHAR_BUDGET = int(OLLAMA_NUM_CTX * 4 * 0.35)

app = FastAPI(title="CodeKav Backend", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --------------------------------------------------------------------------
# Pydantic models
# --------------------------------------------------------------------------

class AnalyzeRequest(BaseModel):
    project_path: str
    language: str = "en"          # "en" or "fa"
    focus: Optional[str] = None


class AnalyzeFileRequest(BaseModel):
    file_path: str
    language: str = "en"
    focus: Optional[str] = None


class BrowseRequest(BaseModel):
    path: Optional[str] = None


# --------------------------------------------------------------------------
# Path helpers
# --------------------------------------------------------------------------

def _safe_path(raw: str) -> Path:
    try:
        p = Path(raw).expanduser().resolve()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid path")
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"Path not found: {p}")
    return p


# --------------------------------------------------------------------------
# File-tree helpers
# --------------------------------------------------------------------------

def build_tree(root: Path, current: Optional[Path] = None) -> dict:
    current = current or root
    node = {
        "name":  current.name or str(current),
        "path":  str(current),
        "type":  "directory" if current.is_dir() else "file",
    }
    if current.is_dir():
        children = []
        try:
            entries = sorted(current.iterdir(), key=lambda e: (e.is_file(), e.name.lower()))
        except PermissionError:
            entries = []
        for entry in entries:
            if entry.name.startswith(".") and entry.name not in (".env", ".gitignore"):
                continue
            if entry.is_dir():
                if entry.name in IGNORE_DIRS:
                    continue
                children.append({"name": entry.name, "path": str(entry),
                                  "type": "directory", "children": None})
            else:
                children.append({"name": entry.name, "path": str(entry),
                                  "type": "file", "extension": entry.suffix.lower(),
                                  "size": entry.stat().st_size if entry.exists() else 0})
        node["children"] = children
    return node


def collect_project_summary(root: Path) -> str:
    lines: List[str] = []
    file_count = 0
    lines.append(f"Project root: {root.name}")
    lines.append("")
    lines.append("File tree:")
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS and not d.startswith(".")]
        rel_dir = os.path.relpath(dirpath, root)
        depth  = 0 if rel_dir == "." else rel_dir.count(os.sep) + 1
        indent = "  " * depth
        if rel_dir != ".":
            lines.append(f"{indent}{os.path.basename(dirpath)}/")
        for fname in sorted(filenames):
            if file_count >= MAX_FILES_FOR_ANALYSIS:
                break
            lines.append(f"{indent}  {fname}")
            file_count += 1

    key_names = {"main.py","app.py","server.js","index.js","package.json",
                 "requirements.txt","readme.md","index.html"}
    lines.append("")
    lines.append("Key file contents:")
    seen = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS and not d.startswith(".")]
        for fname in filenames:
            if fname.lower() in key_names:
                fpath = Path(dirpath) / fname
                try:
                    if fpath.stat().st_size <= MAX_FILE_SIZE:
                        content = fpath.read_text(errors="ignore")
                        lines.append(f"\n--- {fpath.relative_to(root)} ---")
                        lines.append(content[:4000])
                        seen += 1
                except Exception:
                    continue
            if seen >= 8:
                break
    return "\n".join(lines)


def collect_project_structure_summary(root: Path) -> str:
    lines: List[str] = []
    file_count = 0
    lines.append(f"Project root: {root.name}")
    lines.append("")
    lines.append("File tree (partial):")
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS and not d.startswith(".")]
        rel_dir = os.path.relpath(dirpath, root)
        depth  = 0 if rel_dir == "." else rel_dir.count(os.sep) + 1
        indent = "  " * depth
        if rel_dir != ".":
            lines.append(f"{indent}{os.path.basename(dirpath)}/")
        for fname in sorted(filenames):
            if file_count >= MAX_FILES_FOR_ANALYSIS:
                break
            if fname.startswith(".") and fname not in (".env", ".gitignore"):
                continue
            lines.append(f"{indent}  {fname}")
            file_count += 1
        if file_count >= MAX_FILES_FOR_ANALYSIS:
            break
    return "\n".join(lines)


def collect_files_for_analysis(root: Path) -> List[Path]:
    candidates: List[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS and not d.startswith(".")]
        for fname in filenames:
            if len(candidates) >= MAX_FILES_FOR_ANALYSIS:
                return candidates
            if fname.startswith(".") and fname not in (".env", ".gitignore"):
                continue
            ext = Path(fname).suffix.lower()
            if ext not in TEXT_EXTENSIONS:
                continue
            fpath = Path(dirpath) / fname
            try:
                if fpath.stat().st_size > MAX_FILE_SIZE:
                    continue
            except Exception:
                continue
            candidates.append(fpath)
    return candidates


# --------------------------------------------------------------------------
# Ollama helpers
# --------------------------------------------------------------------------

def call_ollama(prompt: str, *, num_predict: int = 250) -> str:
    url = f"{OLLAMA_BASE_URL.rstrip('/')}/api/generate"
    try:
        resp = requests.post(
            url,
            json={"model": OLLAMA_MODEL, "prompt": prompt, "stream": False,
                  "options": {"num_predict": num_predict, "temperature": 0.2,
                              "num_ctx": OLLAMA_NUM_CTX}},
            timeout=300,
        )
        resp.raise_for_status()
        data = resp.json()
        text = data.get("response", "").strip()
        if data.get("done_reason") == "length":
            text += "\n\n*(response truncated — increase num_predict for a longer report)*"
        return text
    except requests.exceptions.ConnectionError:
        raise HTTPException(status_code=503,
            detail="Cannot connect to Ollama. Is `ollama serve` running?")
    except requests.exceptions.Timeout:
        raise HTTPException(status_code=504, detail="Ollama request timed out.")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Ollama error: {exc}")


def _sse(event: str, **payload) -> str:
    """Encode one SSE frame."""
    return f"data: {json.dumps({'event': event, **payload})}\n\n"


# --------------------------------------------------------------------------
# Prompt builders
# --------------------------------------------------------------------------

def build_file_analysis_prompt(structure_summary: str, rel_path: str,
                                file_content: str, language: str,
                                focus: Optional[str]) -> str:
    lang = ("به زبان فارسی روان و فنی بنویس. از تیترهای Markdown استفاده کن."
            if language == "fa"
            else "Respond entirely in clear, technical English. Use Markdown headings.")
    focus_line = f"\nUser focus: {focus}\n" if focus else "\n"
    safe = file_content[:MAX_FILE_CONTENT_CHARS]
    return f"""You are a senior software architect analyzing ONE file inside a larger project.
Project structure (partial):
{structure_summary}
{focus_line}
File path: {rel_path}

File content (truncated):
---
{safe}
---

{lang}

Return a concise analysis with these Markdown headings:
## Purpose
## Key Responsibilities
## Dependencies / Imports
## How it connects to the rest of the project
## Risks / Improvement ideas

Keep the response roughly 150-250 words."""


def build_merge_prompt(project_context_summary: str,
                       per_file_analyses: List[dict],
                       language: str,
                       focus: Optional[str]) -> str:
    lang = ("پاسخ را کاملاً به زبان فارسی و با نگارش روان و فنی بنویس. از تیترهای Markdown استفاده کن."
            if language == "fa"
            else "Respond entirely in clear, technical English. Use Markdown headings.")
    focus_line = f"\nUser's specific focus: {focus}\n" if focus else ""

    # Fit all per-file analyses into MERGE_INPUT_CHAR_BUDGET total so the
    # merge prompt never eats the whole context window and starves the
    # model of room to write the actual report. Each file gets an equal
    # share; if a project has too many files even that shrinks gracefully
    # and any leftover files are summarized as an omitted count rather than
    # silently dropped.
    n = max(len(per_file_analyses), 1)
    per_file_cap = max(150, min(MAX_PER_FILE_ANALYSIS_CHARS, MERGE_INPUT_CHAR_BUDGET // n))

    parts: List[str] = []
    omitted = 0
    used = 0
    for a in per_file_analyses:
        if used >= MERGE_INPUT_CHAR_BUDGET:
            omitted += 1
            continue
        cap = min(per_file_cap, MERGE_INPUT_CHAR_BUDGET - used)
        text = (a.get("analysis", "") or "")[:cap]
        parts.append(f"### {a.get('path','')}\n{text}")
        used += len(text)

    omitted_note = (f"\n(...{omitted} additional file analyses omitted to fit the context window...)"
                     if omitted else "")

    return f"""You are a senior software architect synthesizing an architecture report from per-file analyses.

Project context:
{project_context_summary}

Per-file analyses:
{chr(10).join(parts)}{omitted_note}
{focus_line}
Write a cohesive architectural analysis report:
## Overview
## Architecture
## Key Technologies
## Strengths
## Risks and Areas to Improve
## Suggested Next Steps

{lang}
Synthesize patterns and design decisions — do not copy verbatim from per-file analyses."""


# --------------------------------------------------------------------------
# Routes
# --------------------------------------------------------------------------

@app.get("/api/health")
def health():
    return {"status": "ok", "ollama_model": OLLAMA_MODEL, "ollama_url": OLLAMA_BASE_URL}


@app.get("/api/tree")
def get_tree(path: str = Query(...)):
    root = _safe_path(path)
    if not root.is_dir():
        raise HTTPException(status_code=400, detail="Path is not a directory")
    return build_tree(root)


@app.get("/api/tree/children")
def get_children(path: str = Query(...)):
    p = _safe_path(path)
    if not p.is_dir():
        raise HTTPException(status_code=400, detail="Path is not a directory")
    return build_tree(p, p).get("children", [])


@app.get("/api/file")
def get_file(path: str = Query(...)):
    p = _safe_path(path)
    if not p.is_file():
        raise HTTPException(status_code=400, detail="Path is not a file")
    if p.stat().st_size > MAX_FILE_SIZE:
        raise HTTPException(status_code=413, detail="File too large to display")
    try:
        content = p.read_text(errors="ignore")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Could not read file: {exc}")
    return {"path": str(p), "name": p.name,
            "extension": p.suffix.lower(), "content": content}


@app.post("/api/browse")
def browse(req: BrowseRequest):
    if req.path:
        p = _safe_path(req.path)
        if not p.is_dir():
            raise HTTPException(status_code=400, detail="Path is not a directory")
        entries = []
        try:
            for entry in sorted(p.iterdir(), key=lambda e: e.name.lower()):
                if entry.is_dir() and not entry.name.startswith("."):
                    entries.append({"name": entry.name, "path": str(entry)})
        except PermissionError:
            pass
        parent = str(p.parent) if p.parent != p else None
        return {"current": str(p), "parent": parent, "directories": entries}
    else:
        home   = str(Path.home())
        drives = []
        if os.name == "nt":
            import string
            from ctypes import windll
            bitmask = windll.kernel32.GetLogicalDrives()
            for letter in string.ascii_uppercase:
                if bitmask & 1:
                    drives.append({"name": f"{letter}:\\", "path": f"{letter}:\\"})
                bitmask >>= 1
        else:
            drives.append({"name": "/", "path": "/"})
        return {"current": None, "parent": None,
                "directories": [{"name": "Home", "path": home}] + drives}


# --------------------------------------------------------------------------
# Streaming project analysis  (SSE over POST)
# --------------------------------------------------------------------------

@app.post("/api/analyze")
def analyze(req: AnalyzeRequest):
    """
    Streams Server-Sent Events while analyzing the project file by file,
    then emits the final merged report.

    Event types emitted:
      { event: "start",    total: N }
      { event: "reading",  index: N, total: N, file: "rel/path" }
      { event: "analyzed", index: N, total: N, file: "rel/path" }
      { event: "merging" }
      { event: "report",   report: "...", files_analyzed: N, model: "..." }
      { event: "error",    detail: "..." }
    """
    root = _safe_path(req.project_path)
    if not root.is_dir():
        raise HTTPException(status_code=400, detail="project_path must be a directory")

    language = req.language if req.language in ("en", "fa") else "en"

    def generate() -> Generator[str, None, None]:
        try:
            structure_summary = collect_project_structure_summary(root)
            project_summary   = collect_project_summary(root)
            files             = collect_files_for_analysis(root)
            total             = len(files)

            yield _sse("start", total=total, model=OLLAMA_MODEL)

            per_file_analyses: List[dict] = []
            for idx, fpath in enumerate(files, start=1):
                try:
                    rel_path = str(fpath.relative_to(root))
                    content  = fpath.read_text(errors="ignore")
                except Exception:
                    continue

                yield _sse("reading", index=idx, total=total, file=rel_path)

                prompt   = build_file_analysis_prompt(
                    structure_summary, rel_path, content, language, req.focus)
                analysis = call_ollama(prompt, num_predict=PER_FILE_NUM_PREDICT)

                per_file_analyses.append({"path": rel_path, "analysis": analysis})
                yield _sse("analyzed", index=idx, total=total, file=rel_path)

            yield _sse("merging", files_analyzed=len(per_file_analyses))

            merge_prompt = build_merge_prompt(
                project_summary, per_file_analyses, language, req.focus)
            report = call_ollama(merge_prompt, num_predict=FINAL_REPORT_NUM_PREDICT)

            yield _sse("report",
                       report=report,
                       files_analyzed=len(per_file_analyses),
                       max_files=MAX_FILES_FOR_ANALYSIS,
                       model=OLLAMA_MODEL)

        except HTTPException as exc:
            yield _sse("error", detail=exc.detail)
        except Exception as exc:
            yield _sse("error", detail=str(exc))

    return StreamingResponse(generate(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache",
                                      "X-Accel-Buffering": "no"})


# --------------------------------------------------------------------------
# Single-file analysis  (regular JSON response)
# --------------------------------------------------------------------------

@app.post("/api/analyze_file")
def analyze_file(req: AnalyzeFileRequest):
    fpath = _safe_path(req.file_path)
    if not fpath.is_file():
        raise HTTPException(status_code=400, detail="file_path must point to a file")
    if fpath.stat().st_size > MAX_FILE_SIZE:
        raise HTTPException(status_code=413, detail="File too large to analyse")

    language = req.language if req.language in ("en", "fa") else "en"

    # Walk up to find the project root
    project_root = fpath.parent
    markers = {"package.json","requirements.txt","pyproject.toml","Cargo.toml","pom.xml",".git"}
    for parent in fpath.parents:
        if any((parent / m).exists() for m in markers):
            project_root = parent
            break

    structure_summary = collect_project_structure_summary(project_root)
    try:
        content = fpath.read_text(errors="ignore")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Could not read file: {exc}")

    try:
        rel_path = str(fpath.relative_to(project_root))
    except ValueError:
        rel_path = fpath.name

    prompt = build_file_analysis_prompt(
        structure_summary, rel_path, content, language, req.focus)
    report = call_ollama(prompt, num_predict=PER_FILE_NUM_PREDICT)

    return {"file_path": str(fpath), "file_name": fpath.name,
            "language": language, "model": OLLAMA_MODEL, "report": report}


# --------------------------------------------------------------------------
# Static frontend
# --------------------------------------------------------------------------

FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend" / "public"
if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8888)
