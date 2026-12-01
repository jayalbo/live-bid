import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRtmSession } from "./rtmSession.js";

function setup(options = {}) {
  const handlers = {};
  const storage = {
    getChannelMetadata: vi.fn().mockResolvedValue({ majorRevision: 0, metadata: {} }),
    setChannelMetadata: vi.fn().mockResolvedValue({}),
    updateChannelMetadata: vi.fn().mockResolvedValue({}),
    removeChannelMetadata: vi.fn().mockResolvedValue({}),
  };
  const client = {
    login: vi.fn().mockResolvedValue({}),
    logout: vi.fn().mockResolvedValue({}),
    subscribe: vi.fn().mockResolvedValue({}),
    unsubscribe: vi.fn().mockResolvedValue({}),
    renewToken: vi.fn().mockResolvedValue({}),
    publish: vi.fn().mockResolvedValue({}),
    addEventListener: vi.fn((name, callback) => {
      handlers[name] = callback;
    }),
    removeEventListener: vi.fn((name, callback) => {
      if (handlers[name] === callback) delete handlers[name];
    }),
    storage,
  };
  const RTM = vi.fn(function RTM() {
    return client;
  });
  const onAuction = vi.fn();
  const fetchRtmToken = vi.fn();
  const onChat = vi.fn();
  const clock = { now: 20_000 };
  const session = createRtmSession({
    RTM,
    appId: "app-id",
    userId: "Alex",
    role: "bidder",
    onAuction,
    onChat,
    fetchRtmToken,
    serverNow: () => clock.now,
    settleMs: 0,
    ...options,
  });
  return { session, client, handlers, storage, onAuction, onChat, fetchRtmToken, RTM, clock };
}

