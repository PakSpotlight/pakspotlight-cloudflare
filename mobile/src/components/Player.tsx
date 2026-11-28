import { forwardRef, useCallback, useImperativeHandle, useMemo, useRef } from "react";
import { StyleSheet } from "react-native";
import { WebView, WebViewMessageEvent } from "react-native-webview";
import { SITE_ORIGIN } from "../lib/api";
import { openInYouTube, playerHtml } from "../lib/youtube";

export type PlayerProgress = { currentTime: number; duration: number; state: number };
export type PlayerHandle = {
  seekBy: (seconds: number) => void;
  seekTo: (seconds: number) => void;
  playPause: () => void;
};

type Props = {
  videoId: string;
  onError?: (message?: string) => void;
  onProgress?: (progress: PlayerProgress) => void;
  onReady?: () => void;
  onEnded?: () => void;
};

/**
 * Official YouTube IFrame player with a small React Native bridge. The bridge powers the
 * on-screen TV controls (play/pause, ±10s seek, progress, resume) without a native TV fork.
 */
export const Player = forwardRef<PlayerHandle, Props>(function Player(
  { videoId, onError, onProgress, onReady, onEnded }, forwardedRef
) {
  const webViewRef = useRef<WebView>(null);
  const source = useMemo(() => ({ html: playerHtml(videoId), baseUrl: SITE_ORIGIN }), [videoId]);

  const command = useCallback((name: string, value?: number) => {
    const payload = JSON.stringify(name);
    const amount = value == null ? "undefined" : String(value);
    webViewRef.current?.injectJavaScript(
      `window.__ctvPlayerCommand && window.__ctvPlayerCommand(${payload}, ${amount}); true;`
    );
  }, []);

  useImperativeHandle(forwardedRef, () => ({
    seekBy: (seconds) => command("seekBy", seconds),
    seekTo: (seconds) => command("seekTo", seconds),
    playPause: () => command("playPause"),
  }), [command]);

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const message = JSON.parse(event.nativeEvent.data);
      if (message.type === "ready") onReady?.();
      else if (message.type === "progress") {
        onProgress?.({
          currentTime: Number(message.currentTime) || 0,
          duration: Number(message.duration) || 0,
          state: Number(message.state) || 0,
        });
      } else if (message.type === "state" && Number(message.state) === 0) {
        onEnded?.();
      } else if (message.type === "error") onError?.(`YouTube player error ${message.code}`);
    } catch {
      // Ignore unrelated messages from the embedded document.
    }
  };

  return (
    <WebView
      ref={webViewRef}
      style={styles.webview}
      focusable={false}
      source={source}
      originWhitelist={["https://*", "http://*"]}
      javaScriptEnabled
      domStorageEnabled
      allowsFullscreenVideo={false}
      scrollEnabled={false}
      allowsInlineMediaPlayback
      mediaPlaybackRequiresUserAction={false}
      setSupportMultipleWindows={false}
      onMessage={handleMessage}
      onError={() => onError?.()}
      onHttpError={() => onError?.()}
      onShouldStartLoadWithRequest={(request) => {
        const url = request.url || "";
        if (url.includes("youtube.com/watch") || url.includes("m.youtube.com/watch") || url.includes("youtu.be/")) {
          void openInYouTube(videoId);
          return false;
        }
        return true;
      }}
    />
  );
});

const styles = StyleSheet.create({
  webview: { flex: 1, backgroundColor: "#000" },
});
