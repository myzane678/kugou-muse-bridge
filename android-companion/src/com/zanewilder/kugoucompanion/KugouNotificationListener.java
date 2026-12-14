package com.zanewilder.kugoucompanion;

import android.content.ComponentName;
import android.content.Context;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.os.SystemClock;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;

import org.json.JSONObject;

import java.util.List;

public class KugouNotificationListener extends NotificationListenerService {
    public static final String KUGOU_PKG = "com.kugou.android.lite";

    private static volatile KugouNotificationListener instance;

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        instance = this;
    }

    @Override
    public void onListenerDisconnected() {
        if (instance == this) {
            instance = null;
        }
        super.onListenerDisconnected();
    }

    public static boolean isConnected() {
        return instance != null;
    }

    public static MediaController findKugouController(Context ctx) {
        try {
            MediaSessionManager mgr = (MediaSessionManager) ctx.getSystemService(Context.MEDIA_SESSION_SERVICE);
            if (mgr == null) return null;
            ComponentName comp = new ComponentName(ctx, KugouNotificationListener.class);
            List<MediaController> controllers = mgr.getActiveSessions(comp);
            if (controllers == null) return null;
            MediaController fallback = null;
            for (MediaController mc : controllers) {
                if (KUGOU_PKG.equals(mc.getPackageName())) {
                    PlaybackState ps = mc.getPlaybackState();
                    if (ps != null && ps.getState() == PlaybackState.STATE_PLAYING) {
                        return mc;
                    }
                    if (fallback == null) {
                        fallback = mc;
                    }
                }
            }
            return fallback;
        } catch (SecurityException e) {
            return null;
        }
    }

    public static String stateName(int code) {
        switch (code) {
            case PlaybackState.STATE_NONE: return "none";
            case PlaybackState.STATE_STOPPED: return "stopped";
            case PlaybackState.STATE_PAUSED: return "paused";
            case PlaybackState.STATE_PLAYING: return "playing";
            case PlaybackState.STATE_FAST_FORWARDING: return "fast_forwarding";
            case PlaybackState.STATE_REWINDING: return "rewinding";
            case PlaybackState.STATE_BUFFERING: return "buffering";
            case PlaybackState.STATE_ERROR: return "error";
            case PlaybackState.STATE_CONNECTING: return "connecting";
            case PlaybackState.STATE_SKIPPING_TO_PREVIOUS: return "skipping_to_previous";
            case PlaybackState.STATE_SKIPPING_TO_NEXT: return "skipping_to_next";
            default: return String.valueOf(code);
        }
    }

    public static JSONObject readKugouSnapshot(Context ctx) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("listenerConnected", isConnected());
            obj.put("capturedAtMs", System.currentTimeMillis());
            MediaController mc = findKugouController(ctx);
            if (mc == null) {
                // Fallback: try reading active Kugou notification if MediaSession absent
                if (instance != null) {
                    try {
                        StatusBarNotification[] sbns = instance.getActiveNotifications();
                        if (sbns != null) {
                            for (StatusBarNotification sbn : sbns) {
                                if (KUGOU_PKG.equals(sbn.getPackageName()) && sbn.getNotification() != null && sbn.getNotification().extras != null) {
                                    CharSequence t = sbn.getNotification().extras.getCharSequence("android.title");
                                    CharSequence a = sbn.getNotification().extras.getCharSequence("android.text");
                                    if (!TextUtils.isEmpty(t)) {
                                        obj.put("hasSession", false);
                                        obj.put("fromNotification", true);
                                        obj.put("state", "unknown");
                                        obj.put("playing", false);
                                        obj.put("title", t.toString());
                                        obj.put("artist", a != null ? a.toString() : JSONObject.NULL);
                                        return obj;
                                    }
                                }
                            }
                        }
                    } catch (Throwable ignored) {}
                }
                obj.put("hasSession", false);
                obj.put("state", "inactive");
                obj.put("playing", false);
                return obj;
            }

            PlaybackState ps = mc.getPlaybackState();
            MediaMetadata meta = mc.getMetadata();

            int stateCode = ps != null ? ps.getState() : PlaybackState.STATE_NONE;
            long positionMs = ps != null ? Math.max(0L, ps.getPosition()) : 0L;
            if (ps != null && stateCode == PlaybackState.STATE_PLAYING && ps.getLastPositionUpdateTime() > 0) {
                long delta = SystemClock.elapsedRealtime() - ps.getLastPositionUpdateTime();
                float speed = ps.getPlaybackSpeed() > 0f ? ps.getPlaybackSpeed() : 1.0f;
                if (delta >= 0 && delta < 3600000L) {
                    positionMs += Math.round(delta * speed);
                }
            }

            String title = null;
            String artist = null;
            String album = null;
            long durationMs = 0L;
            if (meta != null) {
                title = meta.getString(MediaMetadata.METADATA_KEY_TITLE);
                if (TextUtils.isEmpty(title)) title = meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE);
                artist = meta.getString(MediaMetadata.METADATA_KEY_ARTIST);
                if (TextUtils.isEmpty(artist)) artist = meta.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST);
                album = meta.getString(MediaMetadata.METADATA_KEY_ALBUM);
                durationMs = Math.max(0L, meta.getLong(MediaMetadata.METADATA_KEY_DURATION));
            }

            obj.put("hasSession", true);
            obj.put("stateCode", stateCode);
            obj.put("state", stateName(stateCode));
            obj.put("playing", stateCode == PlaybackState.STATE_PLAYING);
            obj.put("title", !TextUtils.isEmpty(title) ? title : JSONObject.NULL);
            obj.put("artist", !TextUtils.isEmpty(artist) ? artist : JSONObject.NULL);
            obj.put("album", !TextUtils.isEmpty(album) ? album : JSONObject.NULL);
            obj.put("positionMs", positionMs);
            obj.put("durationMs", durationMs > 0 ? durationMs : JSONObject.NULL);
        } catch (Throwable t) {
            try {
                obj.put("error", t.getMessage());
            } catch (Throwable ignored) {}
        }
        return obj;
    }
}
