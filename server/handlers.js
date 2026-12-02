import { issueTokens } from "../src/issueTokens.js";

export const MAX_BODY_BYTES = 4096;

/** `{ appId, now }`. `now` lets every browser sync its countdown to one clock. */
export function configResponse(env) {
  return { status: 200, body: { appId: env.AGORA_APP_ID || null, now: Date.now() } };
}

/** Mints RTC and Signaling tokens. The App Certificate never leaves the server. */
export function tokenResponse(env, rawBody) {
  if (rawBody.length > MAX_BODY_BYTES) return { status: 413, body: { error: "body" } };
  let body;
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return { status: 400, body: { error: "json" } };
  }
  try {
    const issued = issueTokens({
      appId: env.AGORA_APP_ID,
      appCertificate: env.AGORA_APP_CERTIFICATE,
      channel: body?.channel,
      userId: body?.userId,
      role: body?.role,
      uid: body?.uid,
    });
    return { status: 200, body: issued };
  } catch (error) {
    return { status: error.code === "config" ? 500 : 400, body: { error: error.code || "token" } };
  }
}
