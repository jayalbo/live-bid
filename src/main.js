import "./brand/tokens/brand.css";
import "./styles.css";

// Jokker is internal and not in the repo. When the font folder is present locally, use it.
import.meta.glob("./brand/fonts/jokker.css", { eager: true });

import {
  applyPresence,
  formatClock,
  formatMoney,
  hasBids,
  isEnded,
  isLegacy,
  minimumBid,
  timeLeft,
  toRtmUserId,
} from "./auction.js";
import { createRtcSession } from "./rtcSession.js";
import { createRtmSession, isStorageUnavailable } from "./rtmSession.js";

const STORAGE_KEY = "livebid-setup";
const FEED_LIMIT = 40;
const SOLD_GRACE_MS = 2500;

const $ = (id) => document.getElementById(id);

let rtc = null;
let rtm = null;
let role = "bidder";
let userId = "";
let channelName = "";
let rtcUid = null;
let auction = null;
let online = new Set();
let feed = [];
let soldLog = [];
let loggedSold = new Set();
let clockOffset = 0;
let ticker = null;
let cardState = "";
let bidding = false;
let nextFinalizeAt = 0;
let toastTimer = null;
const rtmClients = new Map();

const serverNow = () => Date.now() + clockOffset;
const isSeller = () => role === "auctioneer";
const lotKey = (lot) => `${lot.auctionName}|${lot.seller}|${lot.startingPrice}|${lot.duration}`;

function setBanner(element, message, kind = "danger") {
  element.hidden = !message;
  element.className = `banner banner-${kind}`;
  element.textContent = message || "";
}

function toast(message, kind = "info") {
  const element = $("toast");
  clearTimeout(toastTimer);
  element.textContent = message;
  element.dataset.kind = kind;
  element.hidden = false;
  toastTimer = setTimeout(() => {
    element.hidden = true;
  }, 3200);
}

