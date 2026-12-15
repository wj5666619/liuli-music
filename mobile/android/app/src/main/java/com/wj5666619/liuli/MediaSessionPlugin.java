package com.wj5666619.liuli;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Build;
import android.webkit.WebView;

import androidx.core.content.ContextCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.lang.ref.WeakReference;

/**
 * 把网页里的播放状态同步给 Android 系统媒体面板。
 * 通知栏 / 锁屏 / 蓝牙耳机上的播放、暂停、上一首、下一首按钮会再回到网页播放器执行。
 */
@CapacitorPlugin(name = "MediaSession")
public class MediaSessionPlugin extends Plugin {

    private static WeakReference<MediaSessionPlugin> current = new WeakReference<>(null);
    private boolean permissionAsked = false;

    @Override
    public void load() {
        current = new WeakReference<>(this);
    }

    @PluginMethod
    public void update(PluginCall call) {
        boolean playing = Boolean.TRUE.equals(call.getBoolean("playing", false));
        if (playing) askNotificationPermission();

        PlaybackService.update(
            getContext(),
            call.getString("trackId", ""),
            call.getString("title", "琉音"),
            call.getString("artist", ""),
            call.getString("album", ""),
            call.getString("artwork", ""),
            playing,
            number(call, "position"),
            number(call, "duration")
        );
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        PlaybackService.stop(getContext());
        call.resolve();
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        askNotificationPermission();
        call.resolve();
    }

    private long number(PluginCall call, String key) {
        Double value = call.getDouble(key);
        return value == null ? 0L : value.longValue();
    }

    private void askNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || permissionAsked) return;
        Activity activity = getActivity();
        if (activity == null) return;
        permissionAsked = true;
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 9101);
        }
    }

    static void dispatch(String action) {
        dispatch(action, -1);
    }

    static void dispatch(String action, long positionMs) {
        MediaSessionPlugin plugin = current.get();
        if (plugin == null || plugin.getBridge() == null) return;
        WebView webView = plugin.getBridge().getWebView();
        if (webView == null) return;
        String js = positionMs >= 0
            ? "window.__liuliMediaAction&&window.__liuliMediaAction('" + action + "'," + positionMs + ")"
            : "window.__liuliMediaAction&&window.__liuliMediaAction('" + action + "')";
        webView.post(() -> webView.evaluateJavascript(js, null));
    }
}
