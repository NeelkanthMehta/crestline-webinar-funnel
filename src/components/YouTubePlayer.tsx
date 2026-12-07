import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

interface YouTubePlayerInstance {
  destroy(): void;
  getCurrentTime(): number;
  getDuration(): number;
  getIframe(): HTMLIFrameElement;
  mute(): void;
  playVideo(): void;
  setVolume(volume: number): void;
  unMute(): void;
}

interface YouTubePlayerEvent {
  data: number;
  target: YouTubePlayerInstance;
}

interface YouTubeApi {
  PlayerState: {
    ENDED: number;
    PLAYING: number;
  };
  Player: new (
    element: HTMLElement,
    options: {
      videoId: string;
      playerVars: Record<string, number>;
      events: {
        onReady: (event: YouTubePlayerEvent) => void;
        onStateChange: (event: YouTubePlayerEvent) => void;
        onError: () => void;
      };
    }
  ) => YouTubePlayerInstance;
}

declare global {
  interface Window {
    YT?: YouTubeApi;
    onYouTubeIframeAPIReady?: () => void;
  }
}

export interface YouTubePlayerHandle {
  unmute(): void;
}

interface YouTubePlayerProps {
  videoId: string;
  title: string;
  onPlay: () => void;
  onProgress: (currentTime: number, duration: number) => void;
  onEnded: (duration: number) => void;
  onMutedChange: (muted: boolean) => void;
  onError: () => void;
}

let youtubeApiPromise: Promise<YouTubeApi> | null = null;

function loadYouTubeApi(): Promise<YouTubeApi> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (youtubeApiPromise) return youtubeApiPromise;

  const apiPromise = new Promise<YouTubeApi>((resolve, reject) => {
    const previousReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previousReady?.();
      if (window.YT?.Player) resolve(window.YT);
      else reject(new Error('YouTube player API did not initialize.'));
    };

    let script = document.querySelector<HTMLScriptElement>(
      'script[src="https://www.youtube.com/iframe_api"]'
    );
    if (!script) {
      script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      document.head.appendChild(script);
    }
    script.onerror = () => reject(new Error('YouTube player API failed to load.'));
  }).catch((error: unknown) => {
    youtubeApiPromise = null;
    throw error;
  });

  youtubeApiPromise = apiPromise;
  return apiPromise;
}

const YouTubePlayer = forwardRef<YouTubePlayerHandle, YouTubePlayerProps>(function YouTubePlayer(
  { videoId, title, onPlay, onProgress, onEnded, onMutedChange, onError },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YouTubePlayerInstance | null>(null);
  const callbacksRef = useRef({ onPlay, onProgress, onEnded, onMutedChange, onError });

  useEffect(() => {
    callbacksRef.current = { onPlay, onProgress, onEnded, onMutedChange, onError };
  }, [onPlay, onProgress, onEnded, onMutedChange, onError]);

  useImperativeHandle(
    ref,
    () => ({
      unmute() {
        playerRef.current?.unMute();
        playerRef.current?.setVolume(100);
        callbacksRef.current.onMutedChange(false);
      },
    }),
    []
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let progressTimer: number | undefined;
    const clearProgressTimer = () => {
      if (progressTimer !== undefined) {
        window.clearInterval(progressTimer);
        progressTimer = undefined;
      }
    };
    const reportProgress = (player: YouTubePlayerInstance) => {
      const currentTime = player.getCurrentTime();
      const duration = player.getDuration();
      if (Number.isFinite(currentTime) && Number.isFinite(duration) && duration > 0) {
        callbacksRef.current.onProgress(currentTime, duration);
      }
    };

    void loadYouTubeApi()
      .then((youtube) => {
        if (disposed) return;
        playerRef.current = new youtube.Player(container, {
          videoId,
          playerVars: { autoplay: 1, controls: 1, playsinline: 1, rel: 0 },
          events: {
            onReady: (event) => {
              event.target.getIframe().title = title;
              event.target.mute();
              callbacksRef.current.onMutedChange(true);
              event.target.playVideo();
            },
            onStateChange: (event) => {
              if (event.data === youtube.PlayerState.PLAYING) {
                callbacksRef.current.onPlay();
                reportProgress(event.target);
                if (progressTimer === undefined) {
                  progressTimer = window.setInterval(() => reportProgress(event.target), 500);
                }
              } else {
                clearProgressTimer();
              }

              if (event.data === youtube.PlayerState.ENDED) {
                callbacksRef.current.onEnded(event.target.getDuration());
              }
            },
            onError: () => callbacksRef.current.onError(),
          },
        });
      })
      .catch(() => {
        if (!disposed) callbacksRef.current.onError();
      });

    return () => {
      disposed = true;
      clearProgressTimer();
      playerRef.current?.destroy();
      playerRef.current = null;
    };
  }, [videoId, title]);

  return <div ref={containerRef} className="w-full h-full" />;
});

export default YouTubePlayer;