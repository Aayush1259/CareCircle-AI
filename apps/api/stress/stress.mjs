/**
 * Many people at once, big files and attacks, against a private copy of the server.
 *
 *   npm run stress --workspace @carecircle/api
 *
 * It starts its own server on this computer in demo mode, with every outside service switched
 * off, so it can never reach the real database, the AI service or anybody's inbox.
 * Every load and save waits up to 10 ms, as a database would, so that requests really overlap.
 * The numbers describe one computer in demo mode, not the live site or Supabase.
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const PEOPLE = Number(process.env.STRESS_PEOPLE ?? 50);
const ROUNDS = Number(process.env.STRESS_ROUNDS ?? 20);
const PORT = 4111;
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
};
const p95 = (times) => Math.round([...times].sort((a, b) => a - b)[Math.floor(times.length * 0.95)] ?? 0);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function startServer(extra = {}) {
  const off = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_KEY", "OPENAI_API_KEY", "SMTP_HOST", "SMTP_USER", "SMTP_PASS"];
  const child = spawn(process.execPath, ["--import", "tsx", "--import", "./stress/slow-saves.mjs", "src/index.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, ...Object.fromEntries(off.map((name) => [name, ""])), PORT: String(PORT), JWT_SECRET: "stress-only", NODE_ENV: "production", ...extra },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (part) => { log = (log + part).slice(-4000); });
  for (let i = 0; i < 100; i += 1) {
    await sleep(150);
    const health = await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => null);
    if (!health) continue;
    if (health.db !== "demo" || Object.values(health.features).some(Boolean)) {
      child.kill();
      throw new Error("The server is not in demo mode. Stopping before anything is sent.");
    }
    return { child, stop: () => new Promise((done) => { child.once("exit", done); child.kill(); }), alive: () => child.exitCode === null, log: () => log };
  }
  child.kill();
  throw new Error(`The server did not start. ${log}`);
}

async function call(method, path, { token, body, patient, headers = {}, raw } = {}) {
  const started = performance.now();
  try {
    const response = await fetch(BASE + path, {
      method,
      headers: {
        ...(body && !raw ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(patient ? { "X-CareCircle-Patient-Id": patient } : {}),
        ...headers,
      },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    return { status: response.status, text, ms: performance.now() - started, headers: response.headers };
  } catch (error) {
    return { status: 0, text: String(error), ms: performance.now() - started };
  }
}
const json = (reply) => { try { return JSON.parse(reply.text); } catch { return {}; } };

/** Asks a small question again and again while `work` runs, to see whether everyone else has to wait. */
async function whileWatching(work) {
  let running = true;
  const times = [];
  const watcher = (async () => {
    while (running) {
      const reply = await call("GET", "/api/health");
      times.push(reply.status === 200 ? reply.ms : 60_000);
      await sleep(20);
    }
  })();
  const value = await work();
  running = false;
  await watcher;
  return { value, slowest: Math.round(Math.max(...times)), p95: p95(times) };
}

/** A small PDF file whose text becomes very large once it is opened. */
function pdf(megabytes) {
  const line = "BT /F1 12 Tf 72 700 Td (Take one tablet in the morning with food and call the doctor) Tj ET\n";
  const stream = deflateSync(Buffer.from(line.repeat(Math.ceil((megabytes * 1024 * 1024) / line.length))));
  const parts = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const out = [Buffer.from("%PDF-1.4\n")];
  const offsets = [];
  let size = out[0].length;
  const add = (piece) => { const b = Buffer.isBuffer(piece) ? piece : Buffer.from(piece); out.push(b); size += b.length; };
  parts.forEach((part, i) => {
    offsets.push(size);
    add(`${i + 1} 0 obj\n`);
    if (part) add(part);
    else { add(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`); add(stream); add("\nendstream"); }
    add("\nendobj\n");
  });
  const start = size;
  add(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`);
  return Buffer.concat(out);
}
/** A picture that is small as a file and enormous once it is opened. */
function hugePicture(side) {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of body) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
    const size = Buffer.alloc(4), end = Buffer.alloc(4);
    size.writeUInt32BE(data.length); end.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, body, end]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head[8] = 8; // 8-bit grey
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.alloc((side + 1) * side))), chunk("IEND", Buffer.alloc(0))]);
}
const fileForm = (buffer, name, type) => {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type }), name);
  return form;
};

const login = (email, headers) => call("POST", "/api/auth/login", { body: { email, password: "Demo1234!" }, headers });

