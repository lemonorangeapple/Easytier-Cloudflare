// Local development for the Pages entry point.
//
// `wrangler pages dev` ignores `script_name` on Durable Object bindings read
// from pages/wrangler.jsonc and fails, while the equivalent `--do` flag works.
// It has no option to skip the config file (and searches parent directories
// for one), so run it from a temporary directory outside the repository that
// only links to the Pages functions and static files.
//
// Start the Worker that hosts the Durable Object first: `npm run dev`.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "easytier-pages-dev-"));
symlinkSync(join(root, "pages", "functions"), join(dir, "functions"), "dir");
symlinkSync(join(root, "pages", "public"), join(dir, "public"), "dir");

const wrangler = join(root, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
const args = [
  "pages", "dev", "./public",
  "--port", "8788",
  "--compatibility-date", "2026-11-01",
  "--persist-to", join(root, ".wrangler", "state"),
  "--do", "RELAY=EasyTierRelay@easytier-relay",
  ...process.argv.slice(2),
];
const child = spawn(wrangler, args, { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
const cleanup = () => rmSync(dir, { recursive: true, force: true });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code) => {
  cleanup();
  process.exit(code ?? 0);
});
