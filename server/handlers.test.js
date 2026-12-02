import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("agora-token", () => ({
  default: {
    RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 },
    RtcTokenBuilder: { buildTokenWithUid: vi.fn(() => "rtc-token") },
    RtmTokenBuilder: { buildToken: vi.fn(() => "rtm-token") },
  },
}));

const { MAX_BODY_BYTES, configResponse, tokenResponse } = await import("./handlers.js");
const { GET } = await import("../api/config.js");
const { POST } = await import("../api/token.js");

const env = { AGORA_APP_ID: "app-id", AGORA_APP_CERTIFICATE: "cert" };
const request = (body) => new Request("https://example.test/api/token", { method: "POST", body });

describe("token handlers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the App ID and the server clock, never the certificate", () => {
    const { status, body } = configResponse(env);
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(["appId", "now"]);
    expect(body.appId).toBe("app-id");
    expect(JSON.stringify(body)).not.toContain("cert");
  });

  it("issues tokens for a valid request", () => {
    const { status, body } = tokenResponse(env, JSON.stringify({ channel: "room", userId: "Sam", role: "bidder", uid: 5 }));
    expect(status).toBe(200);
    expect(body).toMatchObject({ appId: "app-id", uid: 5, rtcToken: "rtc-token", rtmToken: "rtm-token" });
    expect(JSON.stringify(body)).not.toContain("cert");
  });

  it("rejects bad input, oversized bodies, and a missing certificate", () => {
    expect(tokenResponse(env, "{nope")).toEqual({ status: 400, body: { error: "json" } });
    expect(tokenResponse(env, "x".repeat(MAX_BODY_BYTES + 1)).status).toBe(413);
    expect(tokenResponse(env, JSON.stringify({ channel: "room", userId: "Sam", role: "admin" }))).toEqual({
      status: 400,
      body: { error: "role" },
    });
    expect(
      tokenResponse({ AGORA_APP_ID: "app-id" }, JSON.stringify({ channel: "room", userId: "Sam", role: "bidder" })),
    ).toEqual({ status: 500, body: { error: "config" } });
  });

  it("serves the same routes as Vercel Functions", async () => {
    vi.stubEnv("AGORA_APP_ID", "app-id");
    vi.stubEnv("AGORA_APP_CERTIFICATE", "cert");

    const config = GET();
    expect(config.status).toBe(200);
    expect(config.headers.get("cache-control")).toBe("no-store");
    expect((await config.json()).appId).toBe("app-id");

    const ok = await POST(request(JSON.stringify({ channel: "room", userId: "Sam", role: "auctioneer" })));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ rtcToken: "rtc-token", rtmToken: "rtm-token" });

    const bad = await POST(request(""));
    expect(bad.status).toBe(400);
  });
});
