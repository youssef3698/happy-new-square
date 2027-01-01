// Stops a production deploy while the address, contact or source link are still examples.
import { readFile } from "node:fs/promises";

const left = [];
for (const file of ["index.html", "privacy.html", "app.js"]) {
  const lines = (await readFile(new URL(`../public/${file}`, import.meta.url), "utf8")).split("\n");
  lines.forEach((line, i) => {
    for (const [hit] of line.matchAll(/[\w./:@-]*(example\.com|github\.com\/example)[\w./-]*/g)) left.push(`public/${file}:${i + 1}  ${hit}`);
  });
}
if (left.length) {
  console.log(`Replace these before launch:\n  ${left.join("\n  ")}`);
  if (process.env.VERCEL_ENV === "production" || !process.env.VERCEL) process.exit(1);
} else console.log("Ready to launch");
