/**
 * Channel metadata keys. The first five are shared with the RTM 2.x bidding
 * sample. `seller`, `endsAt`, `duration`, and `status` drive the countdown.
 */
export const LOT_KEYS = [
  "auctionName",
  "startingPrice",
  "currentBid",
  "highestBidder",
  "lastUpdatedTimeStamp",
  "seller",
  "endsAt",
  "duration",
  "status",
];

export const DURATIONS = [15, 30, 60];
export const SNIPE_WINDOW_MS = 10_000;
export const MAX_CHAT_LENGTH = 200;

/**
 * RTM user IDs are strings with a limited character set (max 64 bytes).
 * Display names become the bidder identity stored in channel metadata.
 */
export function toRtmUserId(name) {
  const cleaned = String(name ?? "")
    .replace(/[^A-Za-z0-9 !#$%&()+\-:;<=>?@[\]^_{}|~,.]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  if (!cleaned || cleaned.toLowerCase() === "null") {
    return `bidder${Math.floor(Math.random() * 90000 + 10000)}`;
  }
  return cleaned;
}

function toInt(value, fallback) {
  const number = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(number) ? number : fallback;
}

function valuesFromMetadata(data) {
  if (!data) return {};
  if (Array.isArray(data.items)) {
    return Object.fromEntries(
      data.items.filter((item) => item?.key).map((item) => [item.key, item.value]),
    );
  }
  const record = data.metadata;
  if (!record || typeof record !== "object") return {};
  const values = {};
  for (const [key, detail] of Object.entries(record)) {
    if (detail && typeof detail === "object" && "value" in detail) {
      values[key] = detail.value;
    } else if (typeof detail === "string") {
      values[key] = detail;
    }
  }
  return values;
}

/**
 * Normalize a Signaling storage snapshot.
 * Web SDK 2.x returns `{ majorRevision, metadata: { key: { value } } }`.
 * The iOS sample reads an items array. Both shapes are accepted.
 * Returns null when the channel has no lot.
 */
export function auctionFromStorage(data) {
  const values = valuesFromMetadata(data);
  if (!values.auctionName) return null;
  const startingPrice = toInt(values.startingPrice, 0);
  return {
    majorRevision: Number(data?.majorRevision ?? 0),
    auctionName: values.auctionName,
    startingPrice,
    currentBid: toInt(values.currentBid, startingPrice),
    highestBidder: values.highestBidder ?? "",
    lastUpdatedTimeStamp: toInt(
      values.lastUpdatedTimeStamp ?? values.timeIntervalSince1970,
      0,
    ),
    seller: values.seller ?? "",
    endsAt: toInt(values.endsAt, 0),
    duration: toInt(values.duration, 0),
    status: values.status === "sold" ? "sold" : "live",
  };
}

export function lotItems(auction) {
  return [
    { key: "auctionName", value: auction.auctionName },
    { key: "startingPrice", value: String(auction.startingPrice) },
    { key: "currentBid", value: String(auction.currentBid) },
    { key: "highestBidder", value: auction.highestBidder },
    { key: "lastUpdatedTimeStamp", value: String(auction.lastUpdatedTimeStamp) },
    { key: "seller", value: auction.seller },
    { key: "endsAt", value: String(auction.endsAt) },
    { key: "duration", value: String(auction.duration) },
    { key: "status", value: "live" },
  ];
}

/** Bid writes leave the opening price, seller, and duration untouched. */
export function bidItems(auction) {
  return [
    { key: "auctionName", value: auction.auctionName },
    { key: "currentBid", value: String(auction.currentBid) },
    { key: "highestBidder", value: auction.highestBidder },
    { key: "lastUpdatedTimeStamp", value: String(auction.lastUpdatedTimeStamp) },
    { key: "endsAt", value: String(auction.endsAt) },
  ];
}

export function soldItems() {
  return [{ key: "status", value: "sold" }];
}

export function endNowItems(now) {
  return [
    { key: "endsAt", value: String(now) },
    { key: "status", value: "sold" },
  ];
}

/**
 * The sample stores the seller as highestBidder when a lot opens,
 * so a lot has bids only once someone else holds it.
 */
export function hasBids(auction) {
  return Boolean(auction?.highestBidder) && auction.highestBidder !== auction.seller;
}

export function bidIncrement(price) {
  if (price < 25) return 1;
  if (price < 100) return 5;
  if (price < 500) return 10;
  if (price < 1000) return 25;
  return 50;
}

/** The first bid may take the opening price. After that, bids step up. */
export function minimumBid(auction) {
  if (!auction) return 0;
  return hasBids(auction) ? auction.currentBid + bidIncrement(auction.currentBid) : auction.currentBid;
}

export function timeLeft(auction, now) {
  if (!auction?.endsAt) return 0;
  return Math.max(0, auction.endsAt - now);
}

/** A lot written without a countdown (older builds, the iOS sample) counts as over. */
export function isLegacy(auction) {
  return Boolean(auction) && !(auction.endsAt > 0);
}

export function isEnded(auction, now) {
  if (!auction) return false;
  return auction.status === "sold" || isLegacy(auction) || now >= auction.endsAt;
}

/** A bid in the last seconds resets the clock so nobody can snipe it. */
export function extendedEnd(auction, now, window = SNIPE_WINDOW_MS) {
  return auction.endsAt - now < window ? now + window : auction.endsAt;
}

/**
 * Rules for one bid. The seller never bids, the leader cannot outbid
 * themselves, and nothing lands after the clock runs out.
 */
export function validateBid(auction, price, { userId, now } = {}) {
  if (!auction?.auctionName) return { ok: false, reason: "no-lot" };
  if (now !== undefined && isEnded(auction, now)) return { ok: false, reason: "ended" };
  if (userId && userId === auction.seller) return { ok: false, reason: "seller" };
  if (userId && hasBids(auction) && userId === auction.highestBidder) {
    return { ok: false, reason: "leading" };
  }
  const amount = Number(price);
  if (!Number.isInteger(amount) || amount <= 0) return { ok: false, reason: "invalid" };
  if (amount < minimumBid(auction)) return { ok: false, reason: "too-low" };
  return { ok: true, amount };
}

/**
 * Presence event types from agora-rtm 2.x:
 * SNAPSHOT, REMOTE_JOIN, REMOTE_LEAVE, REMOTE_TIMEOUT, INTERVAL.
 */
export function applyPresence(online, event) {
  const next = new Set(online);
  switch (event?.eventType) {
    case "SNAPSHOT":
      return new Set((event.snapshot ?? []).map((user) => user.userId).filter(Boolean));
    case "REMOTE_JOIN":
      if (event.publisher) next.add(event.publisher);
      return next;
    case "REMOTE_LEAVE":
    case "REMOTE_TIMEOUT":
      next.delete(event.publisher);
      return next;
    case "INTERVAL": {
      for (const id of event.interval?.join?.users ?? []) next.add(id);
      for (const id of event.interval?.leave?.users ?? []) next.delete(id);
      for (const id of event.interval?.timeout?.users ?? []) next.delete(id);
      return next;
    }
    default:
      return next;
  }
}

export function parseChat(message) {
  if (typeof message !== "string") return null;
  try {
    const data = JSON.parse(message);
    if (data?.type !== "chat" || typeof data.text !== "string") return null;
    const text = data.text.trim().slice(0, MAX_CHAT_LENGTH);
    return text ? { text } : null;
  } catch {
    return null;
  }
}

export function formatMoney(amount) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Number(amount) || 0);
}

export function formatClock(ms) {
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}
