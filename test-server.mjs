import { startServer } from "./server.mjs";

const server = await startServer({ port: 3419, options: { pollMs: 5000 } });
await new Promise((r) => setTimeout(r, 9000));
const status = await (await fetch("http://127.0.0.1:3419/api/status")).json();
const logs = await (await fetch("http://127.0.0.1:3419/api/logs")).text();
console.log(JSON.stringify(status, null, 2));
console.log("--- logs ---");
console.log(logs.split("\n").slice(-10).join("\n"));
server.close();
setTimeout(() => process.exit(0), 300);
