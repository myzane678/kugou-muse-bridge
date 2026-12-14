package com.zanewilder.kugoucompanion;

import android.content.Context;
import android.content.SharedPreferences;
import android.text.TextUtils;

import java.util.ArrayList;
import java.util.List;

public class BridgeConfig {
    private static final String PREFS = "kugou_companion_prefs";
    private static final String KEY_URL = "bridge_url";

    public static String getCustomUrl(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return sp.getString(KEY_URL, "").trim();
    }

    public static void setCustomUrl(Context ctx, String url) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putString(KEY_URL, url == null ? "" : url.trim().replaceAll("/+$", "")).apply();
    }

    public static List<String> getCandidateUrls(Context ctx) {
        List<String> list = new ArrayList<>();
        String custom = getCustomUrl(ctx);
        if (!TextUtils.isEmpty(custom)) {
            list.add(custom);
        }
        for (String u : BuildSecrets.DEFAULT_URLS) {
            if (!TextUtils.isEmpty(u) && !list.contains(u)) {
                list.add(u);
            }
        }
        return list;
    }
}