describe("createRtmSession", () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
  });

  it("registers storage listeners before login and subscribes only after login", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "rtm-token" });

    expect(ctx.RTM).toHaveBeenCalledWith("app-id", "Alex");
    expect(ctx.handlers.storage).toBeTypeOf("function");
    expect(ctx.client.login).toHaveBeenCalledWith({ token: "rtm-token" });
    expect(ctx.client.login.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.client.subscribe.mock.invocationCallOrder[0],
    );
    expect(ctx.client.subscribe).toHaveBeenCalledWith("BiddingRootChannel", {
      withMessage: true,
      withPresence: true,
      withMetadata: true,
    });
  });

  it("logs in without a token when the certificate is off", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "" });
    expect(ctx.client.login.mock.calls[0]).toEqual([]);
  });

  it("does not subscribe when login fails", async () => {
    ctx.client.login.mockRejectedValueOnce(new Error("auth"));
    await expect(ctx.session.join({ channel: "room", token: "bad" })).rejects.toThrow("auth");
    expect(ctx.client.subscribe).not.toHaveBeenCalled();
  });

  it("retries subscribe while storage is still propagating", async () => {
    const waits = [];
    const retry = setup({
      storageWaitMs: 20000,
      now: () => 0,
      sleep: async (ms) => waits.push(ms),
    });
    retry.client.subscribe
      .mockRejectedValueOnce(new Error("Error Code -12019 - Storage service is not available."))
      .mockResolvedValueOnce({});

    await retry.session.join({ channel: "BiddingRootChannel", token: "t" });

    expect(retry.client.subscribe).toHaveBeenCalledTimes(2);
    expect(retry.client.logout).not.toHaveBeenCalled();
    expect(waits[0]).toBeGreaterThan(0);
  });

  it("logs out when subscribe fails after login", async () => {
    ctx.client.subscribe.mockRejectedValueOnce(new Error("no-storage"));
    await expect(ctx.session.join({ channel: "room", token: "t" })).rejects.toThrow("no-storage");
    expect(ctx.client.logout).toHaveBeenCalled();
  });

  it("applies a channel storage snapshot", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    ctx.handlers.storage({
      storageType: "CHANNEL",
      channelName: "BiddingRootChannel",
      eventType: "UPDATE",
      data: {
        majorRevision: 4,
        metadata: {
          auctionName: { value: "Lamp" },
          startingPrice: { value: "100" },
          currentBid: { value: "150" },
          highestBidder: { value: "Sam" },
          lastUpdatedTimeStamp: { value: "10" },
        },
      },
    });
    expect(ctx.onAuction).toHaveBeenCalledWith(
      expect.objectContaining({ auctionName: "Lamp", currentBid: 150, majorRevision: 4 }),
      "UPDATE",
    );
  });

  it("opens a lot as the seller with a countdown and compare-and-set", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });
    seller.storage.getChannelMetadata.mockResolvedValueOnce({ majorRevision: 6, metadata: {} });

    await seller.session.openLot({ name: " Vase ", startingPrice: "80", duration: "30" });

    expect(seller.storage.setChannelMetadata).toHaveBeenCalledWith(
      "BiddingRootChannel",
      "MESSAGE",
      expect.arrayContaining([
        { key: "auctionName", value: "Vase" },
        { key: "startingPrice", value: "80" },
        { key: "currentBid", value: "80" },
        { key: "highestBidder", value: "Host" },
        { key: "seller", value: "Host" },
        { key: "endsAt", value: "50000" },
        { key: "duration", value: "30" },
        { key: "status", value: "live" },
      ]),
      expect.objectContaining({ majorRevision: 6, addUserId: true, addTimeStamp: true }),
    );
  });

  it("uses last-writer-wins when the channel has no revision yet", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });
    await seller.session.openLot({ name: "Vase", startingPrice: 80, duration: 15 });
    expect(seller.storage.setChannelMetadata.mock.calls.at(-1)[3]).toMatchObject({ majorRevision: -1 });
  });

  it("does not let a bidder open a lot or take over another seller's live lot", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    await expect(ctx.session.openLot({ name: "Vase", startingPrice: 80, duration: 30 })).rejects.toMatchObject({
      code: "not-seller",
    });

    const other = setup({ userId: "Rival", role: "auctioneer" });
    await other.session.join({ channel: "BiddingRootChannel", token: "t" });
    other.storage.getChannelMetadata.mockResolvedValueOnce(storageOf({ seller: "Host", endsAt: "90000" }));
    await expect(other.session.openLot({ name: "Vase", startingPrice: 80, duration: 30 })).rejects.toMatchObject({
      code: "busy",
    });
    expect(other.storage.setChannelMetadata).not.toHaveBeenCalled();
  });

  it("refuses an invalid timer", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });
    await expect(seller.session.openLot({ name: "Vase", startingPrice: 80, duration: 7 })).rejects.toMatchObject({
      code: "duration",
    });
  });

  it("raises with the current major revision", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    ctx.storage.getChannelMetadata.mockResolvedValue(storageOf({ currentBid: "160", highestBidder: "Alex" }));

    await ctx.session.placeBid({ price: 160, auction: liveLot() });

    expect(ctx.storage.updateChannelMetadata).toHaveBeenCalledWith(
      "BiddingRootChannel",
      "MESSAGE",
      [
        { key: "auctionName", value: "Lamp" },
        { key: "currentBid", value: "160" },
        { key: "highestBidder", value: "Alex" },
        { key: "lastUpdatedTimeStamp", value: "20" },
        { key: "endsAt", value: "60000" },
      ],
      { addTimeStamp: true, addUserId: true, majorRevision: 8 },
    );
  });

  it("pushes the clock back when a bid lands in the last ten seconds", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    ctx.clock.now = 57_000;
    await ctx.session.placeBid({ price: 160, auction: liveLot() });
    expect(ctx.storage.updateChannelMetadata.mock.calls[0][2]).toContainEqual({ key: "endsAt", value: "67000" });
  });

  it("never lets the seller bid", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });
    await expect(seller.session.placeBid({ price: 500, auction: liveLot() })).rejects.toMatchObject({ code: "seller" });

    const sameName = setup({ userId: "Host" });
    await sameName.session.join({ channel: "BiddingRootChannel", token: "t" });
    await expect(sameName.session.placeBid({ price: 500, auction: liveLot() })).rejects.toMatchObject({ code: "seller" });
    expect(seller.storage.updateChannelMetadata).not.toHaveBeenCalled();
    expect(sameName.storage.updateChannelMetadata).not.toHaveBeenCalled();
  });

  it("refuses low, self-raising, and late bids without writing", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    await expect(ctx.session.placeBid({ price: 155, auction: liveLot() })).rejects.toMatchObject({ code: "too-low" });
    await expect(
      ctx.session.placeBid({ price: 500, auction: liveLot({ highestBidder: "Alex" }) }),
    ).rejects.toMatchObject({ code: "leading" });
    ctx.clock.now = 60_000;
    await expect(ctx.session.placeBid({ price: 500, auction: liveLot() })).rejects.toMatchObject({ code: "ended" });
    expect(ctx.storage.updateChannelMetadata).not.toHaveBeenCalled();
  });

  it("refreshes the lot when compare-and-set rejects the bid", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    ctx.storage.updateChannelMetadata.mockRejectedValueOnce(new Error("cas"));
    ctx.storage.getChannelMetadata.mockResolvedValue(storageOf({ currentBid: "300", highestBidder: "Jo" }));

    await expect(ctx.session.placeBid({ price: 160, auction: liveLot() })).rejects.toMatchObject({ code: "outbid" });
    expect(ctx.onAuction).toHaveBeenCalledWith(
      expect.objectContaining({ currentBid: 300, highestBidder: "Jo" }),
      "SNAPSHOT",
    );
  });

  it("reports ended when the seller closed the lot first", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    ctx.storage.updateChannelMetadata.mockRejectedValueOnce(new Error("cas"));
    ctx.storage.getChannelMetadata.mockResolvedValue(storageOf({ status: "sold" }));
    await expect(ctx.session.placeBid({ price: 160, auction: liveLot() })).rejects.toMatchObject({ code: "ended" });
  });

  it("marks the lot sold with compare-and-set only after the clock runs out", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });

    await seller.session.finalizeLot(liveLot());
    expect(seller.storage.updateChannelMetadata).not.toHaveBeenCalled();

    seller.clock.now = 60_000;
    await seller.session.finalizeLot(liveLot());
    expect(seller.storage.updateChannelMetadata).toHaveBeenCalledWith(
      "BiddingRootChannel",
      "MESSAGE",
      [{ key: "status", value: "sold" }],
      expect.objectContaining({ majorRevision: 8 }),
    );
  });

  it("leaves finalizing to the seller", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    ctx.clock.now = 60_000;
    await ctx.session.finalizeLot(liveLot());
    expect(ctx.storage.updateChannelMetadata).not.toHaveBeenCalled();
  });

  it("trusts the storage event after a write instead of a possibly stale read", async () => {
    let time = 0;
    const seller = setup({
      userId: "Host",
      role: "auctioneer",
      settleMs: 1000,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
        seller.handlers.storage({ storageType: "CHANNEL", channelName: "BiddingRootChannel", eventType: "SET", data: storageOf({ auctionName: "Vase", seller: "Host" }) });
      },
    });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });
    const reads = seller.storage.getChannelMetadata.mock.calls.length;
    await seller.session.openLot({ name: "Vase", startingPrice: 5, duration: 15 });
    expect(seller.storage.getChannelMetadata.mock.calls.length).toBe(reads + 1);
    expect(seller.onAuction).toHaveBeenLastCalledWith(expect.objectContaining({ auctionName: "Vase" }), "SET");
  });

  it("lets the seller end early with compare-and-set", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });
    await seller.session.endNow(liveLot());
    expect(seller.storage.updateChannelMetadata).toHaveBeenCalledWith(
      "BiddingRootChannel",
      "MESSAGE",
      [
        { key: "endsAt", value: "20000" },
        { key: "status", value: "sold" },
      ],
      expect.objectContaining({ majorRevision: 8 }),
    );

    seller.storage.updateChannelMetadata.mockRejectedValueOnce(new Error("cas"));
    await expect(seller.session.endNow(liveLot())).rejects.toMatchObject({ code: "changed" });
    await expect(seller.session.endNow(liveLot({ seller: "Rival" }))).rejects.toMatchObject({ code: "not-yours" });
    await expect(ctx.session.endNow(liveLot())).rejects.toMatchObject({ code: "not-seller" });
  });

  it("removes the seller's own item and leftovers, but not another seller's live item", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });

    await seller.session.removeLot(liveLot());
    expect(seller.storage.removeChannelMetadata).toHaveBeenCalledWith(
      "BiddingRootChannel",
      "MESSAGE",
      expect.objectContaining({ majorRevision: 8 }),
    );
    expect(seller.onAuction).toHaveBeenLastCalledWith(null, "REMOVE");

    await seller.session.removeLot(liveLot({ seller: "", endsAt: 0 }));
    await seller.session.removeLot(liveLot({ seller: "Rival", status: "sold" }));
    expect(seller.storage.removeChannelMetadata).toHaveBeenCalledTimes(3);

    await expect(seller.session.removeLot(liveLot({ seller: "Rival" }))).rejects.toMatchObject({ code: "busy" });
    await expect(ctx.session.removeLot(liveLot())).rejects.toMatchObject({ code: "not-seller" });
    expect(seller.storage.removeChannelMetadata).toHaveBeenCalledTimes(3);
  });

  it("lets a seller replace a leftover item without a countdown", async () => {
    const seller = setup({ userId: "Host", role: "auctioneer" });
    await seller.session.join({ channel: "BiddingRootChannel", token: "t" });
    seller.storage.getChannelMetadata.mockResolvedValueOnce(
      storageOf({ seller: "Old", endsAt: "", duration: "", status: "" }),
    );
    await seller.session.openLot({ name: "Vase", startingPrice: 5, duration: 15 });
    expect(seller.storage.setChannelMetadata).toHaveBeenCalled();
  });

  it("publishes chat and shows it once for the sender", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    await ctx.session.sendChat("  hello  ");
    expect(ctx.client.publish).toHaveBeenCalledWith(
      "BiddingRootChannel",
      JSON.stringify({ type: "chat", text: "hello" }),
    );
    ctx.handlers.message({
      channelType: "MESSAGE",
      channelName: "BiddingRootChannel",
      publisher: "Alex",
      message: JSON.stringify({ type: "chat", text: "hello" }),
    });
    ctx.handlers.message({
      channelType: "MESSAGE",
      channelName: "BiddingRootChannel",
      publisher: "Sam",
      message: JSON.stringify({ type: "chat", text: "nice" }),
    });
    expect(ctx.onChat.mock.calls).toEqual([
      [{ from: "Alex", text: "hello" }],
      [{ from: "Sam", text: "nice" }],
    ]);
  });

  it("renews the RTM token before it expires", async () => {
    ctx.fetchRtmToken.mockResolvedValue("new-rtm-token");
    await ctx.handlers.tokenPrivilegeWillExpire("BiddingRootChannel");
    expect(ctx.fetchRtmToken).toHaveBeenCalledWith("Alex");
    expect(ctx.client.renewToken).toHaveBeenCalledWith("new-rtm-token");
  });

  it("reuses the same RTM instance on rejoin and drops the old listeners", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    await ctx.session.leave();
    expect(Object.keys(ctx.handlers)).toEqual([]);

    const onAuction = vi.fn();
    const again = createRtmSession({
      RTM: ctx.RTM,
      client: ctx.client,
      appId: "app-id",
      userId: "Alex",
      role: "bidder",
      onAuction,
      settleMs: 0,
    });
    expect(ctx.RTM).toHaveBeenCalledTimes(1);
    await again.join({ channel: "BiddingRootChannel", token: "t2" });
    ctx.handlers.storage({ storageType: "CHANNEL", channelName: "BiddingRootChannel", eventType: "UPDATE", data: storageOf() });
    expect(ctx.onAuction).toHaveBeenCalledTimes(1);
    expect(onAuction).toHaveBeenLastCalledWith(expect.objectContaining({ auctionName: "Lamp" }), "UPDATE");
  });

  it("removes listeners even when logout fails", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    ctx.client.logout.mockRejectedValueOnce(new Error("offline"));
    await expect(ctx.session.leave()).rejects.toThrow("offline");
    expect(Object.keys(ctx.handlers)).toEqual([]);
  });

  it("unsubscribes before logout", async () => {
    await ctx.session.join({ channel: "BiddingRootChannel", token: "t" });
    await ctx.session.leave();
    expect(ctx.client.unsubscribe).toHaveBeenCalledWith("BiddingRootChannel");
    expect(ctx.client.unsubscribe.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.client.logout.mock.invocationCallOrder[0],
    );
  });
});

function liveLot(overrides = {}) {
  return {
    auctionName: "Lamp",
    startingPrice: 100,
    currentBid: 150,
    highestBidder: "Sam",
    seller: "Host",
    endsAt: 60_000,
    duration: 30,
    status: "live",
    majorRevision: 8,
    lastUpdatedTimeStamp: 1,
    ...overrides,
  };
}

function storageOf(values = {}) {
  const base = {
    auctionName: "Lamp",
    startingPrice: "100",
    currentBid: "150",
    highestBidder: "Sam",
    lastUpdatedTimeStamp: "1",
    seller: "Host",
    endsAt: "60000",
    duration: "30",
    status: "live",
    ...values,
  };
  return {
    majorRevision: 9,
    metadata: Object.fromEntries(Object.entries(base).map(([key, value]) => [key, { value }])),
  };
}
