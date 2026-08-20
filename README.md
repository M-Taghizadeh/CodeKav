# CodeKav

**AI-powered code analysis, right on your desktop — no cloud, no API keys.**

CodeKav browses a project's file tree, feeds it to a local Ollama model, and streams back a full architectural report — file by file, in real time — in English or Persian (فارسی).

![CodeKav preview](docs/preview.png)

## Table of Contents

- [Why CodeKav](#why-codekav)
- [Features](#features)
- [Prerequisites](#prerequisites)
- [Quick Start](#quick-start)
- [Project Structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)

## Why CodeKav

Pointing a chat model at your codebase one file at a time gets old fast, and sending a client's proprietary code to a cloud API isn't always an option. CodeKav walks the whole project, analyzes each file with a locally-running Ollama model, and merges everything into one cohesive architecture report — all on your own machine.

## Features

- **File Explorer** — browse project files hierarchically
- **Code Editor** — syntax-highlighted code viewing
- **AI Analysis** — generate full architectural reports using Ollama, with a live per-file progress trace
- **Single-File Analysis** — get a focused report on just the file you're looking at
- **Bilingual Reports** — English and Persian (فارسی), including RTL layout
- **100% Local** — your code never leaves your machine

## Prerequisites

- Windows 10/11
- Python 3.8+ (for building from source)
- [Ollama](https://ollama.ai) installed, running, and with a model pulled (e.g. `ollama pull gemma3:12b`)

## Quick Start

- Clone Project and Extract the ZIP file
- Make sure Ollama is running on your machine

### 1. Configure Ollama

Copy `backend/.env.example` to `backend/.env` and set your Ollama settings:

```
OLLAMA_MODEL=gemma3:12b
OLLAMA_BASE_URL=http://localhost:11434
```

### 2. Install Python Dependencies

```bash
cd backend
pip install -r requirements.txt
python main.py
```

## Project Structure

```
├── docs/
│   └── preview.png       # Screenshot used in this README
├── backend/
│   ├── main.py            # FastAPI backend
│   ├── requirements.txt   # Python dependencies
│   ├── .env               # Ollama configuration (not committed)
│   ├── build.spec         # PyInstaller config
│   └── build.bat          # Windows build script
├── frontend/
│   ├── public/
│   │   ├── index.html     # Main HTML
│   │   ├── css/style.css
│   │   └── js/app.js
│   └── server.js          # Node.js dev server
└── README.md
```

## Troubleshooting

- **"Failed to connect to Ollama"** — ensure Ollama is running (`ollama serve`)
- **Port 8888 in use / blocked** — change the port in `main.py` (last line). On Windows, run `netsh interface ipv4 show excludedportrange protocol=tcp` to check if a port is reserved by Hyper-V/WSL before picking a new one, and update `frontend/server.js`'s `BACKEND_URL` to match if you use the Node dev server
- **Report comes back truncated** — increase `OLLAMA_NUM_CTX` in `backend/.env`; larger projects need a bigger context window to fit every per-file analysis plus the report itself
- **Build fails** — make sure you're using Python 3.8+ and have pip installed

## Contributing

Issues and pull requests are welcome. If you're fixing a bug, please include the steps to reproduce it; if you're proposing a feature, a short description of the use case helps.
