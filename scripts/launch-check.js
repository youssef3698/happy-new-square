// Stops a deploy while the address, contact or source link are still examples.
import { readFile } from "node:fs/promises";

const left = [];
for (const file of ["public/index.html", "public/privacy.html", "public/app.js", "wrangler.jsonc"]) {
  const lines = (await readFile(new URL(`../${file}`, import.meta.url), "utf8")).split("\n");
  lines.forEach((line, i) => {
    for (const [hit] of line.matchAll(/[\w./:@-]*(example\.com|github\.com\/example)[\w./-]*/g)) left.push(`${file}:${i + 1}  ${hit}`);
  });
}
if (left.length) {
  console.log(`Replace these before launch:\n  ${left.join("\n  ")}`);
  process.exit(1);
} else console.log("Ready to launch");
