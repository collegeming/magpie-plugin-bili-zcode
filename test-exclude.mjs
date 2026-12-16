import { startServer } from "./server.mjs";
const port = Number(process.argv[2]) || 3420;
const exclude = process.argv[3] === "exclude";
const server = await startServer({
  port,
  options: exclude
    ? { excludeProviders: ["0ae0b452-1a6f-407c-9d4a-f9cfea668e67"], pollMs: 60000 }
    : { pollMs: 60000 },
});
await new Promise((r) => setTimeout(r, 2500));
const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
console.log(JSON.stringify(status.zcode.legacy.providers, null, 2));
server.close();
setTimeout(() => process.exit(0), 200);
