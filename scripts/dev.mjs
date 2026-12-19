// Starts the Hono API (3001) and the Vite dev server (5173) with no extra dependency.
import { spawn } from "node:child_process";

const bin = (name) => new URL(`../node_modules/.bin/${name}`, import.meta.url).pathname;
const procs = [
  spawn(bin("tsx"), ["watch", "server/index.ts"], { stdio: "inherit" }),
  spawn(bin("vite"), [], { stdio: "inherit" }),
];
const stop = (code = 0) => {
  for (const p of procs) p.kill("SIGTERM");
  process.exit(code);
};
for (const p of procs) p.on("exit", (code) => stop(code ?? 0));
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
