import { describe, expect, it, vi } from "vitest";
import { createRtcSession } from "./rtcSession.js";

function setup() {
  const handlers = {};
  const audio = { stop: vi.fn(), close: vi.fn(), setEnabled: vi.fn(), play: vi.fn() };
  const video = { stop: vi.fn(), close: vi.fn(), setEnabled: vi.fn(), play: vi.fn() };
  const client = {
    join: vi.fn().mockResolvedValue(42),
    leave: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockResolvedValue(undefined),
    renewToken: vi.fn().mockResolvedValue(undefined),
    setClientRole: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((event, callback) => {
      handlers[event] = callback;
    }),
  };
  const AgoraRTC = {
    createClient: vi.fn(() => client),
    createMicrophoneAndCameraTracks: vi.fn(async () => [audio, video]),
  };
  const onPublished = vi.fn();
  const fetchRtcToken = vi.fn();
  const session = createRtcSession({
    AgoraRTC,
    appId: "app-id",
    onPublished,
    onUnpublished: vi.fn(),
    onLeft: vi.fn(),
    fetchRtcToken,
  });
  return { session, client, handlers, AgoraRTC, audio, video, onPublished, fetchRtcToken };
}

describe("createRtcSession", () => {
  it("registers handlers before joining and publishes only for the auctioneer", async () => {
    const ctx = setup();
    const uid = await ctx.session.join({
      channel: "BiddingRootChannel",
      token: "",
      role: "auctioneer",
    });

    expect(ctx.AgoraRTC.createClient).toHaveBeenCalledWith({ mode: "live", codec: "vp8" });
    expect(ctx.client.on).toHaveBeenCalledWith("user-published", expect.any(Function));
    expect(ctx.client.on).toHaveBeenCalledWith("token-privilege-will-expire", expect.any(Function));
    expect(ctx.client.on.mock.invocationCallOrder[0]).toBeLessThan(ctx.client.join.mock.invocationCallOrder[0]);
    expect(ctx.client.setClientRole).toHaveBeenCalledWith("host");
    expect(ctx.client.setClientRole.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.client.join.mock.invocationCallOrder[0],
    );
    expect(ctx.client.join).toHaveBeenCalledWith("app-id", "BiddingRootChannel", null, null);
    expect(ctx.AgoraRTC.createMicrophoneAndCameraTracks).toHaveBeenCalledWith(
      { encoderConfig: "speech_standard" },
      { encoderConfig: "720p_1" },
    );
    expect(ctx.client.publish).toHaveBeenCalledWith([ctx.audio, ctx.video]);
    expect(ctx.onPublished).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 42, local: true, videoTrack: ctx.video }),
      "video",
    );
    expect(uid).toBe(42);
  });

  it("joins with the uid baked into the RTC token", async () => {
    const ctx = setup();
    await ctx.session.join({
      channel: "BiddingRootChannel",
      token: "rtc-token",
      role: "bidder",
      uid: 99,
    });
    expect(ctx.client.join).toHaveBeenCalledWith("app-id", "BiddingRootChannel", "rtc-token", 99);
    expect(ctx.client.publish).not.toHaveBeenCalled();
  });

  it("joins bidders as audience and does not publish", async () => {
    const ctx = setup();
    await ctx.session.join({ channel: "BiddingRootChannel", token: "rtc-token", role: "bidder" });
    expect(ctx.client.setClientRole).toHaveBeenCalledWith("audience");
    expect(ctx.client.join).toHaveBeenCalledWith("app-id", "BiddingRootChannel", "rtc-token", null);
    expect(ctx.AgoraRTC.createMicrophoneAndCameraTracks).not.toHaveBeenCalled();
    expect(ctx.client.publish).not.toHaveBeenCalled();
  });

  it("subscribes to remote audio and video separately, then plays the track", async () => {
    const ctx = setup();
    const user = {
      uid: 7,
      videoTrack: { play: vi.fn() },
      audioTrack: { play: vi.fn() },
    };
    const order = [];
    ctx.onPublished.mockImplementation(() => order.push("ui"));
    user.videoTrack.play.mockImplementation(() => order.push("play"));

    await ctx.handlers["user-published"](user, "video");
    expect(ctx.client.subscribe).toHaveBeenCalledWith(user, "video");
    expect(user.videoTrack.play).toHaveBeenCalledWith("video-7");
    expect(order).toEqual(["ui", "play"]);

    await ctx.handlers["user-published"](user, "audio");
    expect(ctx.client.subscribe).toHaveBeenCalledWith(user, "audio");
    expect(user.audioTrack.play).toHaveBeenCalled();
  });

  it("skips a publisher that left before the subscribe landed", async () => {
    const ctx = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ctx.client.subscribe.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "UNEXPECTED_RESPONSE" }));
    const user = { uid: 7, videoTrack: { play: vi.fn() } };
    await expect(ctx.handlers["user-published"](user, "video")).resolves.toBeUndefined();
    expect(ctx.onPublished).not.toHaveBeenCalled();
    expect(user.videoTrack.play).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("renews the RTC token before it expires", async () => {
    const ctx = setup();
    await ctx.session.join({ channel: "BiddingRootChannel", token: "old", role: "bidder" });
    ctx.fetchRtcToken.mockResolvedValue("new-token-xyz");
    await ctx.handlers["token-privilege-will-expire"]();
    expect(ctx.fetchRtcToken).toHaveBeenCalledWith({ channel: "BiddingRootChannel", uid: 42 });
    expect(ctx.client.renewToken).toHaveBeenCalledWith("new-token-xyz");
  });

  it("does not renew when the token server has nothing to give", async () => {
    const ctx = setup();
    await ctx.session.join({ channel: "BiddingRootChannel", token: null, role: "bidder" });
    ctx.fetchRtcToken.mockResolvedValue(null);
    await ctx.handlers["token-privilege-will-expire"]();
    expect(ctx.client.renewToken).not.toHaveBeenCalled();
  });

  it("stops and closes tracks before leaving, including when publish fails", async () => {
    const ctx = setup();
    const order = [];
    ctx.audio.stop.mockImplementation(() => order.push("stop-audio"));
    ctx.audio.close.mockImplementation(() => order.push("close-audio"));
    ctx.video.stop.mockImplementation(() => order.push("stop-video"));
    ctx.video.close.mockImplementation(() => order.push("close-video"));
    ctx.client.leave.mockImplementation(async () => {
      order.push("leave");
    });
    ctx.client.publish.mockRejectedValueOnce(new Error("camera"));

    await expect(
      ctx.session.join({ channel: "BiddingRootChannel", token: null, role: "auctioneer" }),
    ).rejects.toThrow("camera");
    expect(order).toEqual(["stop-audio", "close-audio", "stop-video", "close-video", "leave"]);

    order.length = 0;
    await ctx.session.join({ channel: "BiddingRootChannel", token: null, role: "auctioneer" });
    order.length = 0;
    await ctx.session.leave();
    expect(order).toEqual(["stop-audio", "close-audio", "stop-video", "close-video", "leave"]);
  });
});
