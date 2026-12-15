package com.wj5666619.liuli;

import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MediaSessionPlugin.class);
        super.onCreate(savedInstanceState);

        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;
        // 深色底可避免 WebView 首帧白闪；边缘回弹由页面自己处理。
        webView.setBackgroundColor(Color.rgb(7, 11, 19));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // 后台播放时不要让系统把 WebView 渲染进程降为低优先级。
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }
    }

    @Override
    public void onDestroy() {
        if (!isChangingConfigurations()) PlaybackService.stop(this);
        super.onDestroy();
    }
}
