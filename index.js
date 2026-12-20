import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SEND_TIMEOUT_MS = 10_000;
const MAX_DETAIL_LENGTH = 500;

/**
 * Lee las opciones del plugin. Claude Code exporta cada `userConfig` como
 * CLAUDE_PLUGIN_OPTION_<CLAVE>.
 */
export function loadOptions(env = process.env) {
  const read = (key) => env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`]?.trim() || undefined;
  const priority = (key, fallback) => {
    const value = Number(read(key));
    return Number.isInteger(value) && value >= 1 && value <= 5 ? value : fallback;
  };
  const token = read("auth_token");

  return {
    url: read("url") ?? "https://ntfy.sh",
    topic: read("topic"),
    authHeader: read("auth_header") ?? (token ? `Bearer ${token}` : undefined),
    priorityPermission: priority("priority_permission", 4),
    priorityDone: priority("priority_done", 3),
    debug: read("debug") === "true",
    logEnabled: read("log_enabled") !== "false",
    logFile: read("log_file") ?? path.join(
      env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), ".cache", "claude-code"),
      "ntfy-claude-code.log",
    ),
  };
}

function writeLog(options, level, msg, extra) {
  if (!options.logEnabled) return;
  try {
    fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
    fs.appendFileSync(
      options.logFile,
      JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(extra ? { extra } : {}) }) + "\n",
    );
  } catch {
    // best-effort: un fallo de escritura no debe impedir el envio
  }
}

function encodeTitle(title) {
  return /[^\x00-\x7F]/.test(title)
    ? `=?UTF-8?B?${Buffer.from(title, "utf8").toString("base64")}?=`
    : title;
}

function truncate(text) {
  const chars = Array.from(String(text));
  return chars.length > MAX_DETAIL_LENGTH
    ? `${chars.slice(0, MAX_DETAIL_LENGTH).join("")}…`
    : chars.join("");
}

const joinLines = (lines) => lines.filter(Boolean).join("\n");

/**
 * Extrae titulo, modelo y subagentes del ultimo turno a partir del transcript.
 * El formato del transcript es interno de Claude Code: todo lo que falte se omite.
 */
export function readTranscript(file) {
  let customTitle;
  let aiTitle;
  let model;
  let subagents = new Set();

  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return { subagents: [] };
  }

  for (const line of content.split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // linea vacia o a medio escribir
    }
    if (!entry || entry.isSidechain) continue;

    if (entry.type === "custom-title") customTitle = entry.customTitle || undefined;
    if (entry.type === "ai-title") aiTitle = entry.aiTitle || aiTitle;

    const blocks = entry.message?.content;
    if (entry.type === "user" && !entry.isMeta) {
      const text = typeof blocks === "string" ? blocks : blocks?.find?.((b) => b.type === "text")?.text;
      const isToolResult = Array.isArray(blocks) && blocks.some((b) => b.type === "tool_result");
      // El aviso de un subagente en segundo plano continua la misma tarea.
      if (!isToolResult && !text?.trimStart().startsWith("<task-notification>")) subagents = new Set();
    }
    if (entry.type === "assistant") {
      if (entry.message?.model && entry.message.model !== "<synthetic>") model = entry.message.model;
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block.type === "tool_use" && (block.name === "Agent" || block.name === "Task")) {
            subagents.add(block.input?.subagent_type || "general-purpose");
          }
        }
      }
    }
  }

  return { title: customTitle ?? aiTitle, model, subagents: [...subagents] };
}

function sessionLabel(input, transcript) {
  return (
    input.session_title ||
    transcript.title ||
    (input.cwd && path.basename(input.cwd)) ||
    input.session_id ||
    "desconocida"
  );
}

function describeTool(tool, toolInput = {}) {
  if (tool === "AskUserQuestion" && Array.isArray(toolInput.questions)) {
    return toolInput.questions.map((q) => q.question).join("\n");
  }
  if (tool === "ExitPlanMode") return "Plan listo para revisar";

  const target =
    toolInput.command ??
    toolInput.file_path ??
    toolInput.notebook_path ??
    toolInput.path ??
    toolInput.url ??
    toolInput.query ??
    toolInput.pattern;
  return joinLines([toolInput.description, target]) || "Se requiere confirmación";
}

// Un agente en segundo plano volvera a despertar a Claude: la tarea aun no ha terminado.
// Los comandos de shell no cuentan, porque un servidor de desarrollo puede no acabar nunca.
function hasPendingAgents(input) {
  return (input.background_tasks ?? []).some(
    (task) =>
      (task.agent_type || /agent|workflow/i.test(task.type ?? "")) &&
      (!task.status || /running|pending/i.test(task.status)),
  );
}

/**
 * Convierte un evento de hook en una notificacion, o null si no procede avisar.
 */
export function buildNotification(input, options) {
  const event = input.hook_event_name;

  if (event === "PermissionRequest" || event === "Elicitation") {
    const transcript = readTranscript(input.transcript_path);
    const isPermission = event === "PermissionRequest";
    return {
      title: "[claude-code] Confirmación requerida",
      message: joinLines([
        `Sesión: ${sessionLabel(input, transcript)}`,
        input.agent_type && `Agente: ${input.agent_type}`,
        isPermission ? `Tool: ${input.tool_name ?? "unknown"}` : `MCP: ${input.mcp_server_name ?? "unknown"}`,
        truncate(
          isPermission
            ? describeTool(input.tool_name, input.tool_input)
            : input.message || "Se requiere información",
        ),
      ]),
      priority: options.priorityPermission,
    };
  }

  if (event === "Stop" || event === "StopFailure") {
    const failed = event === "StopFailure";
    if (input.agent_id || (!failed && hasPendingAgents(input))) return null;

    const transcript = readTranscript(input.transcript_path);
    const effort = input.effort?.level ?? input.effort;
    const error = [input.error ?? "unknown", input.error_details].filter(Boolean).join(" - ");
    return {
      title: failed ? "[claude-code] Tarea detenida por error" : "[claude-code] Tarea finalizada",
      message: joinLines([
        `Sesión: ${sessionLabel(input, transcript)}`,
        input.agent_type && `Agente: ${input.agent_type}`,
        transcript.model && `Modelo: ${transcript.model}${typeof effort === "string" ? ` (${effort})` : ""}`,
        transcript.subagents.length > 0 && `Subagentes: ${transcript.subagents.join(", ")}`,
        failed && `Error: ${truncate(error)}`,
      ]),
      priority: options.priorityDone,
    };
  }

  return null;
}

async function sendNtfy(options, { title, message, priority }) {
  const url = `${options.url.replace(/\/+$/, "")}/${encodeURIComponent(options.topic)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      Title: encodeTitle(title),
      Priority: String(priority),
      ...(options.authHeader ? { Authorization: options.authHeader } : {}),
    },
    body: message,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`ntfy request failed: HTTP ${response.status} ${response.statusText}`.trim());
  }
  return url;
}

/**
 * Procesa un evento de hook. Devuelve true si la notificacion se ha enviado.
 */
export async function handleEvent(input, options = loadOptions()) {
  const event = input.hook_event_name;
  if (options.debug) {
    writeLog(options, "debug", "event.received", {
      event,
      sessionID: input.session_id,
      tool: input.tool_name,
      backgroundTasks: input.background_tasks?.map(({ type, status }) => ({ type, status })),
    });
  }

  if (!options.topic) {
    writeLog(options, "warn", "topic sin configurar, no se envia nada", { event });
    return false;
  }

  const notification = buildNotification(input, options);
  if (!notification) return false;

  try {
    const url = await sendNtfy(options, notification);
    writeLog(options, "info", "ntfy.enviado", {
      event,
      url,
      title: notification.title,
      priority: notification.priority,
    });
    return true;
  } catch (error) {
    const message = [error.message, error.cause?.message].filter(Boolean).join(": ");
    writeLog(options, "error", "envio fallido", { event, message });
    console.error("[ntfy-claude-code] error al enviar notificacion:", message);
    return false;
  }
}
