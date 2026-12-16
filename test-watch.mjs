import { startServer } from "./server.mjs";

const server = await startServer({ port: 3419, options: { pollMs: 3000 } });
const start = Date.now();
while (Date.now() - start < 30000) {
  await new Promise((r) => setTimeout(r, 2000));
  const s = await (await fetch("http://127.0.0.1:3419/api/status")).json();
  console.log(JSON.stringify({
    t: Math.round((Date.now() - start) / 1000),
    ok: s.ok,
    bili: s.bili,
    lastError: s.lastError,
  }));
}
server.close();
setTimeout(() => process.exit(0), 300);
