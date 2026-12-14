package com.zanewilder.kugoucompanion;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

public class MainActivity extends Activity {
    private TextView tvPermStatus;
    private TextView tvBridgeStatus;
    private TextView tvSongStatus;
    private EditText etBridgeUrl;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable uiTick = new Runnable() {
        @Override
        public void run() {
            refreshUi();
            handler.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        tvPermStatus = findViewById(R.id.tvPermStatus);
        tvBridgeStatus = findViewById(R.id.tvBridgeStatus);
        tvSongStatus = findViewById(R.id.tvSongStatus);
        etBridgeUrl = findViewById(R.id.etBridgeUrl);

        String savedUrl = BridgeConfig.getCustomUrl(this);
        if (!TextUtils.isEmpty(savedUrl)) {
            etBridgeUrl.setText(savedUrl);
        } else if (BuildSecrets.DEFAULT_URLS.length > 0) {
            etBridgeUrl.setText(BuildSecrets.DEFAULT_URLS[0]);
        }

        Button btnAppInfo = findViewById(R.id.btnAppInfo);
        btnAppInfo.setOnClickListener(v -> {
            try {
                Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                i.setData(Uri.parse("package:" + getPackageName()));
                startActivity(i);
            } catch (Throwable t) {
                Toast.makeText(this, "无法直接打开应用详情页", Toast.LENGTH_LONG).show();
            }
        });

        Button btnGrantPerm = findViewById(R.id.btnGrantPerm);
        btnGrantPerm.setOnClickListener(v -> {
            try {
                startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
            } catch (Throwable t) {
                Toast.makeText(this, "请在系统设置中搜索“通知使用权”并开启本应用", Toast.LENGTH_LONG).show();
            }
        });

        Button btnSaveUrl = findViewById(R.id.btnSaveUrl);
        btnSaveUrl.setOnClickListener(v -> {
            BridgeConfig.setCustomUrl(this, etBridgeUrl.getText().toString());
            Intent svc = new Intent(this, BridgeService.class);
            svc.setAction("reconnect");
            startBridgeService(svc);
            Toast.makeText(this, "已保存地址并触发重连", Toast.LENGTH_SHORT).show();
            refreshUi();
        });

        Button btnRefresh = findViewById(R.id.btnRefresh);
        btnRefresh.setOnClickListener(v -> refreshUi());

        startBridgeService(new Intent(this, BridgeService.class));
    }

    private void startBridgeService(Intent svc) {
        if (Build.VERSION.SDK_INT >= 26) {
            startForegroundService(svc);
        } else {
            startService(svc);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshUi();
        handler.removeCallbacks(uiTick);
        handler.postDelayed(uiTick, 1000);
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(uiTick);
        super.onPause();
    }

    private boolean isNotificationListenerEnabled() {
        if (KugouNotificationListener.isConnected()) return true;
        String enabled = Settings.Secure.getString(getContentResolver(), "enabled_notification_listeners");
        if (TextUtils.isEmpty(enabled)) return false;
        String flat = new ComponentName(this, KugouNotificationListener.class).flattenToString();
        return enabled.contains(flat);
    }

    private void refreshUi() {
        boolean permOk = isNotificationListenerEnabled();
        tvPermStatus.setText(permOk
                ? "通知使用权：已开启"
                : "通知使用权：未开启（请点击下方按钮开启“酷狗伴生桥接”）");
        tvBridgeStatus.setText("云端桥接状态：" + BridgeService.lastBridgeStatus);

        JSONObject snap = BridgeService.lastSnapshot != null
                ? BridgeService.lastSnapshot
                : KugouNotificationListener.readKugouSnapshot(this);
        String title = snap.optString("title", "");
        String artist = snap.optString("artist", "");
        String state = snap.optString("state", "inactive");
        if (!TextUtils.isEmpty(title) && !"null".equals(title)) {
            tvSongStatus.setText("当前歌曲：" + title + (TextUtils.isEmpty(artist) || "null".equals(artist) ? "" : " - " + artist) + " [" + state + "]");
        } else {
            tvSongStatus.setText("当前歌曲：未检测到酷狗播放 [" + state + "]");
        }
    }
}
