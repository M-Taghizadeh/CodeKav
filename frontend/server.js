/**
 * CodeKav frontend dev server.
 * Serves the static UI from ./public and proxies /api/* requests to the
 * FastAPI backend (default http://localhost:8888). This is only needed
 * for local development — the packaged CodeKav.exe serves the frontend
 * directly from FastAPI, so this file is not required in production.
 */

const express = require("express");
const { createProxyMiddleware } = require("http-proxy-middleware");
const path = require("path");

const app = express();

const FRONTEND_PORT = process.env.FRONTEND_PORT || 3000;
const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:8888";

// Proxy API calls to the FastAPI backend
app.use(
  "/api",
  createProxyMiddleware({
    target: BACKEND_URL,
    changeOrigin: true,
  })
);

// Serve static frontend files
app.use(express.static(path.join(__dirname, "public")));

app.listen(FRONTEND_PORT, () => {
  console.log(`CodeKav frontend dev server running at http://localhost:${FRONTEND_PORT}`);
  console.log(`Proxying /api requests to ${BACKEND_URL}`);
});