function loadSetup() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function saveSetup(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

async function syncClock() {
  const sent = Date.now();
  const response = await fetch("/api/config", { cache: "no-store" });
  const received = Date.now();
  if (!response.ok) throw Object.assign(new Error("config"), { code: "config" });
  const body = await response.json();
  if (!body.appId) throw Object.assign(new Error("config"), { code: "config" });
  if (Number.isFinite(body.now)) clockOffset = body.now - (sent + received) / 2;
  return body;
}

/* ---------- Feed ---------- */

const clockTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function pushFeed(entry) {
  feed.push({ at: clockTime.format(new Date()), ...entry });
  feed = feed.slice(-FEED_LIMIT);
  renderFeed();
}

function renderFeed() {
  const list = $("feed");
  list.replaceChildren(
    ...feed.map((entry) => {
      const item = document.createElement("li");
      item.className = `feed-item feed-${entry.kind}`;
      const line = document.createElement("div");
      line.className = "feed-line";
      if (entry.from) {
        const who = document.createElement("strong");
        who.textContent = entry.from === userId && entry.kind !== "chat" ? "You" : entry.from;
        if (auction?.seller && entry.from === auction.seller) {
          who.classList.add("is-host");
          who.title = "Host";
        }
        line.append(who);
      }
      if (entry.kind === "bid") {
        const verb = document.createElement("span");
        verb.textContent = "bid";
        const amount = document.createElement("span");
        amount.className = "amount";
        amount.textContent = formatMoney(entry.amount);
        line.append(verb, amount);
      } else {
        const text = document.createElement("span");
        text.className = "text";
        text.textContent = entry.text;
        line.append(text);
      }
      const time = document.createElement("time");
      time.textContent = entry.at;
      item.append(line, time);
      return item;
    }),
  );
  list.scrollTop = list.scrollHeight;
}

function renderSoldList() {
  const list = $("sold-list");
  list.replaceChildren(
    ...soldLog.map((entry) => {
      const item = document.createElement("li");
      const info = document.createElement("span");
      info.className = "result-info";
      const name = document.createElement("strong");
      name.textContent = entry.name;
      const winner = document.createElement("span");
      winner.textContent = entry.winner === userId ? "Won by you" : `Won by ${entry.winner}`;
      info.append(name, winner);
      const price = document.createElement("span");
      price.className = "result-price";
      price.textContent = formatMoney(entry.price);
      item.append(info, price);
      return item;
    }),
  );
  $("sold-empty").hidden = soldLog.length > 0;
  $("clear-sold").hidden = soldLog.length === 0;
}

/* ---------- Auction state ---------- */

function onAuction(next) {
  const prev = auction;
  auction = next;
  if (!next && prev && !isEnded(prev, serverNow())) {
    pushFeed({ kind: "system", text: `${prev.auctionName} was taken down.` });
  }
  if (next) {
    const fresh =
      !prev ||
      lotKey(prev) !== lotKey(next) ||
      next.currentBid < prev.currentBid ||
      (prev.status === "sold" && next.status === "live");
    if (fresh) {
      if (!isEnded(next, serverNow())) {
        pushFeed({ kind: "system", text: `Lot open: ${next.auctionName}, from ${formatMoney(next.startingPrice)}.` });
      }
      if (hasBids(next) && !isEnded(next, serverNow())) {
        pushFeed({ kind: "bid", from: next.highestBidder, amount: next.currentBid });
      }
    } else if (
      hasBids(next) &&
      (prev.currentBid !== next.currentBid || prev.highestBidder !== next.highestBidder)
    ) {
      pushFeed({ kind: "bid", from: next.highestBidder, amount: next.currentBid });
      if (hasBids(prev) && prev.highestBidder === userId && next.highestBidder !== userId) {
        toast(`Outbid by ${next.highestBidder}. Now ${formatMoney(next.currentBid)}.`, "warning");
      }
      bump();
    }
  }
  render();
}

function bump() {
  const price = $("price");
  price.classList.remove("tick");
  void price.offsetWidth;
  price.classList.add("tick");
}

function logSold(lot) {
  if (isLegacy(lot)) return;
  const key = `${lotKey(lot)}|${lot.endsAt}`;
  if (loggedSold.has(key)) return;
  loggedSold.add(key);
  const sold = hasBids(lot);
  if (sold) {
    pushFeed({ kind: "system", text: `Sold to ${lot.highestBidder === userId ? "you" : lot.highestBidder} for ${formatMoney(lot.currentBid)}.` });
    soldLog.unshift({ name: lot.auctionName, winner: lot.highestBidder, price: lot.currentBid });
    renderSoldList();
    if (lot.highestBidder === userId) toast(`You won ${lot.auctionName}!`, "success");
  } else {
    pushFeed({ kind: "system", text: `${lot.auctionName} closed with no bids.` });
  }
}

function currentState(now = serverNow()) {
  if (!auction) return "idle";
  return isEnded(auction, now) ? "sold" : "live";
}

function render() {
  const now = serverNow();
  const state = currentState(now);
  const seller = auction?.seller || (isSeller() ? userId : "");
  const card = $("card");
  card.dataset.state = state;

  $("seller-name").textContent = seller ? (seller === userId ? `${seller} (you)` : seller) : "Waiting";
  $("seller-avatar").textContent = seller ? seller.slice(0, 1).toUpperCase() : "?";

  $("timer").hidden = state !== "live";
  $("price-row").hidden = state !== "live";
  $("sold").hidden = state !== "sold";
  $("buyer-actions").hidden = isSeller() || state !== "live";
  if (isSeller() || state !== "live") closeCustom();
  $("lot-form").hidden = !isSeller() || state === "live";

  const note = $("seller-note");
  if (state === "idle") {
    $("lot-label").textContent = "Up next";
    $("lot-name").textContent = isSeller() ? "Open your first lot" : "No lot yet";
    note.hidden = isSeller();
    note.textContent = "The host will open the next lot soon.";
  } else {
    $("lot-label").textContent =
      state === "live" ? "Bidding open" : isLegacy(auction) ? "Old lot" : hasBids(auction) ? "Sold" : "Closed";
    $("lot-name").textContent = auction.auctionName;
    note.hidden = !(isSeller() && state === "live");
    note.textContent = "Bidding is open. The lot closes when the clock runs out.";
  }

  const own = Boolean(auction) && auction.seller === userId;
  const tools = $("seller-tools");
  tools.hidden = !isSeller() || !auction || (state === "live" && !own);
  $("end-now").hidden = state !== "live";
  $("end-now").textContent = hasBids(auction) ? "Sell now" : "End now";
  tools.dataset.single = String(state !== "live");
  if ($("remove-lot").dataset.armed !== "true") {
    $("remove-lot").textContent = state === "live" ? "Remove lot" : "Clear lot";
  }

  if (state === "live") {
    $("price").textContent = formatMoney(auction.currentBid);
    const leader = $("leader");
    if (!hasBids(auction)) {
      leader.textContent = "Opening bid. No bids yet.";
      leader.dataset.mine = "false";
    } else if (auction.highestBidder === userId) {
      leader.textContent = "You're the top bidder";
      leader.dataset.mine = "true";
    } else {
      leader.textContent = `Top bidder: ${auction.highestBidder}`;
      leader.dataset.mine = "false";
    }
    const bid = $("bid");
    const leading = hasBids(auction) && auction.highestBidder === userId;
    bid.disabled = bidding || leading;
    bid.textContent = leading ? "You're the top bidder" : `Bid ${formatMoney(minimumBid(auction))}`;
    $("custom-toggle").disabled = bidding || leading;
    $("custom-hint").textContent = `Your bid (${formatMoney(minimumBid(auction))} or more)`;
    $("custom-bid").placeholder = String(minimumBid(auction));
  }

  if (state === "sold") {
    const text = $("sold-text");
    if (isLegacy(auction)) {
      text.textContent = isSeller()
        ? "Left over from an earlier session. Clear it or open a new lot."
        : "Left over from an earlier session.";
    } else if (hasBids(auction)) {
      const winner = auction.highestBidder === userId ? "You" : auction.highestBidder;
      text.textContent = `${winner} won at ${formatMoney(auction.currentBid)}`;
    } else {
      text.textContent = "No bids. The lot did not sell.";
    }
    $("sold-stamp").hidden = isLegacy(auction);
    $("sold-stamp").textContent = hasBids(auction) ? "Sold" : "Unsold";
    $("start-lot").textContent = isLegacy(auction) ? "Open lot" : "Open next lot";
  } else if (state === "idle") {
    $("start-lot").textContent = "Open lot";
  }

  if (state !== cardState) {
    if (state === "sold" && cardState === "live" && isSeller()) $("lot-input").value = "";
    cardState = state;
  }
  renderClock(now);
}

function renderClock(now) {
  if (!auction || currentState(now) !== "live") return;
  const left = timeLeft(auction, now);
  $("timer-text").textContent = formatClock(left);
  const urgent = left <= 5000;
  $("timer").dataset.urgent = String(urgent);
  const total = Math.max(left, (auction.duration || 30) * 1000);
  $("progress").style.setProperty("--p", String(left / total));
}

function tick() {
  const now = serverNow();
  const state = currentState(now);
  if (state !== cardState) render();
  else renderClock(now);

  if (!auction || state !== "sold") return;
  if (auction.status === "sold" || now - auction.endsAt > SOLD_GRACE_MS) logSold(auction);
  if (isSeller() && auction.seller === userId && auction.status !== "sold" && now >= nextFinalizeAt) {
    nextFinalizeAt = now + 1000;
    rtm?.finalizeLot(auction).catch((error) => console.error(error));
  }
}

/* ---------- Video ---------- */

function ensurePlayer(id) {
  let player = document.getElementById(`player-${id}`);
  if (player) return player;
  player = document.createElement("div");
  player.className = "player";
  player.id = `player-${id}`;
  const video = document.createElement("div");
  video.className = "video";
  video.id = `video-${id}`;
  player.append(video);
  $("stage").append(player);
  syncStageEmpty();
  return player;
}

function removePlayer(id) {
  document.getElementById(`player-${id}`)?.remove();
  syncStageEmpty();
}

function syncStageEmpty() {
  $("stage-empty").hidden = $("stage").childElementCount > 0;
}

/* ---------- Tokens ---------- */

async function mint(uid) {
  const response = await fetch("/api/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel: channelName, userId, role, uid: uid ?? undefined }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(body.error || "token"), { code: body.error || "token" });
  }
  return body;
}

async function renew(kind, uid) {
  try {
    const issued = await mint(uid);
    return kind === "rtc" ? issued.rtcToken : issued.rtmToken;
  } catch (error) {
    console.error(error);
    toast("Could not renew the session token.", "warning");
    return null;
  }
}

function joinErrorMessage(error) {
  const reason = String(error?.reason ?? error?.code ?? error?.message ?? error ?? "");
  if (isStorageUnavailable(error)) {
    return "Signaling storage is still turning on for this project. Wait a minute and try again.";
  }
  if (reason === "config") return "The token server is not configured. Restart npm run dev.";
  if (reason === "user") return "Use letters, numbers, and spaces in your name.";
  if (reason === "channel") return "Use letters, numbers, and dashes in the room name.";
  if (/INVALID_TOKEN|TOKEN_EXPIRED|token/i.test(reason)) {
    return "The token was rejected. Try again.";
  }
  if (error?.name === "NotAllowedError" || /PERMISSION_DENIED|NotAllowed/i.test(reason)) {
    return "Allow camera and microphone access to host.";
  }
  if (/NOT_SUPPORTED|NotFound|DEVICE_NOT_FOUND/i.test(reason)) {
    return "No camera or microphone was found.";
  }
  return "Could not join the room. Check your connection and try again.";
}

/* ---------- Enter / leave ---------- */

async function enterFloor(event) {
  event.preventDefault();
  setBanner($("lobby-error"), "");
  const form = event.currentTarget;
  const displayName = $("display-name").value.trim();
  channelName = $("channel").value.trim();
  role = new FormData(form).get("role") === "auctioneer" ? "auctioneer" : "bidder";
  if (!displayName) {
    setBanner($("lobby-error"), "Add your name.");
    $("display-name").focus();
    return;
  }
  if (!channelName) {
    setBanner($("lobby-error"), "Add a room name.");
    $("channel").focus();
    return;
  }
  userId = toRtmUserId(displayName);
  saveSetup({ channel: channelName, displayName, role });

  const submit = $("enter");
  submit.disabled = true;
  submit.textContent = isSeller() ? "Starting camera…" : "Joining…";

  try {
    await syncClock();
    const issued = await mint();
    rtcUid = issued.uid;
    const [{ default: AgoraRTC }, { default: AgoraRTM }] = await Promise.all([
      import("agora-rtc-sdk-ng"),
      import("agora-rtm"),
    ]);
    AgoraRTC.onAutoplayFailed = () => {
      $("unmute").hidden = false;
    };

    const clientKey = `${issued.appId}|${userId}`;
    rtm = createRtmSession({
      RTM: AgoraRTM.RTM,
      client: rtmClients.get(clientKey),
      appId: issued.appId,
      userId,
      role,
      serverNow,
      onAuction,
      onChat: (message) => pushFeed({ kind: "chat", ...message }),
      onPresence: (presenceEvent) => {
        online = applyPresence(online, presenceEvent);
        online.add(userId);
        $("online-count").textContent = String(online.size);
      },
      onLinkState: (link) => {
        if (link.reasonCode === "SAME_UID_LOGIN") {
          leaveFloor().then(() =>
            setBanner($("lobby-error"), `Someone else joined as ${userId}. Pick a different name.`),
          );
        }
      },
      onStorageWait: () => {
        setBanner(
          $("lobby-error"),
          "Signaling storage is turning on. This can take a few minutes. Still trying.",
          "warning",
        );
      },
      fetchRtmToken: () => renew("rtm", rtcUid),
    });
    rtmClients.set(clientKey, rtm.client);

    rtc = createRtcSession({
      AgoraRTC,
      appId: issued.appId,
      onPublished: (user, mediaType) => {
        if (user.local) {
          ensurePlayer("local");
          user.videoTrack?.play?.("video-local");
          return;
        }
        if (mediaType === "video") ensurePlayer(user.uid);
      },
      onUnpublished: (user, mediaType) => {
        if (mediaType === "video") removePlayer(user.uid);
      },
      onLeft: (user) => removePlayer(user.uid),
      fetchRtcToken: ({ uid }) => renew("rtc", uid),
    });

    resetShow();
    await rtm.join({ channel: channelName, token: issued.rtmToken });
    showRoom();
    await rtc.join({ channel: channelName, token: issued.rtcToken, role, uid: issued.uid });
  } catch (error) {
    console.error(error);
    await teardown();
    setBanner($("lobby-error"), joinErrorMessage(error));
  } finally {
    submit.disabled = false;
    syncEnterLabel();
  }
}

function resetShow() {
  feed = [];
  soldLog = [];
  loggedSold = new Set();
  online = new Set([userId]);
  cardState = "";
  auction = null;
  $("online-count").textContent = "1";
}

function showRoom() {
  setBanner($("lobby-error"), "");
  $("online-count").textContent = String(online.size);
  $("channel-label").textContent = channelName;
  $("rail").hidden = !isSeller();
  $("stage-empty-text").textContent = isSeller() ? "Starting your camera…" : "Waiting for the host to go on camera";
  renderFeed();
  renderSoldList();
  render();
  $("lobby").hidden = true;
  $("room").hidden = false;
  document.body.classList.add("in-show");
  clearInterval(ticker);
  ticker = setInterval(tick, 200);
}

async function teardown() {
  clearInterval(ticker);
  ticker = null;
  const rtcSession = rtc;
  const rtmSession = rtm;
  rtc = null;
  rtm = null;
  await rtcSession?.leave?.().catch((error) => console.error(error));
  await rtmSession?.leave?.().catch((error) => console.error(error));
  auction = null;
  rtcUid = null;
  bidding = false;
  $("stage").replaceChildren();
  syncStageEmpty();
  $("unmute").hidden = true;
  $("toast").hidden = true;
  $("room").hidden = true;
  $("lobby").hidden = false;
  document.body.classList.remove("in-show");
}

async function leaveFloor() {
  await teardown();
  $("enter").focus();
}

/* ---------- Actions ---------- */

const BID_ERRORS = {
  "no-lot": "Wait for the host to open a lot.",
  ended: "Bidding is closed on this lot.",
  seller: "Hosts cannot bid on their own lots.",
  leading: "You already have the top bid.",
  invalid: "Enter a whole dollar amount.",
  outbid: "Someone bid first. Try again at the new price.",
};

async function place(amount) {
  if (bidding || !rtm) return;
  bidding = true;
  render();
  try {
    await rtm.placeBid({ price: amount, auction });
    closeCustom();
  } catch (error) {
    const message =
      error.code === "too-low"
        ? `Bid at least ${formatMoney(minimumBid(auction))}.`
        : BID_ERRORS[error.code] ?? "The bid did not go through.";
    toast(message, error.code === "outbid" || error.code === "too-low" ? "warning" : "danger");
  } finally {
    bidding = false;
    render();
  }
}

function openCustom() {
  $("custom-form").hidden = false;
  $("custom-toggle").setAttribute("aria-expanded", "true");
  $("custom-bid").value = "";
  $("custom-bid").focus();
}

function closeCustom() {
  $("custom-form").hidden = true;
  $("custom-toggle").setAttribute("aria-expanded", "false");
}

function syncEnterLabel() {
  const seller = document.querySelector('input[name="role"]:checked')?.value === "auctioneer";
  $("enter").textContent = seller ? "Enter as host" : "Enter as bidder";
}

async function toggleTrack(button, setter) {
  const enabled = button.getAttribute("aria-pressed") !== "true";
  try {
    await setter(enabled);
    button.setAttribute("aria-pressed", String(enabled));
  } catch (error) {
    console.error(error);
    toast("That device did not respond.", "danger");
  }
}

function bind() {
  const saved = loadSetup();
  if (saved.channel) $("channel").value = saved.channel;
  if (saved.displayName) $("display-name").value = saved.displayName;
  if (saved.role) {
    const input = document.querySelector(`input[name="role"][value="${CSS.escape(saved.role)}"]`);
    if (input) input.checked = true;
  }
  syncEnterLabel();
  for (const input of document.querySelectorAll('input[name="role"]')) {
    input.addEventListener("change", syncEnterLabel);
  }

  syncClock().catch((error) => {
    console.error(error);
    setBanner($("lobby-error"), "The token server is not reachable. Start the app with npm run dev.");
  });

  $("join-form").addEventListener("submit", enterFloor);
  $("leave").addEventListener("click", leaveFloor);
  $("unmute").addEventListener("click", () => {
    $("unmute").hidden = true;
  });

  $("bid").addEventListener("click", () => {
    if (auction) place(minimumBid(auction));
  });
  $("custom-toggle").addEventListener("click", () => {
    if ($("custom-form").hidden) openCustom();
    else closeCustom();
  });
  $("custom-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = $("custom-bid").value.trim();
    if (!/^\d+$/.test(raw)) {
      toast(BID_ERRORS.invalid, "warning");
      return;
    }
    place(Number(raw));
  });

  $("chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("chat-input");
    const text = input.value;
    if (!text.trim() || !rtm) return;
    input.value = "";
    try {
      await rtm.sendChat(text);
    } catch (error) {
      console.error(error);
      input.value = text;
      toast("Message did not send.", "danger");
    }
  });

  $("lot-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!rtm) return;
    const button = $("start-lot");
    button.disabled = true;
    try {
      await rtm.openLot({
        name: $("lot-input").value,
        startingPrice: $("opening-price").value.trim(),
        duration: new FormData(event.currentTarget).get("duration"),
      });
    } catch (error) {
      console.error(error);
      const message = {
        name: "Name the lot.",
        invalid: "The starting bid must be a whole dollar amount above zero.",
        duration: "Pick a timer.",
        busy: "Another host has a lot open in this room.",
      }[error.code] ?? "The lot did not open. Try again.";
      toast(message, "danger");
    } finally {
      button.disabled = false;
    }
  });

  $("end-now").addEventListener("click", async () => {
    if (!rtm || !auction) return;
    const button = $("end-now");
    button.disabled = true;
    try {
      await rtm.endNow(auction);
    } catch (error) {
      console.error(error);
      toast(error.code === "changed" ? "A bid just landed. Check the price and try again." : "Could not close the lot.", "warning");
    } finally {
      button.disabled = false;
    }
  });

  let disarm = null;
  const removeButton = $("remove-lot");
  const resetRemove = () => {
    clearTimeout(disarm);
    removeButton.dataset.armed = "false";
    render();
  };
  removeButton.addEventListener("click", async () => {
    if (!rtm || !auction) return;
    const live = currentState() === "live";
    if (live && removeButton.dataset.armed !== "true") {
      removeButton.dataset.armed = "true";
      removeButton.textContent = "Tap again to remove";
      clearTimeout(disarm);
      disarm = setTimeout(resetRemove, 3000);
      return;
    }
    clearTimeout(disarm);
    removeButton.disabled = true;
    try {
      await rtm.removeLot(auction);
    } catch (error) {
      console.error(error);
      const message = {
        busy: "Another host's lot is open. You can clear it once it closes.",
        changed: "The lot just changed. Try again.",
      }[error.code] ?? "Could not remove the lot.";
      toast(message, "warning");
    } finally {
      removeButton.disabled = false;
      resetRemove();
    }
  });

  $("clear-sold").addEventListener("click", () => {
    soldLog = [];
    renderSoldList();
  });

  $("mic").addEventListener("click", () => toggleTrack($("mic"), (on) => rtc.setMicEnabled(on)));
  $("camera").addEventListener("click", () => toggleTrack($("camera"), (on) => rtc.setCameraEnabled(on)));
}

bind();
