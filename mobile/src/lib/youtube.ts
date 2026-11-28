/**
 * YouTube playback plumbing.
 *
 * The archive's episodes are YouTube videos, so the app embeds the official player rather than
 * extracting streams. Two rules learned the hard way and encoded here:
 *  1. The embed must send a real Referer, or YouTube refuses to play
 *     ("embedder.identity.missing.referrer", player error 153). On Android we load the player
 *     inside a document whose base URL is classictvpakistan.com and let the browser set the
 *     referrer; on web the iframe carries referrerPolicy explicitly.
 *  2. On old Android WebViews the embed can still fail, so every player screen keeps a visible
 *     "Watch on YouTube" escape hatch.
 */

import { Linking, Platform } from "react-native";
import { SITE_ORIGIN } from "./api";

const ORIGIN = SITE_ORIGIN;

/** YouTube's own thumbnail endpoints — the archive rows are YouTube uploads. */
export function youtubeThumbnailUrl(videoId: string, quality: "mqdefault" | "hqdefault" | "maxresdefault" = "mqdefault"): string {
  return `https://i.ytimg.com/vi/${videoId}/${quality}.jpg`;
}

/**
 * Listens for the real YouTube iframe events (enablejsapi=1) and reports them to the
 * React Native WebView bridge. `onError`/`onHttpError` only see navigation failures, so
 * without this a YouTube-side failure (error 153, bad referrer) leaves a black screen.
 * The timeout is a second net: some old TV WebViews never emit onReady at all.
 */
export const playerMonitorScript = `(function () {
  var ready = false;
  function send(msg) {
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(msg);
      }
    } catch (e) {}
  }
  window.addEventListener("message", function (event) {
    var origin = String((event && event.origin) || "");
    if (origin.indexOf("youtube.com") < 0) return;
    var data = event && event.data;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (e) { return; }
    }
    if (!data || typeof data !== "object") return;
    var name = String(data.event || "");
    if (name === "onReady" || (name === "infoDelivery" && data.info && data.info.playerState >= 1)) {
      if (!ready) { ready = true; send("yt:ready"); }
    } else if (name === "onStateChange" && data.info === 0) {
      send("yt:ended");
    } else if (name === "onError") {
      send("yt:error:" + String(data.info || "unknown"));
    }
  });
  setTimeout(function () { if (!ready) send("yt:timeout"); }, 10000);
})();`;

export function embedUrl(videoId: string, opts?: { autoplay?: boolean; origin?: string }): string {
  const params = new URLSearchParams({
    rel: "0",
    playsinline: "1",
    enablejsapi: "1",
    origin: opts?.origin ?? ORIGIN,
  });
  if (opts?.autoplay) params.set("autoplay", "1");
  return `https://www.youtube.com/embed/${videoId}?${params.toString()}`;
}

export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** Canonical share link — the same URL shape the site publishes and Google indexes. */
export function shareUrl(dramaId: number): string {
  return `${ORIGIN}/watch?id=${dramaId}`;
}

/** The document loaded by the native WebView player. */
export function playerHtml(videoId: string): string {
  const src = embedUrl(videoId, { autoplay: true });
  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="referrer" content="strict-origin-when-cross-origin" />
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
    <style>
      html, body { margin: 0; padding: 0; height: 100%; background: #000; overflow: hidden; }
      iframe { position: absolute; top: 0; left: 0; width: 100%; height: 100%; border: 0; }
    </style>
  </head>
  <body>
    <iframe
      src="${src}"
      title="Episode player"
      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
      allowfullscreen
      referrerpolicy="strict-origin-when-cross-origin"
      frameborder="0"
    ></iframe>
  </body>
</html>`;
}

/**
 * Hand playback to the YouTube app when it is installed, and to the browser when it is not.
 * Used by the player's fallback and by the "Watch on YouTube" action.
 */
export async function openInYouTube(videoId: string): Promise<void> {
  if (Platform.OS === "web") {
    if (typeof window !== "undefined") window.open(watchUrl(videoId), "_blank", "noopener,noreferrer");
    return;
  }
  try {
    await Linking.openURL(`vnd.youtube:${videoId}`);
  } catch {
    try {
      await Linking.openURL(watchUrl(videoId));
    } catch {
      // Nothing else we can do; the caller shows the link instead.
    }
  }
}

export async function openUrl(url: string): Promise<void> {
  if (Platform.OS === "web") {
    if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  try {
    await Linking.openURL(url);
  } catch {
    // ignore
  }
}
