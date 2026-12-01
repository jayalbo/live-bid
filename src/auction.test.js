import { describe, expect, it } from "vitest";
import {
  applyPresence,
  auctionFromStorage,
  bidIncrement,
  bidItems,
  extendedEnd,
  formatClock,
  formatMoney,
  hasBids,
  isEnded,
  lotItems,
  minimumBid,
  parseChat,
  soldItems,
  timeLeft,
  toRtmUserId,
  validateBid,
} from "./auction.js";

const webRecord = {
  majorRevision: 4,
  metadata: {
    auctionName: { value: "Lamp" },
    startingPrice: { value: "100" },
    currentBid: { value: "150" },
    highestBidder: { value: "Sam" },
    lastUpdatedTimeStamp: { value: "10" },
    seller: { value: "Host" },
    endsAt: { value: "50000" },
    duration: { value: "30" },
    status: { value: "live" },
  },
};

const lot = (overrides = {}) => ({
  auctionName: "Lamp",
  startingPrice: 100,
  currentBid: 100,
  highestBidder: "Host",
  seller: "Host",
  endsAt: 30_000,
  duration: 30,
  status: "live",
  majorRevision: 3,
  ...overrides,
});

describe("auctionFromStorage", () => {
  it("reads the web storage record with the countdown keys", () => {
    expect(auctionFromStorage(webRecord)).toEqual({
      majorRevision: 4,
      auctionName: "Lamp",
      startingPrice: 100,
      currentBid: 150,
      highestBidder: "Sam",
      lastUpdatedTimeStamp: 10,
      seller: "Host",
      endsAt: 50000,
      duration: 30,
      status: "live",
    });
  });

  it("reads the item list used by the iOS sample", () => {
    expect(
      auctionFromStorage({
        majorRevision: 2,
        items: [
          { key: "auctionName", value: "Chair" },
          { key: "currentBid", value: "40" },
          { key: "highestBidder", value: "Mina" },
          { key: "timeIntervalSince1970", value: "99" },
        ],
      }),
    ).toMatchObject({
      auctionName: "Chair",
      startingPrice: 0,
      currentBid: 40,
      highestBidder: "Mina",
      lastUpdatedTimeStamp: 99,
      endsAt: 0,
      status: "live",
    });
  });

  it("returns null when the channel has no lot", () => {
    expect(auctionFromStorage({ majorRevision: 1, metadata: {} })).toBeNull();
    expect(auctionFromStorage(null)).toBeNull();
  });
});

describe("metadata writes", () => {
  it("stores the opening lot with every shared key and marks it live", () => {
    const items = lotItems({ ...lot(), lastUpdatedTimeStamp: 1 });
    expect(items.map((item) => item.key)).toEqual([
      "auctionName",
      "startingPrice",
      "currentBid",
      "highestBidder",
      "lastUpdatedTimeStamp",
      "seller",
      "endsAt",
      "duration",
      "status",
    ]);
    expect(items).toContainEqual({ key: "status", value: "live" });
  });

  it("leaves the opening price, seller, and duration untouched when raising", () => {
    const keys = bidItems({ ...lot({ currentBid: 150 }), lastUpdatedTimeStamp: 1 }).map((item) => item.key);
    expect(keys).not.toContain("startingPrice");
    expect(keys).not.toContain("seller");
    expect(keys).toContain("endsAt");
  });

  it("marks a lot sold with one key", () => {
    expect(soldItems()).toEqual([{ key: "status", value: "sold" }]);
  });
});

