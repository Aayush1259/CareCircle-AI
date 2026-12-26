import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { existsSync } from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
/** npm may put a tool in the web folder or in the shared one. */
const findTool = (...parts) =>
  [path.join(root, "apps", "web"), root].map((folder) => path.join(folder, "node_modules", ...parts)).find(existsSync) ??
  path.join(root, "node_modules", ...parts);
const children = [];
let shuttingDown = false;
let API_PORT = 4400;
let WEB_PORT = 4173;
let WEB_URL = `http://127.0.0.1:${WEB_PORT}`;
let API_URL = `http://127.0.0.1:${API_PORT}`;
const useShell = (command) => process.platform === "win32" && /\.(cmd|bat)$/i.test(command);

const run = (command, args, label, extraEnv = {}, cwd = root) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      shell: useShell(command),
      env: {
        ...process.env,
        ...extraEnv,
      },
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed with exit code ${code ?? "unknown"}`));
    });
  });

const start = (command, args, label, extraEnv = {}, cwd = root) => {
  const child = spawn(command, args, {
    cwd,
    stdio: "inherit",
    shell: useShell(command),
    env: {
      ...process.env,
      ...extraEnv,
    },
  });
  child.on("exit", (code) => {
    if (!shuttingDown && code && code !== 0) {
      console.error(`${label} exited early with code ${code}`);
    }
  });
  children.push(child);
  return child;
};

const waitForPort = (port, timeoutMs = 60000) =>
  new Promise((resolve, reject) => {
    const startTime = Date.now();

    const attempt = () => {
      const socket = net.createConnection({ port, host: "127.0.0.1" });
      socket
        .once("connect", () => {
          socket.end();
          resolve();
        })
        .once("error", () => {
          socket.destroy();
          if (Date.now() - startTime > timeoutMs) {
            reject(new Error(`Timed out waiting for port ${port}`));
            return;
          }
          setTimeout(attempt, 500);
        });
    };

    attempt();
  });

const findFreePort = (preferredPort) =>
  new Promise((resolve, reject) => {
    const attempt = (port) => {
      const server = net.createServer();
      server.unref();
      server.on("error", (error) => {
        server.close();
        if (error && typeof error === "object" && "code" in error && error.code === "EADDRINUSE") {
          attempt(port + 1);
          return;
        }
        reject(error);
      });
      server.listen(port, () => {
        const address = server.address();
        server.close(() => {
          if (address && typeof address === "object") resolve(address.port);
          else reject(new Error(`Unable to reserve port ${port}`));
        });
      });
    };

    attempt(preferredPort);
  });

const stopAll = () => {
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      try {
        if (process.platform === "win32" && child.pid) {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        child.kill("SIGTERM");
      }
    }
  }
};

process.on("exit", stopAll);
process.on("SIGINT", () => {
  stopAll();
  process.exit(1);
});
process.on("SIGTERM", () => {
  stopAll();
  process.exit(1);
});

try {
  API_PORT = await findFreePort(API_PORT);
  WEB_PORT = await findFreePort(WEB_PORT);
  API_URL = `http://127.0.0.1:${API_PORT}`;
  WEB_URL = `http://127.0.0.1:${WEB_PORT}`;

  await run(npmCmd, ["run", "build:api"], "API build");
  await run(npmCmd, ["run", "build:web"], "Web build", {
    VITE_API_URL: `${API_URL}/api`,
  });

  start("node", [path.join(root, "apps", "api", "dist", "index.js")], "API server", {
    PORT: String(API_PORT),
    BACKEND_URL: API_URL,
    FRONTEND_URL: WEB_URL,
    JWT_SECRET: process.env.JWT_SECRET || "carecircle-e2e-secret",
    NODE_ENV: process.env.NODE_ENV || "test",
  });
  const viteCli = findTool("vite", "bin", "vite.js");
  start("node", [viteCli, "preview", "--host", "127.0.0.1", "--port", String(WEB_PORT), "--strictPort"], "Web preview", {}, path.join(root, "apps", "web"));

  await Promise.all([waitForPort(API_PORT), waitForPort(WEB_PORT)]);

  const playwrightCli = findTool("@playwright", "test", "cli.js");
  await run("node", [playwrightCli, "test", "--config", "apps/web/playwright.config.ts"], "Playwright", {
    PLAYWRIGHT_BASE_URL: WEB_URL,
  });
  stopAll();
} catch (error) {
  stopAll();
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
