// What Cloudflare runs. It only accepts handlers as exports, so this stays separate from app.js.
import { app } from "./app.js";

export default { fetch: app.fetch };
