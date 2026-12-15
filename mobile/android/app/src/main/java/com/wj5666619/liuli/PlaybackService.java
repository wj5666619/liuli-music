package com.wj5666619.liuli;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Base64;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Android 前台播放服务：系统媒体通知、锁屏控制、蓝牙耳机按键。
 * 音频仍由 WebView 播放，这里只维护 MediaSession 与通知，不复制第二套播放器。
 */
public class PlaybackService extends Service {

    private static final String CHANNEL_ID = "liuli_playback";
    private static final int NOTIFICATION_ID = 1001;
    private static final String ACTION_UPDATE = "com.wj5666619.liuli.PLAYBACK_UPDATE";
    private static final String ACTION_STOP = "com.wj5666619.liuli.PLAYBACK_STOP";
    private static final String ACTION_PLAY = "com.wj5666619.liuli.PLAYBACK_PLAY";
    private static final String ACTION_PAUSE = "com.wj5666619.liuli.PLAYBACK_PAUSE";
    private static final String ACTION_NEXT = "com.wj5666619.liuli.PLAYBACK_NEXT";
    private static final String ACTION_PREV = "com.wj5666619.liuli.PLAYBACK_PREV";

    private static PlaybackService instance;
    private static State pending;

    private MediaSession session;
    private NotificationManager notificationManager;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private String artworkTrackId = "";
    private String artworkSource = "";
    private Bitmap artwork;
    private String notificationKey = "";
    private State state = new State();
    private boolean stopping;

    private static final class State {
        String trackId = "";
        String title = "琉音";
        String artist = "";
        String album = "";
        String artwork = "";
        boolean playing;
        long position;
        long duration;
    }

