import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** The package's own version, read from package.json next to dist/. */
export const VERSION: string = (() => {
  try {
    return (require("../package.json") as { version: string }).version;
  } catch {
    return "0.0.0";
  }
})();
