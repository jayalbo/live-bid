import { defineConfig, loadEnv } from "vite";
import { MAX_BODY_BYTES, configResponse, tokenResponse } from "./server/handlers.js";

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve("x".repeat(MAX_BODY_BYTES + 1));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, { status, body }) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

/** Same routes as the Vercel Functions in api/, for `npm run dev` and `npm run preview`. */
function tokenApi(env) {
  return async (req, res, next) => {
    const path = req.url?.split("?")[0];
    if (path === "/api/config" && req.method === "GET") {
      send(res, configResponse(env));
      return;
    }
    if (path === "/api/token" && req.method === "POST") {
      send(res, tokenResponse(env, await readBody(req)));
      return;
    }
    next();
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    plugins: [
      {
        name: "livebid-tokens",
        configureServer(server) {
          server.middlewares.use(tokenApi(env));
        },
        configurePreviewServer(server) {
          server.middlewares.use(tokenApi(env));
        },
      },
    ],
    server: {
      host: "127.0.0.1",
      port: 5173,
      // The quick tunnel's hostname is assigned at start, so allow that host.
      allowedHosts: [".trycloudflare.com"],
    },
    test: { environment: "node" },
  };
});
