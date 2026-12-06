// Private admin API for alterattic.in. Only someone with the ADMIN_PASSWORD can
// read or change the site content. A save writes the content into the two site
// files on GitHub in one commit; Vercel then redeploys the site automatically.
const crypto = require("crypto");

const REPO = process.env.GITHUB_REPO || "Anutani/AlterAttic";
const BRANCH = process.env.GITHUB_BRANCH || "main";
const GH = "https://api.github.com";
const FILES = ["src/index.html", "public/index.html"];
const BLOCK = /<script id="site-data" type="application\/json">\n([\s\S]*?)\n<\/script>/;
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const IG_ID = /^[A-Za-z0-9_-]{3,40}$/;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.end(JSON.stringify(body));
}

function readBody(req) {
  if (req.body !== undefined) return Promise.resolve(typeof req.body === "string" ? req.body : JSON.stringify(req.body));
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 2e6) reject(new Error("Too large")); });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

function samePassword(given, expected) {
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

async function gh(path, options) {
  const opts = options || {};
  const r = await fetch(GH + path, {
    method: opts.method || "GET",
    headers: {
      Authorization: "Bearer " + process.env.GITHUB_TOKEN,
      Accept: opts.raw ? "application/vnd.github.raw" : "application/vnd.github+json",
      "User-Agent": "alterattic-admin",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {})
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  if (!r.ok) throw new Error("GitHub returned " + r.status + " for " + path.split("?")[0] + ". Check GITHUB_TOKEN permissions.");
  return opts.raw ? r.text() : r.json();
}

const readFile = (p) => gh("/repos/" + REPO + "/contents/" + p + "?ref=" + BRANCH, { raw: true });

function parseBlock(text, name) {
  const m = text.match(BLOCK);
  if (!m) throw new Error("The site-data block is missing from " + name);
  return JSON.parse(m[1]);
}

function blockFor(data) {
  return '<script id="site-data" type="application/json">\n' +
    JSON.stringify(data, null, 1).replace(/</g, "\\u003c") + "\n</script>";
}

function clean(v, max) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

// Keeps only known fields, checks links and ids, and drops anything else.
function validate(d) {
  if (!d || typeof d !== "object") throw new Error("Missing content");
  const work = (Array.isArray(d.work) ? d.work : []).slice(0, 200).map((w) => {
    const o = {
      cat: clean(w.cat, 40) || "Long form",
      title: clean(w.title, 140),
      tag: clean(w.tag, 40),
      dur: clean(w.dur, 12)
    };
    if (!o.title) throw new Error("Every video needs a title");
    const id = clean(w.id, 11);
    const ig = clean(w.ig, 40);
    if (id) { if (!YT_ID.test(id)) throw new Error("Bad YouTube id for " + o.title); o.id = id; }
    if (ig) { if (!IG_ID.test(ig)) throw new Error("Bad Instagram id for " + o.title); o.ig = ig; }
    if (!o.id && !o.ig) throw new Error("Each video needs a YouTube or Instagram link: " + o.title);
    if (w.v === true) o.v = true;
    if (w.hidden === true) o.hidden = true;
    return o;
  });
  const quotes = (Array.isArray(d.quotes) ? d.quotes : []).slice(0, 100).map((q) => {
    const o = { quote: clean(q.quote, 1000), name: clean(q.name, 80), role: clean(q.role, 80) };
    if (!o.quote || !o.name) throw new Error("Each testimonial needs a quote and a name");
    const channel = clean(q.channel, 200);
    if (channel) { if (!/^https:\/\//.test(channel)) throw new Error("Channel link must start with https://"); o.channel = channel; }
    const thumb = clean(q.thumb, 300);
    if (thumb) {
      if (!(/^https:\/\//.test(thumb) || /^img\/[A-Za-z0-9._\/-]+$/.test(thumb))) throw new Error("Photo must be an https:// link");
      o.thumb = thumb;
    }
    if (q.hidden === true) o.hidden = true;
    return o;
  });
  return { work, quotes, sales: { visible: !!(d.sales && d.sales.visible === true) } };
}

async function loadData() {
  const text = await readFile("public/index.html");
  return parseBlock(text, "public/index.html");
}

async function saveData(data) {
  const out = {};
  for (const f of FILES) {
    const text = await readFile(f);
    if (!BLOCK.test(text)) throw new Error("The site-data block is missing from " + f);
    out[f] = text.replace(BLOCK, () => blockFor(data));
  }
  const ref = await gh("/repos/" + REPO + "/git/ref/heads/" + BRANCH);
  const head = ref.object.sha;
  const commit = await gh("/repos/" + REPO + "/git/commits/" + head);
  const tree = await gh("/repos/" + REPO + "/git/trees", {
    method: "POST",
    body: { base_tree: commit.tree.sha, tree: FILES.map((p) => ({ path: p, mode: "100644", type: "blob", content: out[p] })) }
  });
  const newCommit = await gh("/repos/" + REPO + "/git/commits", {
    method: "POST",
    body: { message: "Update site content from admin", tree: tree.sha, parents: [head] }
  });
  await gh("/repos/" + REPO + "/git/refs/heads/" + BRANCH, {
    method: "PATCH",
    body: { sha: newCommit.sha, force: false }
  });
  return newCommit.sha;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });
  if (!process.env.ADMIN_PASSWORD || !process.env.GITHUB_TOKEN) {
    return send(res, 500, { error: "Admin is not set up yet. Add ADMIN_PASSWORD and GITHUB_TOKEN in Vercel." });
  }
  let body;
  try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "Bad request" }); }
  if (typeof body.password !== "string" || !samePassword(body.password, process.env.ADMIN_PASSWORD)) {
    await new Promise((r) => setTimeout(r, 1000));
    return send(res, 401, { error: "Wrong password" });
  }
  try {
    if (body.action === "load") return send(res, 200, { data: await loadData() });
    if (body.action === "save") {
      const data = validate(body.data);
      const sha = await saveData(data);
      return send(res, 200, { ok: true, commit: sha });
    }
    return send(res, 400, { error: "Unknown action" });
  } catch (e) {
    return send(res, 400, { error: e.message || "Something went wrong" });
  }
};

module.exports.validate = validate;
module.exports.parseBlock = parseBlock;
module.exports.blockFor = blockFor;
