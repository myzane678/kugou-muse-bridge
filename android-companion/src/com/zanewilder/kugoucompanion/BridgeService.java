package com.zanewilder.kugoucompanion;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.media.session.MediaController;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.IBinder;
import android.view.KeyEvent;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;

public class BridgeService extends Service {
    private static final String CHANNEL_ID = "kugou_companion_channel";
    public static volatile String lastBridgeStatus = "初始化中...";
    public static volatile String activeBaseUrl = null;
    public static volatile JSONObject lastSnapshot = null;

    private volatile boolean running = false;
    private Thread stateThread;
    private Thread cmdThread;

    @Override
    public void onCreate() {
        super.onCreate();
        startForegroundNotification();
        running = true;

        stateThread = new Thread(this::stateLoop, "companion-state");
        stateThread.setDaemon(true);
        stateThread.start();

        cmdThread = new Thread(this::commandLoop, "companion-cmd");
        cmdThread.setDaemon(true);
        cmdThread.start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && "reconnect".equals(intent.getAction())) {
            activeBaseUrl = null;
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (stateThread != null) stateThread.interrupt();
        if (cmdThread != null) cmdThread.interrupt();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startForegroundNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "酷狗伴生桥接服务",
                    NotificationManager.IMPORTANCE_LOW
            );
            nm.createNotificationChannel(ch);
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        Notification n = b
                .setContentTitle("酷狗伴生桥接运行中")
                .setContentText("正在将手机酷狗播放状态同步至云端 Muse")
                .setSmallIcon(android.R.drawable.ic_media_play)
                .build();
        startForeground(1001, n);
    }

    private String resolveBaseUrl() {
        String current = activeBaseUrl;
        if (current != null) return current;
        List<String> candidates = BridgeConfig.getCandidateUrls(this);
        for (String base : candidates) {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(base + "/companion/health").openConnection();
                conn.setConnectTimeout(2500);
                conn.setReadTimeout(2500);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("X-Companion-Token", BuildSecrets.COMPANION_TOKEN);
                int code = conn.getResponseCode();
                conn.disconnect();
                if (code == 200) {
                    activeBaseUrl = base;
                    return base;
                }
            } catch (Throwable ignored) {}
        }
        return null;
    }

    private String httpRequest(String urlStr, String method, String jsonBody, int readTimeoutMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(4000);
        conn.setReadTimeout(readTimeoutMs);
        conn.setRequestMethod(method);
        conn.setRequestProperty("X-Companion-Token", BuildSecrets.COMPANION_TOKEN);
        if (jsonBody != null) {
            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
        }
        int code = conn.getResponseCode();
        InputStream is = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
        String resp = "";
        if (is != null) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) >= 0) {
                bos.write(buf, 0, n);
            }
            resp = bos.toString("UTF-8");
            is.close();
        }
        conn.disconnect();
        if (code < 200 || code >= 300) {
            throw new RuntimeException("HTTP " + code + ": " + resp);
        }
        return resp;
    }

    private void stateLoop() {
        String lastFingerprint = "";
        long lastPushMs = 0L;
        while (running) {
            try {
                JSONObject snap = KugouNotificationListener.readKugouSnapshot(this);
                lastSnapshot = snap;
                String base = resolveBaseUrl();
                if (base == null) {
                    lastBridgeStatus = "未连接到桥接服务器（请检查网络）";
                    Thread.sleep(2500);
                    continue;
                }

                boolean playing = snap.optBoolean("playing", false);
                String fp = snap.optBoolean("listenerConnected", false) + "|"
                        + snap.optString("state", "") + "|"
                        + snap.optString("title", "") + "|"
                        + snap.optString("artist", "");
                long now = System.currentTimeMillis();
                long interval = playing ? 4000L : 10000L;

                if (!fp.equals(lastFingerprint) || (now - lastPushMs) >= interval) {
                    httpRequest(base + "/companion/state", "POST", snap.toString(), 5000);
                    lastFingerprint = fp;
                    lastPushMs = now;
                    lastBridgeStatus = "已连接：" + base;
                }
                Thread.sleep(1000);
            } catch (InterruptedException e) {
                break;
            } catch (Throwable t) {
                activeBaseUrl = null;
                lastBridgeStatus = "连接异常：" + t.getMessage();
                try {
                    Thread.sleep(2500);
                } catch (InterruptedException ie) {
                    break;
                }
            }
        }
    }

    private void commandLoop() {
        while (running) {
            try {
                String base = resolveBaseUrl();
                if (base == null) {
                    Thread.sleep(2000);
                    continue;
                }
                String raw = httpRequest(base + "/companion/next-command", "GET", null, 25000);
                JSONObject msg = new JSONObject(raw);
                if (!msg.optBoolean("hasCommand", false)) {
                    continue;
                }
                String cmdId = msg.optString("id", "");
                String command = msg.optString("command", "");
                JSONObject result = executeCommand(command);
                result.put("id", cmdId);
                httpRequest(base + "/companion/cmd-result", "POST", result.toString(), 4000);
            } catch (InterruptedException e) {
                break;
            } catch (Throwable t) {
                activeBaseUrl = null;
                try {
                    Thread.sleep(1500);
                } catch (InterruptedException ie) {
                    break;
                }
            }
        }
    }

    private JSONObject executeCommand(String command) {
        JSONObject res = new JSONObject();
        try {
            res.put("command", command);
            if ("launch".equals(command)) {
                Intent launch = getPackageManager().getLaunchIntentForPackage(KugouNotificationListener.KUGOU_PKG);
                if (launch == null) {
                    res.put("ok", false);
                    res.put("error", "Kugou Concept Edition launch intent not found");
                    return res;
                }
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(launch);
                res.put("ok", true);
                res.put("message", "Launched Kugou Concept Edition");
                return res;
            }

            if ("volume_up".equals(command) || "volume_down".equals(command)) {
                AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                if (am == null) throw new RuntimeException("AudioManager unavailable");
                am.adjustStreamVolume(
                        AudioManager.STREAM_MUSIC,
                        "volume_up".equals(command) ? AudioManager.ADJUST_RAISE : AudioManager.ADJUST_LOWER,
                        AudioManager.FLAG_SHOW_UI
                );
                res.put("ok", true);
                return res;
            }

            MediaController mc = KugouNotificationListener.findKugouController(this);
            if (mc != null) {
                MediaController.TransportControls tc = mc.getTransportControls();
                PlaybackState ps = mc.getPlaybackState();
                boolean isPlaying = ps != null && ps.getState() == PlaybackState.STATE_PLAYING;
                if ("play".equals(command)) tc.play();
                else if ("pause".equals(command)) tc.pause();
                else if ("toggle".equals(command)) {
                    if (isPlaying) tc.pause();
                    else tc.play();
                } else if ("next".equals(command)) tc.skipToNext();
                else if ("previous".equals(command)) tc.skipToPrevious();
                else throw new RuntimeException("Unsupported command: " + command);

                Thread.sleep(300);
                JSONObject after = KugouNotificationListener.readKugouSnapshot(this);
                res.put("ok", true);
                res.put("stateAfter", after.optString("state", ""));
                res.put("title", after.opt("title"));
                res.put("artist", after.opt("artist"));
                return res;
            }

            // Fallback: dispatch media key via AudioManager if no active MediaController
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            int keyCode;
            if ("play".equals(command)) keyCode = KeyEvent.KEYCODE_MEDIA_PLAY;
            else if ("pause".equals(command)) keyCode = KeyEvent.KEYCODE_MEDIA_PAUSE;
            else if ("toggle".equals(command)) keyCode = KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE;
            else if ("next".equals(command)) keyCode = KeyEvent.KEYCODE_MEDIA_NEXT;
            else if ("previous".equals(command)) keyCode = KeyEvent.KEYCODE_MEDIA_PREVIOUS;
            else throw new RuntimeException("Unsupported command: " + command);

            if (am == null) throw new RuntimeException("AudioManager unavailable");
            am.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, keyCode));
            am.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, keyCode));
            res.put("ok", true);
            res.put("fallbackKeyEvent", keyCode);
        } catch (Throwable t) {
            try {
                res.put("ok", false);
                res.put("error", t.getMessage());
            } catch (Throwable ignored) {}
        }
        return res;
    }
}
