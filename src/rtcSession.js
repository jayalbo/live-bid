/**
 * Live-broadcast RTC session. The auctioneer is the host and publishes
 * camera + microphone. Bidders join as audience and only subscribe.
 * Event handlers are registered before join.
 */
export function createRtcSession({
  AgoraRTC,
  appId,
  onPublished,
  onUnpublished,
  onLeft,
  fetchRtcToken,
}) {
  const client = AgoraRTC.createClient({ mode: "live", codec: "vp8" });
  let audioTrack = null;
  let videoTrack = null;
  let channelName = "";
  let uid = null;

  client.on("user-published", async (user, mediaType) => {
    try {
      await client.subscribe(user, mediaType);
    } catch (error) {
      // The publisher left before the subscribe landed. Their next publish retries.
      console.warn("subscribe skipped", user.uid, mediaType, error?.code ?? error);
      return;
    }
    // The UI creates #video-${uid} inside this callback, before play.
    onPublished?.(user, mediaType);
    if (mediaType === "video") user.videoTrack?.play?.(`video-${user.uid}`);
    if (mediaType === "audio") user.audioTrack?.play?.();
  });

  client.on("user-unpublished", (user, mediaType) => {
    onUnpublished?.(user, mediaType);
  });

  client.on("user-left", (user) => {
    onLeft?.(user);
  });

  client.on("token-privilege-will-expire", async () => {
    const token = await fetchRtcToken?.({ channel: channelName, uid });
    if (token) await client.renewToken(token);
  });

  function closeLocalTracks() {
    audioTrack?.stop();
    audioTrack?.close();
    videoTrack?.stop();
    videoTrack?.close();
    audioTrack = null;
    videoTrack = null;
  }

  async function join({ channel, token, role, uid: requestedUid = null }) {
    channelName = channel;
    const clientRole = role === "auctioneer" ? "host" : "audience";
    await client.setClientRole(clientRole);
    uid = await client.join(appId, channel, token || null, requestedUid);

    if (clientRole !== "host") return uid;

    try {
      [audioTrack, videoTrack] = await AgoraRTC.createMicrophoneAndCameraTracks(
        { encoderConfig: "speech_standard" },
        { encoderConfig: "720p_1" },
      );
      await client.publish([audioTrack, videoTrack]);
    } catch (error) {
      closeLocalTracks();
      await client.leave();
      uid = null;
      throw error;
    }

    onPublished?.({ uid, videoTrack, audioTrack, local: true }, "video");
    return uid;
  }

  async function setMicEnabled(enabled) {
    await audioTrack?.setEnabled(enabled);
  }

  async function setCameraEnabled(enabled) {
    await videoTrack?.setEnabled(enabled);
  }

  async function leave() {
    closeLocalTracks();
    await client.leave();
    uid = null;
    channelName = "";
  }

  return {
    join,
    leave,
    setMicEnabled,
    setCameraEnabled,
    client,
    getLocalVideoTrack: () => videoTrack,
  };
}
