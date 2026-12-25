// Deploy index.html + cloud photo-sync API as a Cloudflare Worker with KV.
// Usage: node deploy.mjs
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const SCRIPT_NAME = "tokyo-trip-film";

const workerCode = `
const HTML = ${JSON.stringify(html)};
const SITE = ${JSON.stringify(SCRIPT_NAME)};
const TTL = 365 * 24 * 3600;
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
const sceneRe = /^[a-z0-9-]{1,40}$/;
const ownerRe = /^[a-z0-9-]{8,60}$/;
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const prefix = SITE + ":p:";
    if (path === "/api/counts" && request.method === "GET") {
      const counts = {};
      let cursor;
      do {
        const page = await env.PHOTO_KV.list({ prefix, limit: 1000, cursor });
        for (const k of page.keys) {
          const sceneId = k.name.slice(prefix.length).split(":")[0];
          counts[sceneId] = (counts[sceneId] || 0) + 1;
        }
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor);
      return json({ counts });
    }
    let m = path.match(/^\\/api\\/scene\\/([a-z0-9-]{1,40})$/);
    if (m && request.method === "GET") {
      const sceneId = m[1];
      const owner = request.headers.get("x-owner") || "";
      const page = await env.PHOTO_KV.list({ prefix: prefix + sceneId + ":", limit: 200 });
      const photos = [];
      for (const k of page.keys) {
        const raw = await env.PHOTO_KV.get(k.name);
        if (!raw) continue;
        const rec = JSON.parse(raw);
        photos.push({ id: k.name.split(":").pop(), name: rec.name, ts: rec.ts,
          data: rec.data, mine: !!owner && rec.owner === owner });
      }
      photos.sort((a, b) => a.ts - b.ts);
      return json({ photos });
    }
    if (path === "/api/photos" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      if (!sceneRe.test(body.sceneId || "") || !ownerRe.test(body.owner || ""))
        return json({ error: "invalid scene or owner" }, 400);
      if (typeof body.data !== "string" ||
          !body.data.startsWith("data:image/jpeg;base64,") ||
          body.data.length > 900000)
        return json({ error: "invalid photo" }, 400);
      const existing = await env.PHOTO_KV.list({ prefix: prefix + body.sceneId + ":", limit: 200 });
      if (existing.keys.length >= 60) return json({ error: "scene full" }, 400);
      const name = String(body.name || "旅人").trim().slice(0, 20) || "旅人";
      const ts = Date.now();
      const id = ts.toString(36) + Math.random().toString(36).slice(2, 8);
      await env.PHOTO_KV.put(prefix + body.sceneId + ":" + id,
        JSON.stringify({ name, owner: body.owner, ts, data: body.data }),
        { expirationTtl: TTL });
      return json({ id, ts });
    }
    m = path.match(/^\\/api\\/photos\\/([a-z0-9-]{1,40})\\/([a-z0-9]+)$/);
    if (m && request.method === "DELETE") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const key = prefix + m[1] + ":" + m[2];
      const raw = await env.PHOTO_KV.get(key);
      if (!raw) return json({ error: "not found" }, 404);
      if (JSON.parse(raw).owner !== body.owner) return json({ error: "not yours" }, 403);
      await env.PHOTO_KV.delete(key);
      return json({ ok: true });
    }
    if (path.startsWith("/api/")) return json({ error: "not found" }, 404);
    return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
  },
};
`;

const code = `
async () => {
  const workerCode = ${JSON.stringify(workerCode)};
  const scriptName = ${JSON.stringify(SCRIPT_NAME)};
  let kvId = null;
  const list = await cloudflare.request({ method: "GET",
    path: \`/accounts/\${accountId}/storage/kv/namespaces?per_page=100\` });
  const found = (list.result || []).find((n) => n.title === "trip-film-photos");
  if (found) kvId = found.id;
  else {
    const created = await cloudflare.request({ method: "POST",
      path: \`/accounts/\${accountId}/storage/kv/namespaces\`,
      body: { title: "trip-film-photos" } });
    kvId = created.result.id;
  }
  const metadata = { main_module: "worker.js", compatibility_date: "2026-12-01",
    bindings: [{ type: "kv_namespace", name: "PHOTO_KV", namespace_id: kvId }] };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("worker.js", new Blob([workerCode], { type: "application/javascript+module" }), "worker.js");
  const uploaded = await cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/\${scriptName}\`, body: form });
  let subdomainEnabled = null;
  try {
    const sub = await cloudflare.request({ method: "POST", path: \`/accounts/\${accountId}/workers/scripts/\${scriptName}/subdomain\`, body: { enabled: true } });
    subdomainEnabled = sub.result;
  } catch (e) { subdomainEnabled = { error: String(e && e.message || e) }; }
  let accountSubdomain = null;
  try {
    const acct = await cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/subdomain\` });
    accountSubdomain = acct.result && acct.result.subdomain;
  } catch (e) { accountSubdomain = null; }
  return { script: uploaded.result && uploaded.result.id, kvId, subdomainEnabled,
    url: accountSubdomain ? \`https://\${scriptName}.\${accountSubdomain}.workers.dev\` : null };
}
`;

const res = spawnSync("/opt/hatch/bin/cloudflare",
  ["execute", "--arguments-json", JSON.stringify({ code })],
  { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
process.stdout.write(res.stdout || "");
process.stderr.write(res.stderr || "");
process.exit(res.status ?? 1);
