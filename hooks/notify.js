// Punto de entrada de los hooks: lee el evento por stdin y notifica.
// Nunca escribe en stdout ni sale con error, para no influir en la sesion de Claude Code.
import { handleEvent } from "../index.js";

try {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  await handleEvent(JSON.parse(raw));
} catch (error) {
  console.error("[ntfy-claude-code]", error?.message ?? String(error));
}
