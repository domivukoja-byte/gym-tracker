/**
 * Run the Netlify stack locally: `dist/` served statically with an SPA
 * fallback, and `/api/*` handled by the real bundled function.
 *
 * Credentials come from `.env` (`APP_USERS`, `SESSION_SECRET`); real
 * environment variables win over the file. Storage uses the per-account
 * `.data/state-<user>.json` fallback (no Blobs credentials needed), so this is
 * a faithful preview of everything except Netlify Blobs itself.
 *
 *   npm run dev:netlify        -> http://localhost:8899
 *
 * Run `npm run build` first.
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const OUT = path.join(ROOT, ".tmp", "netlify-api.mjs");
const PORT = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 8899;

/**
 * Read `.env` without depending on a Node version or a package: one `KEY=value`
 * per line, surrounding quotes stripped, `#` lines ignored. Anything already in
 * the real environment wins, so `APP_USERS=... npm run dev:netlify` overrides
 * the file.
 */
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'"))))
      value = value.slice(1, -1);
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

async function main() {
  loadEnv(path.join(ROOT, ".env"));

  if (!fs.existsSync(path.join(DIST, "index.html"))) {
    console.error("dist/index.html is missing — run `npm run build` first.");
    process.exit(1);
  }
  if (!process.env.APP_USERS || !process.env.SESSION_SECRET) {
    console.error("No sign-in accounts configured. Copy .env.example to .env and fill it in, e.g.");
    console.error("  APP_USERS=paketic:my-password");
    console.error("  SESSION_SECRET=$(openssl rand -hex 32)");
    process.exit(1);
  }

  const usernames = (process.env.APP_USERS || "")
    .split(/[,;\n\r]+/)
    .map((entry) => entry.split(":")[0].trim().toLowerCase())
    .filter(Boolean);
  console.log(`accounts: ${usernames.join(", ") || "(none parsed — check the APP_USERS format)"}`);

  await esbuild.build({
    entryPoints: [path.join(ROOT, "netlify", "functions", "api.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: OUT,
    logLevel: "warning",
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  });
  const { default: handler } = await import(pathToFileURL(OUT).href);

  const server = http.createServer(async (req, res) => {
    // When the Vite dev proxy sits in front (npm run dev), the browser-facing
    // host arrives in x-forwarded-host. The API's same-origin check compares the
    // Origin header against it, so rebuild the URL the way Netlify would.
    const forwarded = [req.headers["x-forwarded-host"], req.headers["x-forwarded-proto"]];
    const host = (Array.isArray(forwarded[0]) ? forwarded[0][0] : forwarded[0]) ?? req.headers.host ?? "localhost";
    const proto = (Array.isArray(forwarded[1]) ? forwarded[1][0] : forwarded[1]) ?? "http";
    const url = new URL(req.url, `${proto}://${host}`);

    if (url.pathname.startsWith("/api/")) {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const v of value) headers.append(name, v);
        else headers.append(name, value);
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks);
      try {
        const response = await handler(
          new Request(url.href, { method: req.method, headers, body }),
          { ip: req.socket.remoteAddress ?? "127.0.0.1", params: {} },
        );
        res.statusCode = response.status;
        for (const [name, value] of response.headers) res.setHeader(name, value);
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (e) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
      }
      return;
    }

    // Static files, with client-side routing falling back to index.html.
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const candidate = path.join(DIST, rel);
    const file =
      rel && candidate.startsWith(DIST) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(DIST, "index.html");
    const type = TYPES[path.extname(file)] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": type });
    res.end(fs.readFileSync(file));
  });

  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") {
      console.error(`Port ${PORT} is already in use — stop the other server, or set PORT to a free port.`);
    } else {
      console.error(e instanceof Error ? e.message : String(e));
    }
    process.exit(1);
  });

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`listening on http://localhost:${PORT}`);
  });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
