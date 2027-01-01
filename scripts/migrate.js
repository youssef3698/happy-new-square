import { migrate } from "../lib/db.js";
await migrate();
console.log("Database is ready");
process.exit(0);
