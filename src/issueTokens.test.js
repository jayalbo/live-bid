import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("agora-token", () => ({
  default: {
    RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 },
    RtcTokenBuilder: { buildTokenWithUid: vi.fn(() => "rtc-token") },
    RtmTokenBuilder: { buildToken: vi.fn(() => "rtm-token") },
  },
}));

import agoraToken from "agora-token";
import { issueTokens } from "./issueTokens.js";

const base = {
  appId: "app-id",
  appCertificate: "certificate",
  channel: "BiddingRootChannel",
  userId: "Alex Rivera",
};

describe("issueTokens", () => {
  beforeEach(() => {
    agoraToken.RtcTokenBuilder.buildTokenWithUid.mockClear();
    agoraToken.RtmTokenBuilder.buildToken.mockClear();
  });

  it("gives the auctioneer a publisher token and the bidder a subscriber token", () => {
    issueTokens({ ...base, role: "auctioneer", uid: 42 });
    expect(agoraToken.RtcTokenBuilder.buildTokenWithUid).toHaveBeenCalledWith(
      "app-id",
      "certificate",
      "BiddingRootChannel",
      42,
      agoraToken.RtcRole.PUBLISHER,
      3600,
      3600,
    );

    issueTokens({ ...base, role: "bidder", uid: 7 });
    expect(agoraToken.RtcTokenBuilder.buildTokenWithUid).toHaveBeenLastCalledWith(
      "app-id",
      "certificate",
      "BiddingRootChannel",
      7,
      agoraToken.RtcRole.SUBSCRIBER,
      3600,
      3600,
    );
  });

  it("binds the RTM token to the display name, not the RTC uid", () => {
    const issued = issueTokens({ ...base, role: "bidder", uid: 7 });
    expect(agoraToken.RtmTokenBuilder.buildToken).toHaveBeenCalledWith(
      "app-id",
      "certificate",
      "Alex Rivera",
      3600,
    );
    expect(issued).toMatchObject({
      appId: "app-id",
      uid: 7,
      rtcToken: "rtc-token",
      rtmToken: "rtm-token",
      expireSeconds: 3600,
    });
  });

  it("assigns a positive uid when the client does not have one yet", () => {
    const issued = issueTokens({ ...base, role: "bidder" }, () => 0);
    expect(issued.uid).toBe(1);
    expect(agoraToken.RtcTokenBuilder.buildTokenWithUid).toHaveBeenCalledWith(
      "app-id",
      "certificate",
      "BiddingRootChannel",
      1,
      agoraToken.RtcRole.SUBSCRIBER,
      3600,
      3600,
    );
  });

  it("refuses to mint without a certificate or with a uid the token cannot carry", () => {
    expect(() => issueTokens({ ...base, appCertificate: "", role: "bidder" })).toThrow(
      expect.objectContaining({ code: "config" }),
    );
    expect(() => issueTokens({ ...base, role: "bidder", uid: 0 })).toThrow(
      expect.objectContaining({ code: "uid" }),
    );
    expect(agoraToken.RtcTokenBuilder.buildTokenWithUid).not.toHaveBeenCalled();
  });
});
