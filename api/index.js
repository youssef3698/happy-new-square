import { app } from "../lib/app.js";

const handle = (request) => app.fetch(request);

export { handle as GET, handle as POST, handle as PUT, handle as DELETE };
