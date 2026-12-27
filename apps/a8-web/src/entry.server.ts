import { bartok } from "bartokjs";
import { createNodeListener, serve } from "bartokjs/node";
import { pages } from "./routes.gen.ts";

// The server entry. The deployed site is static and has no server: this runs
// inside Vite's dev server (vavite calls the default export), and the built
// copy is started once per build to answer the prerender requests that write
// every page as a file. It never serves the client build's files - the static
// host does that.
const app = bartok().use(pages);

export default createNodeListener(app);

if (import.meta.env.COMMAND === "build") serve(app);

if (import.meta.hot) import.meta.hot.accept();
