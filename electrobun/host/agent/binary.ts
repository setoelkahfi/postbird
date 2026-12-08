import * as fs from "fs";
import * as path from "path";

/** The bundled sidecar, or the cargo output when running from a checkout. */
export function findAgentBinary(): string | null {
  const name = process.platform === "win32" ? "postbird-agent.exe" : "postbird-agent";
  // Bundled at Resources/app/agent/; the host's own code is in Resources/app/bun/.
  const candidates = [
    process.env.POSTBIRD_AGENT_BIN,
    path.resolve(__dirname, "..", "agent", name),
    path.resolve(process.cwd(), "..", "Resources", "app", "agent", name),
    path.resolve(process.cwd(), "agent", "dist", name),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}
