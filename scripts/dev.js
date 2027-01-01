// Local server: the same code and limits as Cloudflare, no account needed. Data lives in DATA, or ./.wrangler
import { execFileSync, spawn } from "node:child_process";

const port = process.env.PORT ?? "3000";
const data = process.env.DATA ?? ".wrangler/state";
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" };
const wrangler = (...args) => ["node_modules/wrangler/bin/wrangler.js", ...args, "--persist-to", data];
execFileSync(process.execPath, wrangler("d1", "migrations", "apply", "DB", "--local"), { env, stdio: ["ignore", "ignore", "inherit"] });
const server = spawn(process.execPath, wrangler("dev", "--port", port, "--var", `APP_ORIGIN:http://localhost:${port}`, "--var", "PEPPER:local"), {
  env, stdio: ["ignore", "inherit", "inherit"],
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.kill(signal));
server.on("exit", (code) => process.exit(code ?? 0));
