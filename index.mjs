import { startServer } from "./server.mjs";

let running = null;

// The magpie host calls every exported function of a page plugin's main module.
// Starting twice must reuse one listener; a failed start may be retried.
export async function PageService(_input, options = {}) {
  if (!running) {
    const port = Number(options?.servicePort) || 3418;
    running = startServer({ port, options }).catch((error) => {
      running = null;
      throw error;
    });
  }
  const server = await running;
  return { port: server.port };
}
