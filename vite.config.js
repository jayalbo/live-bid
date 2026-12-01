import { defineConfig, loadEnv } from "vite";
import { issueTokens } from "./src/issueTokens.js";

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4096) {
        reject(Object.assign(new Error("body"), { code: "body" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("json"), { code: "json" }));
      }
    });
    req.on("error", reject);
  });
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function tokenApi(env) {
  return async (req, res, next) => {
    const path = req.url?.split("?")[0];
    if (path === "/api/config" && req.method === "GET") {
      send(res, 200, { appId: env.AGORA_APP_ID || null, now: Date.now() });
      return;
    }
    if (path !== "/api/token" || req.method !== "POST") {
      next();
      return;
    }

    try {
      const body = await readJson(req);
      const issued = issueTokens({
        appId: env.AGORA_APP_ID,
        appCertificate: env.AGORA_APP_CERTIFICATE,
        channel: body.channel,
        userId: body.userId,
        role: body.role,
        uid: body.uid,
      });
      send(res, 200, issued);
    } catch (error) {
      const status = error.code === "config" ? 500 : 400;
      send(res, status, { error: error.code || "token" });
    }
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
