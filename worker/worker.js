// Sits between the app and the attendance sheet, so officers don't need a Google login.
//
// Settings (Cloudflare dashboard > this Worker > Settings > Variables and Secrets):
//   SERVICE_ACCOUNT  Secret  the service account's JSON key file contents
//   SHEET_ID         Text    the attendance sheet's ID
//   OFFICERS         Text    one officer per line (or separated by ;):  code | Name | email
//   DISCORD_WEBHOOK  Secret  the Discord webhook officers post with, unless they save their own in the app

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "7200",
};
const READ_ONLY_TABS = ["main", "info"];
const APP_TABS = ["changelog", "settings", "discordposts"];
const MIN_CODE_LENGTH = 20;

class Refused extends Error {
  constructor(status, message, reason) { super(message); this.status = status; this.reason = reason; }
}
const reply = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      const officer = findOfficer(request, env);
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/me") return reply({ name: officer.name, email: officer.email, sheetId: env.SHEET_ID.trim(), webhook: (env.DISCORD_WEBHOOK || "").trim() });
      return await forward(request, url, officer, env);
    } catch (e) {
      if (e instanceof Refused) return reply({ error: { message: e.message, reason: e.reason } }, e.status);
      console.error(e);
      return reply({ error: { message: "The server isn't set up correctly. Check the Worker's logs." } }, 500);
    }
  },
};

function findOfficer(request, env) {
  const code = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
  for (const line of (env.OFFICERS || "").split(/[\n;]+/)) {
    const [c, name, email] = line.split("|").map(s => s.trim());
    if (c && c.length >= MIN_CODE_LENGTH && name && email && c === code) return { name, email };
  }
  throw new Refused(401, "This link doesn't work anymore. Ask an admin for a new one.", "BAD_KEY");
}

async function forward(request, url, officer, env) {
  const base = "/" + env.SHEET_ID.trim();
  if (!url.pathname.startsWith(base)) throw new Refused(404, "Not found.");
  const path = url.pathname.slice(base.length), method = request.method;
  let body;

  if (method === "GET") {
    if (path !== "" && path !== "/values:batchGet" && !/^\/values\/[^/]+$/.test(path)) throw new Refused(403, "Not allowed.");
    // Without a fields filter, this would return the whole spreadsheet's structure
    if (path === "") url.search = "?fields=sheets.properties.title";
  } else {
    body = await request.json().catch(() => { throw new Refused(400, "Bad request."); });
    body = await checkWrite(method, path, body, officer, env);
  }

  url.searchParams.set("quotaUser", officer.email); // count Google's per-user limits per officer
  const r = await google(env, path + url.search, method, body);
  return new Response(r.body, { status: r.status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

// Only the exact kinds of writes the app makes are let through
async function checkWrite(method, path, body, officer, env) {
  if (method === "POST" && path === ":batchUpdate") {
    const title = body?.requests?.length === 1 && body.requests[0]?.addSheet?.properties?.title;
    if (!APP_TABS.includes(title)) throw new Refused(403, "Not allowed.");
    return { requests: [{ addSheet: { properties: { title } } }] };
  }

  const m = path.match(/^\/values\/([^/]+?)(:append)?$/);
  const row = body?.values?.length === 1 && Array.isArray(body.values[0]) && body.values[0];
  if (!m || !row || (method === "POST") !== !!m[2]) throw new Refused(403, "Not allowed.");
  if (row.some(isFormula)) throw new Refused(400, "Formulas can't be saved from the app.");

  const range = decodeURIComponent(m[1]).match(/^(?:'([^']+)'|(\w+))!([A-Z]{1,2})(\d*)(?::([A-Z]{1,2})(\d*))?$/);
  if (!range) throw new Refused(403, "Not allowed.");
  const tab = (range[1] || range[2]).toLowerCase(), [, , , col, startRow, endCol, endRow] = range;
  if (READ_ONLY_TABS.includes(tab)) throw new Refused(403, `The ${tab} tab can't be changed from the app.`);

  if (!APP_TABS.includes(tab)) { // attendance: one cell, below the headers and right of the names
    const oneCell = method === "PUT" && !endCol && row.length === 1 && Number(startRow) > 4 && !["A", "B", "C"].includes(col);
    if (!oneCell || String(row[0]).length > 50) throw new Refused(403, "Not allowed.");
    return { values: [row] };
  }

  if (method === "PUT" && (!startRow || startRow !== endRow)) throw new Refused(403, "Not allowed.");
  const header = method === "PUT" && startRow === "1";
  if (tab === "changelog") {
    if (method === "PUT" && !header) throw new Refused(403, "The changelog can't be rewritten.");
    if (!header) { row[10] = officer.name.split(" ")[0]; row[11] = officer.email; }
  }
  if (tab === "discordposts" && method === "POST" && row[5]) { row[4] = officer.name; row[5] = officer.email; }
  if (tab === "settings" && !header) {
    if (method === "PUT") {
      const r = await google(env, `/values/settings!A${startRow}`, "GET");
      const owner = (await r.json()).values?.[0]?.[0] || "";
      if (owner.toLowerCase() !== officer.email.toLowerCase()) throw new Refused(403, "You can only change your own settings.");
    }
    row[0] = officer.email;
  }
  return { values: [row] };
}

const isFormula = v => typeof v === "object" ? v !== null : /^\s*(=|[+@-].*[A-Za-z]\()/.test(String(v));

// ── Google access ──

let cachedToken = null;

async function google(env, pathAndQuery, method, body) {
  return fetch(`${SHEETS}/${env.SHEET_ID.trim()}${pathAndQuery}`, {
    method,
    headers: { Authorization: "Bearer " + await accessToken(env), "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

async function accessToken(env) {
  if (cachedToken && Date.now() < cachedToken.expires) return cachedToken.value;
  const sa = JSON.parse(env.SERVICE_ACCOUNT), now = Math.floor(Date.now() / 1000);
  const b64 = data => btoa(String.fromCharCode(...new Uint8Array(data))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const part = obj => b64(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = part({ alg: "RS256", typ: "JWT" }) + "." + part({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  });
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, "")), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const jwt = unsigned + "." + b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  if (!r.ok) throw new Error("Google refused the service account: " + await r.text());
  const t = await r.json();
  cachedToken = { value: t.access_token, expires: Date.now() + (t.expires_in - 120) * 1000 };
  return cachedToken.value;
}
