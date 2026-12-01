import agoraToken from "agora-token";

const { RtcRole, RtcTokenBuilder, RtmTokenBuilder } = agoraToken;

const TOKEN_TTL_SECONDS = 3600;
const MAX_UID = 2147483647;

const CHANNEL_PATTERN = /^[A-Za-z0-9 !#$%&()+-:;<=>?@[\]^_{}|~,.]+$/;
const USER_PATTERN = CHANNEL_PATTERN;

/**
 * Mint the two client tokens for one person.
 * The RTC token is bound to a numeric uid. The RTM token is bound to the
 * display-name user id. Those identities stay different on purpose: the bid
 * leaderboard shows the name, and the video uid only has to match its token.
 * Bidders get the subscriber role so they cannot publish.
 */
export function issueTokens(
  { appId, appCertificate, channel, userId, role, uid },
  random = Math.random,
) {
  if (!appId || !appCertificate) {
    const error = new Error("config");
    error.code = "config";
    throw error;
  }
  const channelName = String(channel ?? "").trim();
  if (!channelName || channelName.length > 64 || !CHANNEL_PATTERN.test(channelName)) {
    const error = new Error("channel");
    error.code = "channel";
    throw error;
  }
  const account = String(userId ?? "");
  if (!account || account.length > 64 || account === "null" || !USER_PATTERN.test(account)) {
    const error = new Error("user");
    error.code = "user";
    throw error;
  }
  if (role !== "auctioneer" && role !== "bidder") {
    const error = new Error("role");
    error.code = "role";
    throw error;
  }

  const numericUid = uid == null ? Math.floor(random() * (MAX_UID - 1)) + 1 : Number(uid);
  if (!Number.isInteger(numericUid) || numericUid < 1 || numericUid > MAX_UID) {
    const error = new Error("uid");
    error.code = "uid";
    throw error;
  }

  const rtcRole = role === "auctioneer" ? RtcRole.PUBLISHER : RtcRole.SUBSCRIBER;
  const rtcToken = RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    numericUid,
    rtcRole,
    TOKEN_TTL_SECONDS,
    TOKEN_TTL_SECONDS,
  );
  const rtmToken = RtmTokenBuilder.buildToken(appId, appCertificate, account, TOKEN_TTL_SECONDS);

  return {
    appId,
    uid: numericUid,
    rtcToken,
    rtmToken,
    expireSeconds: TOKEN_TTL_SECONDS,
  };
}
