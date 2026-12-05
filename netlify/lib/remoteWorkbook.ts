/**
 * Download a workbook from a pasted OneDrive / SharePoint share link.
 *
 * The browser can't fetch these itself (the sites send no CORS headers), so the
 * server downloads the file once and hands the bytes to the browser, which
 * parses it and shows the usual preview before anything is imported.
 *
 * Only Microsoft's own hosts are allowed, over plain https, and every redirect
 * is checked again — this endpoint must not become a way to reach other
 * machines. The link has to allow anonymous viewing ("Anyone with the link");
 * links that need a Microsoft sign-in can't be fetched.
 *
 * A SharePoint "Anyone" link isn't a file address: it redirects (setting
 * cookies on the way) to a viewer page or a one-off download address, and the
 * later steps need those cookies. So the downloader follows redirects itself,
 * carries cookies between steps, and tries several routes in turn:
 *   1. the link with `download=1` (SharePoint then redirects to the file);
 *   2. the sharing API's `downloadUrl` for the link (a ready-made file address);
 *   3. the sharing API's file content;
 *   4. the viewer page, reading the document id from its address and asking
 *      for `download.aspx?UniqueId=…`;
 *   5. the link exactly as pasted.
 * Each attempt is recorded in `detail` (addresses without their secrets), so a
 * failure says what each step answered.
 */

const MAX_BYTES = 20 * 1024 * 1024;
const REQUEST_MS = 15_000;
const TOTAL_MS = 50_000;
const MAX_HOPS = 8;
const PAGE_PEEK = 300_000;

const EXACT_HOSTS = new Set(["1drv.ms", "1drv.com", "onedrive.live.com"]);
const HOST_SUFFIXES = [".sharepoint.com", ".1drv.com", ".onedrive.com", ".microsoftpersonalcontent.com"];
const LOGIN_HOSTS = new Set(["login.microsoftonline.com", "login.live.com", "account.live.com"]);
/** Some Microsoft endpoints answer differently to clients that don't look like a browser. */
const USER_AGENT =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

export type Download =
  | { ok: true; bytes: Uint8Array; filename: string }
  | { ok: false; status: number; error: string; detail?: string[] };

export const hostAllowed = (host: string): boolean =>
  EXACT_HOSTS.has(host) || HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));

/** Parses and vets a link; null when it is not an https link to an allowed host. */
export function parseShareLink(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return null;
  return hostAllowed(url.hostname.toLowerCase()) ? url : null;
}

const base64Url = (text: string): string =>
  Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The link with `download=1` set — SharePoint answers that with a redirect to the file itself. */
export function withDownload(link: URL): URL {
  const out = new URL(link.href);
  out.searchParams.set("download", "1");
  return out;
}

/** The sharing-API address for a link (the "shares" API accepts a link encoded as `u!…`). */
export function sharesApi(link: URL, tail: string): string {
  const encoded = `u!${base64Url(link.href)}`;
  const host = link.hostname.toLowerCase();
  return host.endsWith(".sharepoint.com")
    ? `https://${host}/_api/v2.0/shares/${encoded}/${tail}`
    : `https://api.onedrive.com/v1.0/shares/${encoded}/${tail === "driveitem" ? "driveItem" : "root/content"}`;
}

const isZip = (b: Uint8Array): boolean => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/** An address for the trail: host and path, last segment shortened, no query (it can hold secrets). */
function shown(u: URL): string {
  const parts = u.pathname.split("/");
  const last = parts.pop() ?? "";
  return `${u.hostname}${parts.join("/")}/${last.length > 8 ? `${last.slice(0, 4)}…` : last}`;
}

interface Ctx {
  fetchImpl: typeof fetch;
  /** Cookies per host, as sent back on later requests. */
  jar: Map<string, Map<string, string>>;
  trail: string[];
  deadline: number;
  sawLogin: boolean;
  sawBig: boolean;
}

