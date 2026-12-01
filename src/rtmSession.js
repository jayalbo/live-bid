import {
  DURATIONS,
  MAX_CHAT_LENGTH,
  auctionFromStorage,
  bidItems,
  endNowItems,
  extendedEnd,
  isEnded,
  lotItems,
  parseChat,
  soldItems,
  validateBid,
} from "./auction.js";

const CHANNEL_TYPE = "MESSAGE";
const STORAGE_WAIT_MS = 5 * 60 * 1000;

export function isStorageUnavailable(error) {
  const text = `${error?.code ?? ""} ${error?.name ?? ""} ${error?.message ?? ""}`;
  return /STORAGE_NOT_AVAILABLE|Storage service is not available|-12019|\b12019\b/.test(text);
}

function revisionOptions(majorRevision) {
  const options = { addTimeStamp: true, addUserId: true };
  // Positive majorRevision enables compare-and-set. -1 is last-writer-wins,
  // used only when the channel has no revision yet.
  options.majorRevision = majorRevision > 0 ? majorRevision : -1;
  return options;
}

function fail(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

/**
 * Signaling session for one auction channel.
 * Login resolves before subscribe. Storage events are the source of truth.
 * Handlers are registered before login so the subscribe snapshot is not missed.
 * `serverNow` is the token server's clock, so every client agrees on the countdown.
 * The SDK allows one RTM instance per user ID per page and cannot destroy one,
 * so a rejoin passes the earlier `client` back in. Each session removes its own
 * listeners when it leaves.
 */
export function createRtmSession({
  RTM,
  client: existingClient = null,
  appId,
  userId,
  role,
  onAuction,
  onPresence,
  onLinkState,
  onStorageWait,
  onChat,
  fetchRtmToken,
  serverNow = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  storageWaitMs = STORAGE_WAIT_MS,
  settleMs = 1500,
}) {
  const client = existingClient ?? new RTM(appId, userId);
  let channelName = "";
  let subscribed = false;
  let storageEvents = 0;
  const listeners = [];
  const on = (name, listener) => {
    client.addEventListener(name, listener);
    listeners.push([name, listener]);
  };

  on("linkState", (event) => {
    onLinkState?.(event);
  });

  on("storage", (event) => {
    if (event.storageType && event.storageType !== "CHANNEL") return;
    if (channelName && event.channelName && event.channelName !== channelName) return;
    storageEvents += 1;
    const auction = event.eventType === "REMOVE" ? null : auctionFromStorage(event.data);
    onAuction?.(auction, event.eventType ?? "UPDATE");
  });

  on("presence", (event) => {
    onPresence?.(event);
  });

  on("message", (event) => {
    if (event.channelType && event.channelType !== CHANNEL_TYPE) return;
    if (channelName && event.channelName && event.channelName !== channelName) return;
    if (!event.publisher || event.publisher === userId) return;
    const chat = parseChat(event.message);
    if (chat) onChat?.({ from: event.publisher, text: chat.text });
  });

  on("tokenPrivilegeWillExpire", async () => {
    const token = await fetchRtmToken?.(userId);
    if (token) await client.renewToken(token);
  });

  async function read() {
    return auctionFromStorage(await client.storage.getChannelMetadata(channelName, CHANNEL_TYPE));
  }

  /**
   * After a write, the storage event carries the new state. A read right after
   * a write can still return the old data, so read only if no event arrives.
   */
  async function settle(before, eventType) {
    const deadline = now() + settleMs;
    while (storageEvents === before && now() < deadline) await sleep(50);
    if (storageEvents !== before) return;
    onAuction?.(await read(), eventType);
  }

  async function join({ channel, token }) {
    channelName = channel;
    if (token) await client.login({ token });
    else await client.login();
    try {
      const started = now();
      let attempt = 0;
      while (true) {
        try {
          await client.subscribe(channel, {
            withMessage: true,
            withPresence: true,
            withMetadata: true,
          });
          break;
        } catch (error) {
          const elapsed = now() - started;
          if (!isStorageUnavailable(error) || elapsed >= storageWaitMs) throw error;
          attempt += 1;
          onStorageWait?.({ attempt, elapsed });
          const pause = Math.min(15000, 3000 * attempt);
          await sleep(Math.min(pause, storageWaitMs - elapsed));
        }
      }
      subscribed = true;
      onAuction?.(await read(), "SNAPSHOT");
    } catch (error) {
      await client.logout().catch(() => {});
      channelName = "";
      subscribed = false;
      throw error;
    }
  }

  async function openLot({ name, startingPrice, duration }) {
    if (role !== "auctioneer") throw fail("not-seller");
    const trimmed = String(name ?? "").trim().slice(0, 80);
    const price = Number(startingPrice);
    const seconds = Number(duration);
    if (!trimmed) throw fail("name");
    if (!Number.isInteger(price) || price <= 0) throw fail("invalid");
    if (!DURATIONS.includes(seconds)) throw fail("duration");

    const raw = await client.storage.getChannelMetadata(channelName, CHANNEL_TYPE);
    const current = auctionFromStorage(raw);
    const at = serverNow();
    if (current && current.seller && current.seller !== userId && !isEnded(current, at)) {
      throw fail("busy");
    }
    const auction = {
      auctionName: trimmed,
      startingPrice: price,
      currentBid: price,
      highestBidder: userId,
      lastUpdatedTimeStamp: Math.floor(at / 1000),
      seller: userId,
      endsAt: at + seconds * 1000,
      duration: seconds,
    };
    const before = storageEvents;
    await client.storage.setChannelMetadata(
      channelName,
      CHANNEL_TYPE,
      lotItems(auction),
      revisionOptions(Number(raw?.majorRevision ?? 0)),
    );
    await settle(before, "SET");
  }

  async function placeBid({ price, auction }) {
    if (role !== "bidder") throw fail("seller");
    const at = serverNow();
    const check = validateBid(auction, price, { userId, now: at });
    if (!check.ok) throw fail(check.reason);
    const next = {
      ...auction,
      currentBid: check.amount,
      highestBidder: userId,
      lastUpdatedTimeStamp: Math.floor(at / 1000),
      endsAt: extendedEnd(auction, at),
    };
    const before = storageEvents;
    try {
      await client.storage.updateChannelMetadata(
        channelName,
        CHANNEL_TYPE,
        bidItems(next),
        revisionOptions(Number(auction.majorRevision ?? 0)),
      );
    } catch (cause) {
      const latest = await read();
      onAuction?.(latest, "SNAPSHOT");
      throw fail(isEnded(latest, serverNow()) ? "ended" : "outbid", cause);
    }
    await settle(before, "UPDATE");
  }

  /**
   * The seller marks the lot sold once the clock runs out. Compare-and-set
   * means a bid that landed first (and pushed the clock back) wins instead.
   */
  async function finalizeLot(auction) {
    if (role !== "auctioneer" || !auction || auction.seller !== userId) return;
    if (auction.status === "sold" || !isEnded(auction, serverNow())) return;
    const before = storageEvents;
    try {
      await client.storage.updateChannelMetadata(
        channelName,
        CHANNEL_TYPE,
        soldItems(),
        revisionOptions(Number(auction.majorRevision ?? 0)),
      );
    } catch {
      // A late bid moved the revision. The refreshed lot decides what happens next.
      onAuction?.(await read(), "SNAPSHOT");
      return;
    }
    await settle(before, "UPDATE");
  }

  /** Seller closes bidding early. The leader at that moment wins. */
  async function endNow(auction) {
    if (role !== "auctioneer") throw fail("not-seller");
    if (!auction || auction.seller !== userId) throw fail("not-yours");
    if (isEnded(auction, serverNow())) return;
    const before = storageEvents;
    try {
      await client.storage.updateChannelMetadata(
        channelName,
        CHANNEL_TYPE,
        endNowItems(serverNow()),
        revisionOptions(Number(auction.majorRevision ?? 0)),
      );
    } catch (cause) {
      const latest = await read();
      onAuction?.(latest, "SNAPSHOT");
      throw fail("changed", cause);
    }
    await settle(before, "UPDATE");
  }

  /**
   * Clears the item from the show. A seller can always clear their own item.
   * Items that are over, or that have no seller (older builds), any seller can clear.
   */
  async function removeLot(auction) {
    if (role !== "auctioneer") throw fail("not-seller");
    if (!auction) return;
    const own = auction.seller === userId;
    if (!own && auction.seller && !isEnded(auction, serverNow())) throw fail("busy");
    try {
      await client.storage.removeChannelMetadata(
        channelName,
        CHANNEL_TYPE,
        revisionOptions(Number(auction.majorRevision ?? 0)),
      );
    } catch (cause) {
      const latest = await read();
      onAuction?.(latest, "SNAPSHOT");
      throw fail("changed", cause);
    }
    onAuction?.(null, "REMOVE");
  }

  async function sendChat(text) {
    const trimmed = String(text ?? "").trim().slice(0, MAX_CHAT_LENGTH);
    if (!trimmed) return null;
    await client.publish(channelName, JSON.stringify({ type: "chat", text: trimmed }));
    onChat?.({ from: userId, text: trimmed });
    return trimmed;
  }

  async function leave() {
    const channel = channelName;
    const wasSubscribed = subscribed;
    channelName = "";
    subscribed = false;
    try {
      if (wasSubscribed && channel) await client.unsubscribe(channel).catch(() => {});
      await client.logout();
    } finally {
      for (const [name, listener] of listeners.splice(0)) client.removeEventListener(name, listener);
    }
  }

  return { join, openLot, placeBid, finalizeLot, endNow, removeLot, sendChat, leave, client };
}