describe("bidding rules", () => {
  it("treats the seller as holder of an unbid lot", () => {
    expect(hasBids(lot())).toBe(false);
    expect(hasBids(lot({ highestBidder: "Sam" }))).toBe(true);
  });

  it("lets the first bid take the starting price, then steps up", () => {
    expect(minimumBid(lot())).toBe(100);
    expect(minimumBid(lot({ highestBidder: "Sam", currentBid: 100 }))).toBe(110);
    expect(bidIncrement(5)).toBe(1);
    expect(bidIncrement(60)).toBe(5);
    expect(bidIncrement(1200)).toBe(50);
  });

  it("accepts a bid at the minimum", () => {
    expect(validateBid(lot(), 100, { userId: "Sam", now: 0 })).toEqual({ ok: true, amount: 100 });
  });

  it("refuses the seller", () => {
    expect(validateBid(lot(), 200, { userId: "Host", now: 0 }).reason).toBe("seller");
  });

  it("refuses the current leader raising themselves", () => {
    expect(validateBid(lot({ highestBidder: "Sam" }), 200, { userId: "Sam", now: 0 }).reason).toBe("leading");
  });

  it("refuses bids after the clock runs out or the lot is sold", () => {
    expect(validateBid(lot(), 100, { userId: "Sam", now: 30_000 }).reason).toBe("ended");
    expect(validateBid(lot({ status: "sold" }), 100, { userId: "Sam", now: 0 }).reason).toBe("ended");
  });

  it("refuses a missing lot, a low bid, and a fractional amount", () => {
    expect(validateBid(null, 10).reason).toBe("no-lot");
    expect(validateBid(lot({ highestBidder: "Sam" }), 105, { userId: "Jo", now: 0 }).reason).toBe("too-low");
    expect(validateBid(lot(), 100.5, { userId: "Jo", now: 0 }).reason).toBe("invalid");
  });
});

describe("countdown", () => {
  it("reports time left and the end", () => {
    expect(timeLeft(lot(), 25_000)).toBe(5_000);
    expect(timeLeft(lot(), 40_000)).toBe(0);
    expect(isEnded(lot(), 29_999)).toBe(false);
    expect(isEnded(lot(), 30_000)).toBe(true);
    expect(isEnded(null, 0)).toBe(false);
  });

  it("treats a lot without a countdown as over", () => {
    expect(isEnded(lot({ endsAt: 0 }), 0)).toBe(true);
    expect(validateBid(lot({ endsAt: 0 }), 500, { userId: "Sam", now: 0 }).reason).toBe("ended");
  });

  it("pushes the clock back to ten seconds for a late bid only", () => {
    expect(extendedEnd(lot(), 25_000)).toBe(35_000);
    expect(extendedEnd(lot(), 5_000)).toBe(30_000);
  });

  it("formats the clock", () => {
    expect(formatClock(30_000)).toBe("0:30");
    expect(formatClock(4_100)).toBe("0:05");
    expect(formatClock(61_000)).toBe("1:01");
  });
});

describe("presence, chat, and identity", () => {
  it("builds a safe RTM user id", () => {
    expect(toRtmUserId("Alex Rivera")).toBe("Alex Rivera");
    expect(toRtmUserId("null")).toMatch(/^bidder\d+$/);
    expect(toRtmUserId("Ava ✨")).toBe("Ava");
    expect(toRtmUserId("a/b")).toBe("ab");
  });

  it("tracks snapshot, join, leave, and interval presence", () => {
    let online = applyPresence(new Set(), {
      eventType: "SNAPSHOT",
      snapshot: [{ userId: "Alex" }, { userId: "Sam" }],
    });
    online = applyPresence(online, { eventType: "REMOTE_JOIN", publisher: "Mina" });
    online = applyPresence(online, { eventType: "REMOTE_LEAVE", publisher: "Sam" });
    online = applyPresence(online, {
      eventType: "INTERVAL",
      interval: {
        join: { users: ["Jo"] },
        leave: { users: ["Alex"] },
        timeout: { users: ["Mina"] },
      },
    });
    expect([...online].sort()).toEqual(["Jo"]);
  });

  it("parses only well-formed chat messages", () => {
    expect(parseChat(JSON.stringify({ type: "chat", text: "  hi  " }))).toEqual({ text: "hi" });
    expect(parseChat(JSON.stringify({ type: "chat", text: "   " }))).toBeNull();
    expect(parseChat("not json")).toBeNull();
    expect(parseChat(JSON.stringify({ type: "other", text: "x" }))).toBeNull();
  });

  it("formats money", () => {
    expect(formatMoney(1500)).toBe("$1,500");
  });
});