function remember(ctx: Ctx, host: string, res: Response): void {
  const setCookies = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  if (!setCookies.length) return;
  const cookies = ctx.jar.get(host) ?? new Map<string, string>();
  for (const line of setCookies) {
    const pair = line.split(";")[0];
    const at = pair.indexOf("=");
    if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  ctx.jar.set(host, cookies);
}

const cookieHeader = (ctx: Ctx, host: string): string | undefined => {
  const cookies = ctx.jar.get(host);
  return cookies && cookies.size ? [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") : undefined;
};

type Hop = { res: Response; url: URL } | { fail: "login" | "no" };

/** GET with redirects followed by hand: each address is vetted and cookies are carried along. */
async function follow(start: string, ctx: Ctx, accept = "*/*"): Promise<Hop> {
  let current = start;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const url = parseShareLink(current);
    if (!url) {
      let host = "";
      try {
        host = new URL(current).hostname.toLowerCase();
      } catch {
        /* not a URL */
      }
      ctx.trail.push(`  → ${host || "an invalid address"} (not followed)`);
      if (LOGIN_HOSTS.has(host)) {
        ctx.sawLogin = true;
        return { fail: "login" };
      }
      return { fail: "no" };
    }
    if (Date.now() > ctx.deadline) {
      ctx.trail.push("  time limit reached");
      return { fail: "no" };
    }
    const host = url.hostname.toLowerCase();
    const headers: Record<string, string> = { "User-Agent": USER_AGENT, Accept: accept, "Accept-Language": "en" };
    const cookie = cookieHeader(ctx, host);
    if (cookie) headers.Cookie = cookie;
    let res: Response;
    try {
      res = await ctx.fetchImpl(url.href, { redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS), headers });
    } catch (e) {
      ctx.trail.push(`GET ${shown(url)} → failed (${e instanceof Error ? e.name : "error"})`);
      return { fail: "no" };
    }
    remember(ctx, host, res);
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    ctx.trail.push(`GET ${shown(url)} → ${res.status}${type ? ` ${type}` : ""}`);
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) return { fail: "no" };
      try {
        current = new URL(next, url).href;
      } catch {
        return { fail: "no" };
      }
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      ctx.sawLogin = true;
      return { fail: "login" };
    }
    if (!res.ok) return { fail: "no" };
    return { res, url };
  }
  ctx.trail.push("  too many redirects");
  return { fail: "no" };
}

async function readCapped(res: Response, max: number): Promise<Uint8Array | "too-big"> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) return "too-big";
  const reader = res.body?.getReader();
  if (!reader) {
    const all = new Uint8Array(await res.arrayBuffer());
    return all.length > max ? "too-big" : all;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return "too-big";
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return all;
}

/** The start of a (text) response; the rest is thrown away. */
async function peek(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return (await res.text()).slice(0, max);
  const decoder = new TextDecoder();
  let text = "";
  while (text.length < max) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return text.slice(0, max);
}

