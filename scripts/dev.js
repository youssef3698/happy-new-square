// Local server: the same API, static files and headers as production. Data lives in ./.data
import { readFile } from "node:fs/promises";
const { serve } = await import("@hono/node-server");
const { serveStatic } = await import("@hono/node-server/serve-static");
const { Hono } = await import("hono");
const { app, ORIGIN } = await import("../lib/app.js");
const { migrate } = await import("../lib/db.js");

await migrate();
const { headers } = JSON.parse(await readFile("vercel.json", "utf8"));
const root = new Hono();
root.use(async (c, next) => {
  await next();
  for (const { key, value } of headers[0].headers) c.header(key, value);
});
root.route("/", app);
root.use(serveStatic({ root: "./public" }));
serve({ fetch: root.fetch, port: Number(process.env.PORT ?? 3000) }, () => console.log(`Open ${ORIGIN}`));