    public static void update(
        Context context,
        String trackId,
        String title,
        String artist,
        String album,
        String artwork,
        boolean playing,
        long position,
        long duration
    ) {
        State next = new State();
        next.trackId = safe(trackId);
        next.title = safe(title).isEmpty() ? "琉音" : safe(title);
        next.artist = safe(artist);
        next.album = safe(album);
        next.artwork = safe(artwork);
        next.playing = playing;
        next.position = Math.max(0L, position);
        next.duration = Math.max(0L, duration);

        PlaybackService service = instance;
        if (service != null) {
            service.applyState(next);
            return;
        }
        pending = next;
        Intent intent = new Intent(context, PlaybackService.class).setAction(ACTION_UPDATE);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
        } catch (Exception ignored) {
            // 后台被系统限制时仍让网页继续播放，下一次前台操作会重新挂上通知。
        }
    }

    public static void stop(Context context) {
        PlaybackService service = instance;
        if (service != null) {
            service.stopPlayback();
        } else {
            context.stopService(new Intent(context, PlaybackService.class));
        }
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        notificationManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        createChannel();
        createSession();

        if (pending != null) {
            State first = pending;
            pending = null;
            applyState(first);
        } else {
            startForegroundCompat(buildNotification());
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopPlayback();
            return START_NOT_STICKY;
        }
        if (ACTION_PLAY.equals(action)) {
            MediaSessionPlugin.dispatch("play");
            return START_NOT_STICKY;
        }
        if (ACTION_PAUSE.equals(action)) {
            MediaSessionPlugin.dispatch("pause");
            return START_NOT_STICKY;
        }
        if (ACTION_NEXT.equals(action)) {
            MediaSessionPlugin.dispatch("next");
            return START_NOT_STICKY;
        }
        if (ACTION_PREV.equals(action)) {
            MediaSessionPlugin.dispatch("prev");
            return START_NOT_STICKY;
        }
        if (pending != null) {
            State next = pending;
            pending = null;
            applyState(next);
        } else {
            startForegroundCompat(buildNotification());
        }
        return START_NOT_STICKY;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notificationManager == null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "播放控制",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("琉音正在播放时显示歌曲与播放控制");
        channel.setShowBadge(false);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        notificationManager.createNotificationChannel(channel);
    }

    private void createSession() {
        session = new MediaSession(this, "LiuliMusic");
        session.setFlags(
            MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS
        );
        session.setPlaybackToLocal(new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build());
        session.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                MediaSessionPlugin.dispatch("play");
            }

            @Override
            public void onPause() {
                MediaSessionPlugin.dispatch("pause");
            }

            @Override
            public void onSkipToNext() {
                MediaSessionPlugin.dispatch("next");
            }

            @Override
            public void onSkipToPrevious() {
                MediaSessionPlugin.dispatch("prev");
            }

            @Override
            public void onStop() {
                MediaSessionPlugin.dispatch("stop");
            }

            @Override
            public void onSeekTo(long pos) {
                MediaSessionPlugin.dispatch("seek", pos);
            }
        });
        PendingIntent content = contentIntent();
        if (content != null) session.setSessionActivity(content);
        session.setActive(true);
    }

    private void applyState(State next) {
        if (stopping) return;
        state = next;
        if (!next.trackId.equals(artworkTrackId)) {
            artworkTrackId = next.trackId;
            artworkSource = "";
            artwork = null;
        }
        if (!next.artwork.isEmpty() && !next.artwork.equals(artworkSource)) {
            artworkSource = next.artwork;
            loadArtwork(next);
        }
        updateSession();
        String key = next.trackId + "|" + next.title + "|" + next.artist + "|" + next.album + "|" + next.playing + "|" + next.artwork;
        if (!key.equals(notificationKey)) {
            notificationKey = key;
            startForegroundCompat(buildNotification());
        }
    }

    private void loadArtwork(State next) {
        if (next.artwork.isEmpty()) return;
        final String source = next.artwork;
        io.execute(() -> {
            Bitmap bitmap = decodeArtwork(source);
            mainHandler.post(() -> {
                if (!source.equals(artworkSource)) return;
                artwork = bitmap;
                updateSession();
                startForegroundCompat(buildNotification());
            });
        });
    }

    private Bitmap decodeArtwork(String source) {
        try {
            Bitmap bitmap;
            if (source.startsWith("data:image")) {
                int comma = source.indexOf(',');
                if (comma < 0) return null;
                byte[] raw = Base64.decode(source.substring(comma + 1), Base64.DEFAULT);
                bitmap = BitmapFactory.decodeByteArray(raw, 0, raw.length);
            } else if (source.startsWith("http://") || source.startsWith("https://")) {
                URL url = new URL(source);
                HttpURLConnection connection = (HttpURLConnection) url.openConnection();
                connection.setConnectTimeout(6000);
                connection.setReadTimeout(6000);
                connection.setUseCaches(false);
                connection.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36");
                connection.setRequestProperty("Referer", url.getProtocol() + "://" + url.getHost() + "/");
                connection.setRequestProperty("Accept", "image/avif,image/webp,image/*,*/*;q=0.8");
                try (InputStream stream = connection.getInputStream()) {
                    bitmap = BitmapFactory.decodeStream(stream);
                } finally {
                    connection.disconnect();
                }
            } else {
                return null;
            }
            return scaleArtwork(bitmap);
        } catch (Exception ignored) {
            return null;
        }
    }

    private Bitmap scaleArtwork(Bitmap bitmap) {
        if (bitmap == null) return null;
        int width = bitmap.getWidth();
        int height = bitmap.getHeight();
        int edge = Math.min(width, height);
        if (edge <= 0) return null;
        int target = Math.min(edge, 320);
        int left = (width - edge) / 2;
        int top = (height - edge) / 2;
        Bitmap square = Bitmap.createBitmap(bitmap, left, top, edge, edge);
        Bitmap result = square;
        if (edge != target) result = Bitmap.createScaledBitmap(square, target, target, true);
        if (result != square) square.recycle();
        if (bitmap != square && bitmap != result) bitmap.recycle();
        return result;
    }

    private void updateSession() {
        if (session == null) return;
        MediaMetadata metadata = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, state.title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, state.artist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, state.album)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, state.duration)
            .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, artwork)
            .build();
        session.setMetadata(metadata);

        long actions = PlaybackState.ACTION_PLAY
            | PlaybackState.ACTION_PAUSE
            | PlaybackState.ACTION_PLAY_PAUSE
            | PlaybackState.ACTION_SKIP_TO_NEXT
            | PlaybackState.ACTION_SKIP_TO_PREVIOUS
            | PlaybackState.ACTION_SEEK_TO;
        PlaybackState playback = new PlaybackState.Builder()
            .setActions(actions)
            .setState(
                state.playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                state.position,
                1f
            )
            .build();
        session.setPlaybackState(playback);
    }

    private Notification buildNotification() {
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);

        String text = state.artist;
        if (!state.album.isEmpty()) {
            text = text.isEmpty() ? state.album : text + " · " + state.album;
        }
        if (text.isEmpty()) text = "琉音";

        builder
            .setSmallIcon(R.drawable.ic_stat_music)
            .setContentTitle(state.title)
            .setContentText(text)
            .setSubText(state.album.isEmpty() ? null : state.album)
            .setContentIntent(contentIntent())
            .setDeleteIntent(serviceIntent(ACTION_STOP, 20))
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setColor(0xFFB184FF)
            .setOngoing(state.playing)
            .addAction(
                android.R.drawable.ic_media_previous,
                "上一首",
                serviceIntent(ACTION_PREV, 21)
            )
            .addAction(
                state.playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                state.playing ? "暂停" : "播放",
                serviceIntent(state.playing ? ACTION_PAUSE : ACTION_PLAY, 22)
            )
            .addAction(
                android.R.drawable.ic_media_next,
                "下一首",
                serviceIntent(ACTION_NEXT, 23)
            );
        if (artwork != null) builder.setLargeIcon(artwork);
        if (session != null) {
            builder.setStyle(
                new Notification.MediaStyle()
                    .setMediaSession(session.getSessionToken())
                    .setShowActionsInCompactView(0, 1, 2)
            );
        }
        return builder.build();
    }

    private PendingIntent contentIntent() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launch == null) return null;
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(
            this,
            10,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private PendingIntent serviceIntent(String action, int requestCode) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(action);
        return PendingIntent.getService(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private void startForegroundCompat(Notification notification) {
        if (stopping || notification == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void stopPlayback() {
        stopping = true;
        if (instance == this) instance = null;
        if (session != null) {
            session.setActive(false);
            session.release();
            session = null;
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopPlayback();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (session != null) {
            session.release();
            session = null;
        }
        io.shutdownNow();
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