// ---------- 1. Many people at once ----------
async function manyPeople() {
  const server = await startServer({ AUTH_ATTEMPT_CAP: "100000", AI_USER_HOURLY_CAP: "100000" });
  try {
    const signups = await whileWatching(() =>
      Promise.all(Array.from({ length: PEOPLE }, (_, i) =>
        call("POST", "/api/auth/signup", { body: { name: `Person ${i}`, email: `person${i}@stress.test`, password: `Stress-pass-${i}`, role: "caregiver" } }))));
    const people = signups.value.map((reply, i) => ({ mark: `MARK-${String(i).padStart(4, "0")}-END`, token: json(reply).session?.token, patient: json(reply).session?.patient?.id }));
    check("sign-ups at once", people.every((p) => p.token) && signups.slowest < 1000, `${people.filter((p) => p.token).length} of ${PEOPLE} worked, p95 ${p95(signups.value.map((r) => r.ms))} ms, others waited at most ${signups.slowest} ms`);

    const logins = await whileWatching(() =>
      Promise.all(people.map((_, i) => call("POST", "/api/auth/login", { body: { email: `person${i}@stress.test`, password: `Stress-pass-${i}` } }))));
    check("sign-ins at once", logins.value.every((r) => r.status === 201) && logins.slowest < 1000, `${logins.value.filter((r) => r.status === 201).length} of ${PEOPLE} worked, p95 ${p95(logins.value.map((r) => r.ms))} ms, others waited at most ${logins.slowest} ms`);

    let foreign = 0, failed = 0, requests = 0;
    const times = [];
    const started = performance.now();
    await Promise.all(people.map(async (person) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const replies = await Promise.all([
          call("POST", "/api/tasks", { token: person.token, patient: person.patient, body: { title: `${person.mark} task ${round}`, dueDate: "2027-01-01" } }),
          call("POST", "/api/journal", { token: person.token, patient: person.patient, body: { date: "2027-01-01", entryTitle: person.mark, entryBody: `${person.mark} note ${round}` } }),
          call("GET", "/api/bootstrap", { token: person.token, patient: person.patient }),
          call("GET", "/api/tasks", { token: person.token, patient: person.patient }),
        ]);
        for (const reply of replies) {
          requests += 1;
          times.push(reply.ms);
          if (reply.status !== 200 && reply.status !== 201) failed += 1;
          for (const [mark] of reply.text.matchAll(/MARK-\d{4}-END/g)) if (mark !== person.mark) { foreign += 1; break; }
          for (const [, n] of reply.text.matchAll(/person(\d+)@stress\.test/g)) if (Number(n) !== people.indexOf(person)) { foreign += 1; break; }
        }
      }
    }));
    const seconds = (performance.now() - started) / 1000;
    check("nobody sees another patient's data", foreign === 0, `${foreign} of ${requests} replies held someone else's data`);
    check("mixed reading and writing", failed === 0 && p95(times) < 1000, `${failed} of ${requests} failed, ${Math.round(requests / seconds)} requests a second, p95 ${p95(times)} ms`);

    let lost = 0;
    for (const person of people) {
      const { data } = json(await call("GET", "/api/bootstrap", { token: person.token, patient: person.patient }));
      const count = (list) => (list ?? []).filter((item) => JSON.stringify(item).includes(person.mark)).length;
      lost += 2 * ROUNDS - count(data?.tasks) - count(data?.careJournal ?? data?.journal ?? data?.journalEntries);
    }
    check("every saved item is still there", lost === 0, `${lost} of ${2 * ROUNDS * PEOPLE} missing`);
  } finally { await server.stop(); }
}