function filenameOf(res: Response, fallbackUrl: string): string {
  const disposition = res.headers.get("content-disposition") ?? "";
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(disposition);
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
  let name = "";
  try {
    name = decodeURIComponent((star?.[1] ?? plain?.[1] ?? "").trim());
  } catch {
    name = (plain?.[1] ?? "").trim();
  }
  if (!name) {
    try {
      name = decodeURIComponent(new URL(fallbackUrl).pathname.split("/").pop() ?? "");
    } catch {
      /* fall through */
    }
  }
  name = name.replace(/[\\/:*?"<>|]+/g, "_").trim();
  return /\.xlsx$/i.test(name) ? name : "workbook.xlsx";
}

type Found = { ok: true; bytes: Uint8Array; filename: string };

/** Follow `start`; success only if what arrives is an .xlsx (a zip). */
async function tryFile(start: string, ctx: Ctx): Promise<Found | null> {
  const hop = await follow(start, ctx);
  if ("fail" in hop) return null;
  const bytes = await readCapped(hop.res, MAX_BYTES);
  if (bytes === "too-big") {
    ctx.sawBig = true;
    ctx.trail.push("  larger than 20 MB");
    return null;
  }
  if (isZip(bytes)) {
    ctx.trail.push(`  got a workbook (${bytes.length} bytes)`);
    return { ok: true, bytes, filename: filenameOf(hop.res, hop.url.href) };
  }
  ctx.trail.push(`  that was not a workbook (${(hop.res.headers.get("content-type") ?? "no type").split(";")[0]}, ${bytes.length} bytes)`);
  return null;
}

/** Ask the sharing API for the file's ready-made, pre-authorised download address, then fetch that. */
async function tryApiDownloadUrl(link: URL, ctx: Ctx): Promise<Found | null> {
  const hop = await follow(sharesApi(link, "driveitem"), ctx, "application/json");
  if ("fail" in hop) return null;
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(await peek(hop.res, PAGE_PEEK)) as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  const url = json && (json["@content.downloadUrl"] ?? json["@microsoft.graph.downloadUrl"]);
  if (typeof url !== "string") {
    ctx.trail.push("  no download address in the answer");
    return null;
  }
  return tryFile(url, ctx);
}

/** Open the link as a browser would, then rebuild the direct download address from the viewer page's address. */
async function tryViewer(link: URL, ctx: Ctx): Promise<Found | null> {
  const hop = await follow(link.href, ctx);
  if ("fail" in hop) return null;
  await hop.res.body?.cancel().catch(() => undefined);
  const doc = hop.url.searchParams.get("sourcedoc") ?? hop.url.searchParams.get("UniqueId");
  const at = hop.url.pathname.toLowerCase().indexOf("/_layouts/");
  if (!doc || at < 0) {
    ctx.trail.push("  no document id in the viewer's address");
    return null;
  }
  const id = doc.replace(/[{}]/g, "");
  return tryFile(`${hop.url.origin}${hop.url.pathname.slice(0, at)}/_layouts/15/download.aspx?UniqueId=${encodeURIComponent(id)}`, ctx);
}

export async function downloadWorkbook(raw: string, fetchImpl: typeof fetch = fetch): Promise<Download> {
  if (!raw.trim()) return { ok: false, status: 400, error: "Paste the workbook's share link first." };
  const link = parseShareLink(raw);
  if (!link)
    return {
      ok: false,
      status: 400,
      error: "That doesn't look like an https OneDrive or SharePoint share link (1drv.ms, onedrive.live.com or *.sharepoint.com).",
    };

  const ctx: Ctx = { fetchImpl, jar: new Map(), trail: [], deadline: Date.now() + TOTAL_MS, sawLogin: false, sawBig: false };
  const routes: Array<() => Promise<Found | null>> = [
    () => tryFile(withDownload(link).href, ctx),
    () => tryApiDownloadUrl(link, ctx),
    () => tryFile(sharesApi(link, "driveitem/content"), ctx),
    () => tryViewer(link, ctx),
    () => tryFile(link.href, ctx),
  ];
  for (const route of routes) {
    const found = await route();
    if (found) return found;
    if (ctx.sawBig) return { ok: false, status: 413, error: "That workbook is larger than 20 MB.", detail: ctx.trail };
    if (Date.now() > ctx.deadline) break;
  }
  const detail = ctx.trail.slice(-24);
  return ctx.sawLogin
    ? {
        ok: false,
        status: 422,
        error:
          "That link needs a Microsoft sign-in, so it can't be downloaded here. In OneDrive/SharePoint, share it as “Anyone with the link can view” (check by opening it in a private window), or download the file and choose it instead.",
        detail,
      }
    : {
        ok: false,
        status: 422,
        error:
          "Couldn't download an Excel workbook from that link. Check that it points to an .xlsx file shared with “Anyone with the link”, or download it and choose the file instead.",
        detail,
      };
}
