import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildNotification, loadOptions, readTranscript, readUsageLimit } from "../index.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));

let dir;
let server;
let baseUrl;
let status;
let rejectScheduled;
let requests;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntfy-claude-code-"));
  server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(rejectScheduled && req.headers.at ? 400 : status).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/`;
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  status = 200;
  rejectScheduled = false;
  requests = [];
});

/** Ejecuta el hook como lo hace Claude Code: proceso aparte, JSON por stdin y opciones por entorno. */
function runHook(input, options = {}, dataDir = path.join(dir, "data")) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("CLAUDE_PLUGIN_")),
  );
  env.CLAUDE_PLUGIN_DATA = dataDir;
  for (const [key, value] of Object.entries({ url: baseUrl, topic: "topic", log_enabled: false, ...options })) {
    env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] = String(value);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "hooks", "notify.js")], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

function transcript(name, entries) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

const assistant = (model, content = [], extra = {}) => ({
  type: "assistant",
  message: { model, content },
  ...extra,
});
const user = (content) => ({ type: "user", message: { content } });
const useAgent = (type) => ({ type: "tool_use", name: "Agent", input: { subagent_type: type } });
const defaults = loadOptions({ CLAUDE_PLUGIN_OPTION_TOPIC: "topic" });
const stop = (extra) => ({ hook_event_name: "Stop", session_id: "abc", ...extra });

test("envía el fin de tarea con URL, cabeceras y formato correctos", async () => {
  const file = transcript("stop.jsonl", [
    { type: "ai-title", aiTitle: "Mi sesión" },
    user("hola"),
    assistant("claude-opus-5-5"),
  ]);
  const result = await runHook(stop({ transcript_path: file, effort: { level: "high" } }), {
    topic: "mi topic",
    auth_token: "tk_123",
    priority_done: 5,
  });

  assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/mi%20topic");
  assert.equal(request.headers.authorization, "Bearer tk_123");
  assert.equal(request.headers.priority, "5");
  assert.equal(request.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(request.headers.title, "[claude-code] Tarea finalizada");
  assert.equal(request.body, "Sesión: Mi sesión\nModelo: claude-opus-5-5 (high)");
});

test("envía la confirmación con título MIME y detalle de la herramienta", async () => {
  await runHook({
    hook_event_name: "PermissionRequest",
    cwd: path.join(dir, "mi-proyecto"),
    tool_name: "Bash",
    tool_input: { command: "rm -rf node_modules", description: "Borrar dependencias" },
  });

  const [request] = requests;
  const encoded = request.headers.title.match(/^=\?UTF-8\?B\?(.+)\?=$/)[1];
  assert.equal(Buffer.from(encoded, "base64").toString(), "[claude-code] Confirmación requerida");
  assert.equal(request.headers.priority, "4");
  assert.equal(
    request.body,
    "Sesión: mi-proyecto\nTool: Bash\nBorrar dependencias\nrm -rf node_modules",
  );
});

test("los fallos de ntfy se registran sin romper la sesión", async () => {
  status = 401;
  const logFile = path.join(dir, "logs", "error.log");
  const result = await runHook(stop(), { log_enabled: true, log_file: logFile });

  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /401/);
  const entry = JSON.parse(fs.readFileSync(logFile, "utf8").trim());
  assert.equal(entry.msg, "envio fallido");
  assert.match(entry.extra.message, /401/);
});

test("una entrada que no es JSON no rompe la sesión", async () => {
  const result = await runHook("no es json");
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(requests.length, 0);
});

test("sin topic no envía nada y lo registra", async () => {
  const logFile = path.join(dir, "topic.log");
  await runHook(stop(), { topic: " ", log_enabled: true, log_file: logFile });
  assert.equal(requests.length, 0);
  assert.match(fs.readFileSync(logFile, "utf8"), /topic sin configurar/);
});

test("debug registra el evento y el log nunca contiene el token", async () => {
  const logFile = path.join(dir, "debug.log");
  await runHook(stop(), { debug: true, log_enabled: true, log_file: logFile, auth_token: "tk_secreto" });
  const content = fs.readFileSync(logFile, "utf8");
  assert.deepEqual(
    content.trim().split("\n").map((line) => JSON.parse(line).msg),
    ["event.received", "ntfy.enviado"],
  );
  assert.doesNotMatch(content, /tk_secreto/);
});

test("loadOptions aplica valores por defecto y prioridades válidas", () => {
  const options = loadOptions({
    CLAUDE_PLUGIN_OPTION_PRIORITY_DONE: "9",
    CLAUDE_PLUGIN_OPTION_AUTH_TOKEN: "tk",
    CLAUDE_PLUGIN_OPTION_AUTH_HEADER: "Basic abc",
    CLAUDE_PLUGIN_DATA: dir,
  });
  assert.equal(options.url, "https://ntfy.sh");
  assert.equal(options.topic, undefined);
  assert.equal(options.priorityDone, 3);
  assert.equal(options.authHeader, "Basic abc");
  assert.equal(options.logFile, path.join(dir, "ntfy-claude-code.log"));
});

test("readTranscript prioriza el título manual e ignora cadenas laterales y modelos sintéticos", () => {
  const file = transcript("title.jsonl", [
    { type: "custom-title", customTitle: "Manual" },
    { type: "ai-title", aiTitle: "Automático" },
    assistant("claude-opus-5-5"),
    assistant("claude-haiku-5-5", [], { isSidechain: true }),
    assistant("<synthetic>"),
  ]);
  fs.appendFileSync(file, '{"type":"assi');
  assert.deepEqual(readTranscript(file), { title: "Manual", model: "claude-opus-5-5", subagents: [] });
});

test("solo lista los subagentes de la última tarea", () => {
  const file = transcript("agents.jsonl", [
    user("primera"),
    assistant("m", [useAgent("Plan")]),
    user("segunda"),
    assistant("m", [useAgent("Explore")]),
    user([{ type: "tool_result", content: "ok" }]),
    user("<task-notification>fin</task-notification>"),
    assistant("m", [useAgent("Explore"), useAgent("web-fetch")]),
  ]);
  const { message } = buildNotification(stop({ transcript_path: file }), defaults);
  assert.equal(message, "Sesión: abc\nModelo: m\nSubagentes: Explore, web-fetch");
});

test("no avisa mientras queden agentes en segundo plano, pero sí con comandos de shell", () => {
  const withTask = (task) => buildNotification(stop({ background_tasks: [task] }), defaults);
  assert.equal(withTask({ type: "subagent", status: "running", agent_type: "Explore" }), null);
  assert.ok(withTask({ type: "subagent", status: "completed", agent_type: "Explore" }));
  assert.ok(withTask({ type: "shell", status: "running", command: "npm run dev" }));
});

test("StopFailure avisa con el motivo del error", () => {
  const { title, message } = buildNotification(
    { hook_event_name: "StopFailure", session_id: "abc", error: "rate_limit", error_details: "429" },
    defaults,
  );
  assert.equal(title, "[claude-code] Tarea detenida por error");
  assert.equal(message, "Sesión: abc\nError: rate_limit - 429");
});

const limitEntry = (resetsAt, rateLimitType = "five_hour") => ({
  type: "assistant",
  apiError: "usage_limit_reached",
  apiErrorParams: { rate_limit_info: { resetsAt, rateLimitType } },
  message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your 5-hour limit" }] },
});
const limitStop = (transcript_path, extra) => ({
  hook_event_name: "StopFailure",
  session_id: "abc",
  error: "rate_limit",
  transcript_path,
  ...extra,
});
const decodeTitle = ({ headers }) =>
  Buffer.from(headers.title.match(/^=\?UTF-8\?B\?(.+)\?=$/)[1], "base64").toString();
const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;
const notice = (type) => ({ hook_event_name: "Notification", session_id: "abc", notification_type: type });

test("al alcanzar el límite avisa y programa el reset una sola vez para todas las sesiones", async () => {
  const resetsAt = inOneHour();
  const file = transcript("limit.jsonl", [assistant("m"), limitEntry(resetsAt)]);
  const data = path.join(dir, "data-ok");
  await runHook(limitStop(file), {}, data);
  await runHook(limitStop(file, { session_id: "otra" }), {}, data);

  const scheduled = requests.filter((r) => r.headers.at);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].headers.at, String(resetsAt));
  assert.equal(decodeTitle(scheduled[0]), "[claude-code] Límite restablecido");
  assert.equal(scheduled[0].body, "Límite de 5 horas: ya puedes volver a usar Claude");

  const immediate = requests.filter((r) => !r.headers.at);
  assert.equal(immediate.length, 2);
  assert.equal(decodeTitle(immediate[0]), "[claude-code] Límite de uso alcanzado");
  assert.match(immediate[0].body, /^Sesión: abc\nLímite de 5 horas, se restablece .*\d{1,2}:\d{2}$/);

  // El aviso programado ya cubre la reanudacion automatica.
  await runHook(notice("quota_auto_resume_fired"), {}, data);
  assert.equal(requests.length, 3);
});

test("si ntfy rechaza el aviso programado lo indica y permite reintentarlo", async () => {
  const file = transcript("weekly.jsonl", [limitEntry(inOneHour(), "seven_day")]);
  const data = path.join(dir, "data-fail");
  rejectScheduled = true;
  await runHook(limitStop(file), {}, data);
  assert.match(requests.at(-1).body, /Límite semanal, .*\nNo se ha podido programar el aviso de reset$/);

  requests = [];
  await runHook(notice("quota_auto_resume_fired"), {}, data);
  assert.equal(requests.length, 1, "la reanudacion avisa como respaldo");

  requests = [];
  rejectScheduled = false;
  await runHook(limitStop(file), {}, data);
  assert.equal(requests.filter((r) => r.headers.at).length, 1);
});

test("espera a que el límite aparezca en el transcript", async () => {
  const file = transcript("late.jsonl", [assistant("m")]);
  const running = runHook(limitStop(file), {}, path.join(dir, "data-late"));
  setTimeout(() => fs.appendFileSync(file, JSON.stringify(limitEntry(inOneHour())) + "\n"), 600);
  await running;
  assert.equal(requests.length, 2);
});

test("notify_limits: false desactiva los avisos de límite", async () => {
  const file = transcript("off.jsonl", [limitEntry(inOneHour())]);
  const data = path.join(dir, "data-off");
  await runHook(limitStop(file), { notify_limits: false }, data);
  await runHook(notice("quota_auto_resume_stale"), { notify_limits: false }, data);
  assert.equal(requests.length, 0);
});

test("readUsageLimit ignora límites anteriores y horas pasadas", () => {
  const old = transcript("old.jsonl", [limitEntry(inOneHour()), assistant("m")]);
  assert.equal(readUsageLimit(old), null);
  const past = transcript("past.jsonl", [limitEntry(1000)]);
  assert.equal(readUsageLimit(past).resetsAt, undefined);
});

test("los avisos que requieren al usuario usan la prioridad de confirmación", () => {
  const stale = buildNotification(notice("quota_auto_resume_stale"), defaults);
  assert.equal(stale.priority, 4);
  assert.match(stale.message, /Pulsa Enter/);
  assert.equal(buildNotification(notice("quota_auto_resume_disabled"), defaults).priority, 4);
  assert.equal(buildNotification(notice("idle_prompt"), defaults), null);
});

test("muestra las preguntas, los planes y las solicitudes MCP", () => {
  const permission = (tool_name, tool_input) =>
    buildNotification({ hook_event_name: "PermissionRequest", session_id: "abc", tool_name, tool_input }, defaults).message;
  assert.match(permission("AskUserQuestion", { questions: [{ question: "¿A o B?" }] }), /¿A o B\?$/);
  assert.match(permission("ExitPlanMode", { plan: "..." }), /Plan listo para revisar$/);
  assert.match(permission("mcp__x__y"), /Se requiere confirmación$/);
  assert.equal(
    buildNotification(
      { hook_event_name: "Elicitation", session_id: "abc", mcp_server_name: "srv", message: "Usuario" },
      defaults,
    ).message,
    "Sesión: abc\nMCP: srv\nUsuario",
  );
});

test("recorta los detalles largos", () => {
  const { message } = buildNotification(
    { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "x".repeat(9000) } },
    defaults,
  );
  assert.ok(message.length < 600);
  assert.ok(message.endsWith("…"));
});

test("ignora eventos no contemplados", () => {
  assert.equal(buildNotification({ hook_event_name: "SubagentStop" }, defaults), null);
});

test("los manifiestos son coherentes entre sí", () => {
  const manifest = readJson(".claude-plugin/plugin.json");
  assert.equal(manifest.version, readJson("package.json").version);
  assert.equal(readJson(".claude-plugin/marketplace.json").plugins[0].name, manifest.name);
  assert.deepEqual(Object.keys(readJson("hooks/hooks.json").hooks), [
    "PermissionRequest",
    "Elicitation",
    "Stop",
    "StopFailure",
    "Notification",
  ]);
});