// ---------- 2. Large and broken files ----------
async function files() {
  const server = await startServer({ AUTH_ATTEMPT_CAP: "100000", AI_USER_HOURLY_CAP: "100000" });
  try {
    const { token, patient } = json(await login("demo@carecircle.ai")).session;
    const send = (buffer, name, type) => call("POST", "/api/documents/upload", { token, patient: patient.id, raw: fileForm(buffer, name, type) });
    const settle = async (limit = 60_000) => {
      const end = performance.now() + limit;
      while (performance.now() < end) {
        const { data } = json(await call("GET", "/api/bootstrap", { token, patient: patient.id }));
        if (data && !data.documents.some((d) => ["queued", "processing"].includes(d.processingStatus))) return data.documents;
        await sleep(200);
      }
      return null;
    };
    const big = pdf(8);
    const heavy = await whileWatching(async () => {
      const replies = await Promise.all(Array.from({ length: 5 }, (_, i) => send(big, `big${i}.pdf`, "application/pdf")));
      return { replies, documents: await settle() };
    });
    check("five heavy PDFs at once do not hold up everyone else", server.alive() && heavy.slowest < 1000, `each file is ${Math.round(big.length / 1024)} KB, uploads ${heavy.value.replies.map((r) => r.status).join(" ")}, others waited up to ${heavy.slowest} ms, finished: ${Boolean(heavy.value.documents)}`);

    const broken = await send(Buffer.from("%PDF-1.4 this is not really a pdf"), "broken.pdf", "application/pdf");
    const pngStart = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const brokenPicture = await send(Buffer.concat([pngStart, Buffer.alloc(500, 7)]), "broken.png", "image/png");
    const documents = await settle(20_000);
    check("broken files do not stop the server", server.alive() && Boolean(documents), `pdf ${broken.status}, picture ${brokenPicture.status}, server running: ${server.alive()}`);
    if (!server.alive()) { console.log(server.log()); return; }
    const picture = hugePicture(16_000);
    const huge = await whileWatching(async () => ({ reply: await send(picture, "huge.png", "image/png"), documents: await settle(30_000) }));
    check("a small picture that opens into an enormous one does not stop the server", server.alive() && Boolean(huge.value.documents), `${Math.round(picture.length / 1024)} KB file, 16,000 by 16,000 dots, answer ${huge.value.reply.status}, finished: ${Boolean(huge.value.documents)}, others waited up to ${huge.slowest} ms`);
    if (!server.alive()) { console.log(server.log()); return; }
    const page = await send(Buffer.from("<script>alert(1)</script>"), "page.html", "text/html");
    check("a file that is not a PDF or picture is refused", page.status === 400 || page.status === 415, `answer ${page.status}`);
    const large = await send(Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(21 * 1024 * 1024)]), "large.pdf", "application/pdf");
    check("a file over 20 MB is refused politely", large.status === 413 || large.status === 400, `answer ${large.status}`);
  } finally { await server.stop(); }
}

// ---------- 3. Attacks ----------
async function attacks() {
  const server = await startServer();
  try {
    const codes = [];
    for (let i = 0; i < 25; i += 1) codes.push((await call("POST", "/api/auth/login", { body: { email: "demo@carecircle.ai", password: `guess${i}` } })).status);
    check("password guessing stops after 20 tries", codes.indexOf(429) === 20, `first refusal at try ${codes.indexOf(429) + 1}`);
  } finally { await server.stop(); }

  const open = await startServer({ AUTH_ATTEMPT_CAP: "100000" });
  try {
    // On the live site one trusted proxy adds the real address at the end of this header.
    const known = await call("POST", "/api/auth/password-reset/request", { body: { email: "demo@carecircle.ai" } });
    const unknown = await call("POST", "/api/auth/password-reset/request", { body: { email: "nobody@example.com" } });
    check("password reset does not reveal who has an account", known.status === unknown.status && known.text === unknown.text, `known ${known.status}, unknown ${unknown.status}`);

    const session = json(await login("demo@carecircle.ai")).session;
    const linda = json(await login("linda@carecircle.ai")).session;
    const [head, payload, signature] = session.token.split(".");
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const sign = (h, c, key) => `${encode(h)}.${encode(c)}.${createHmac("sha256", key).update(`${encode(h)}.${encode(c)}`).digest("base64url")}`;
    const forged = {
      "no signature": `${encode({ alg: "none", typ: "JWT" })}.${payload}.`,
      "changed user": `${head}.${encode({ ...claims, viewerId: linda.viewer.id })}.${signature}`,
      "wrong key": sign({ alg: "HS256", typ: "JWT" }, claims, "guess"),
      "out of date": sign({ alg: "HS256", typ: "JWT" }, { ...claims, exp: 1 }, "stress-only"),
      "a deleted user": sign({ alg: "HS256", typ: "JWT" }, { ...claims, viewerId: "user_gone" }, "stress-only"),
    };
    const accepted = [];
    for (const [name, token] of Object.entries(forged)) if ((await call("GET", "/api/bootstrap", { token })).status !== 401) accepted.push(name);
    check("forged sign-in tokens are refused", accepted.length === 0, accepted.length ? `accepted: ${accepted.join(", ")}` : `${Object.keys(forged).length} kinds refused`);

    const other = await call("GET", "/api/bootstrap", { token: session.token, patient: linda.patient.id });
    check("another family's patient is refused", other.status === 403 || other.status === 404, `answer ${other.status}`);

    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    const odd = [
      ["broken JSON", { raw: "{bad", headers: { "Content-Type": "application/json" } }],
      ["very deep JSON", { raw: deep, headers: { "Content-Type": "application/json" } }],
      ["a list as email", { body: { email: ["demo@carecircle.ai"], password: { $ne: null } } }],
      ["nothing", { body: {} }],
    ];
    const failures = [];
    for (const [name, options] of odd) { const r = await call("POST", "/api/auth/login", options); if (r.status >= 500 || r.status === 0 || r.status < 400) failures.push(`${name} ${r.status}`); }
    for (const [name, body] of [["number as title", { title: 42, dueDate: {} }], ["prototype keys", JSON.parse('{"__proto__":{"admin":true},"title":"x","dueDate":"2027-01-01"}')]]) {
      const r = await call("POST", "/api/tasks", { token: session.token, patient: session.patient.id, body });
      if (r.status >= 500 || r.status === 0) failures.push(`${name} ${r.status}`);
    }
    check("strange input never breaks a page", failures.length === 0, failures.join(", ") || "all answered normally");

    const huge = Buffer.from(JSON.stringify({ email: "a".repeat(9 * 1024 * 1024), password: "x" }));
    const flood = await whileWatching(() => Promise.all(Array.from({ length: 20 }, () => call("POST", "/api/auth/login", { raw: huge, headers: { "Content-Type": "application/json" } }))));
    check("a visitor who is not signed in cannot send huge requests", flood.value.every((r) => r.status === 413), `answers ${[...new Set(flood.value.map((r) => r.status))].join(" ")}, others waited up to ${flood.slowest} ms`);
    check("the server is still running", open.alive() && (await call("GET", "/api/health")).status === 200, "after every attack");
  } finally { await open.stop(); }
}

