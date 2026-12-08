// Builds the agent sidecar into agent/dist/, which electrobun.config.ts copies into the app.
// Not vendor/<platform>/: those are universal PostgreSQL binaries and this is built per arch.
import { chmodSync, copyFileSync, mkdirSync, rmSync } from "fs";
import { resolve } from "path";

const root = resolve(__dirname, "..");
const name = process.platform === "win32" ? "postbird-agent.exe" : "postbird-agent";

const cargo = Bun.spawnSync(["cargo", "build", "--release", "--locked", "--manifest-path", resolve(root, "agent/Cargo.toml")], {
  cwd: resolve(root, "agent"),
  stdout: "inherit",
  stderr: "inherit",
});
if (cargo.exitCode !== 0) process.exit(cargo.exitCode ?? 1);

const outDir = resolve(root, "agent/dist");
mkdirSync(outDir, { recursive: true });
const out = resolve(outDir, name);
// A copy over a running or signed Mach-O gets it killed on Apple silicon; replace the file.
rmSync(out, { force: true });
copyFileSync(resolve(root, "agent/target/release", name), out);
chmodSync(out, 0o755);
console.log(`Agent built: ${out}`);