// ---------- 4. Typed text that tries to act as code ----------
async function injection() {
  const server = await startServer({ AUTH_ATTEMPT_CAP: "100000", AI_USER_HOURLY_CAP: "100000" });
  try {
    const { token, patient } = json(await login("demo@carecircle.ai")).session;
    const ask = (method, path, body) => call(method, path, { token, patient: patient.id, body });

    // The app has no database in demo mode. This shows that the text never opens or changes anything.
    const queries = ["' OR '1'='1", "'; DROP TABLE users; --", "x,id.neq.0", "*", "%", "../patients", "patient_grace'--"];
    const opened = [];
    for (const text of queries) {
      const id = encodeURIComponent(text);
      const tries = [
        call("POST", "/api/auth/login", { body: { email: text, password: text } }),
        call("POST", "/api/auth/login", { body: { email: "demo@carecircle.ai", password: text } }),
        call("GET", "/api/bootstrap", { token, patient: text }),
        ask("DELETE", `/api/tasks/${id}`),
        ask("DELETE", `/api/appointments/${id}`),
        call("GET", `/api/public/emergency/${id}`),
      ];
      for (const reply of await Promise.all(tries)) if (reply.status < 400 || reply.status >= 500) opened.push(`${text} ${reply.status}`);
    }
    check("database code typed into sign-in, ids and links is only text", opened.length === 0, opened.join("; ") || `${queries.length * 6} tries refused`);

    const script = `<script>alert(1)</script><img src=x onerror=alert(1)>`;
    const saved = await ask("POST", "/api/tasks", { title: script, dueDate: "2027-01-01" });
    const list = await ask("GET", "/api/tasks");
    check("a script in a note is sent back as data, not as a page", saved.status === 201 && list.text.includes("onerror") && list.headers.get("content-type").includes("json") && list.headers.get("x-content-type-options") === "nosniff", list.headers.get("content-type"));

    const formula = '=HYPERLINK("http://evil.example","Open")';
    await ask("POST", "/api/journal", { date: "2027-01-01", entryTitle: formula, entryBody: formula });
    const csv = await ask("GET", "/api/settings/export/csv");
    check("a formula in a note stays text in the exported file", csv.status === 200 && csv.text.includes("HYPERLINK") && !/(^|,)"=/m.test(csv.text), `answer ${csv.status}`);

    const upload = await call("POST", "/api/documents/upload", { token, patient: patient.id, raw: fileForm(Buffer.from("%PDF-1.4"), "../../server/..%2f<b>.pdf", "application/pdf") });
    const url = json(upload).fileUrl ?? json(upload).document?.fileUrl ?? "";
    check("a file name cannot point to another folder", upload.status === 201 && url.startsWith("/uploads/") && url.split("/").length === 3 && !url.includes("<"), url);
    check("the server is still running", server.alive(), "after every try");
  } finally { await server.stop(); }
}

const parts = { people: manyPeople, files, attacks, injection };
const chosen = process.argv.slice(2).filter((name) => parts[name]);
for (const name of chosen.length ? chosen : Object.keys(parts)) {
  console.log(`\n${name}`);
  await parts[name]();
}
console.log(`\n${results.filter(Boolean).length} of ${results.length} checks passed`);
process.exitCode = results.every(Boolean) ? 0 : 1;
