package io.github.meredith2328.pilogwrite;

import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaDataSource;
import android.media.MediaPlayer;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** One foreground reading at a time. Its promise settles on completion, cancellation or error. */
@CapacitorPlugin(name = "PilogSpeech")
public class PilogSpeechPlugin extends Plugin {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private MiniMaxSpeech cloud;
    private AudioManager audio;
    private Reading current;
    private boolean foreground;

    @Override public void load() {
        cloud = new MiniMaxSpeech(getContext());
        audio = getContext().getSystemService(AudioManager.class);
    }

    @PluginMethod public void status(PluginCall call) {
        call.resolve(cloud.status());
    }

    @PluginMethod public void configure(PluginCall call) {
        String region = call.getString("region", "");
        String secret = call.getString("apiKey", "").trim();
        try {
            if (cloud.save(region, secret)) status(call);
            else call.reject("请检查 MiniMax 账户区域和订阅 Key");
        } catch (Exception e) {
            call.reject("无法加密保存 MiniMax 订阅 Key");
        }
    }

    @PluginMethod public void clear(PluginCall call) {
        main.post(this::cancel);
        if (cloud.clear()) status(call);
        else call.reject("未能删除 MiniMax 订阅 Key");
    }

    @PluginMethod public void speak(PluginCall call) {
        String text = call.getString("text", "").trim();
        String provider = call.getString("provider", "system");
        boolean online = "minimax".equals(provider);
        if (!online && !"system".equals(provider)) {
            call.reject("未知朗读来源");
        } else if (text.isEmpty()) {
            call.reject("没有可朗读的文字");
        } else if (text.length() > (online ? 500 : 30000)) {
            call.reject(online ? "MiniMax 单次最多朗读 500 字" : "系统单次最多朗读 30000 字");
        } else if (online && !call.getBoolean("cloudConsent", false)) {
            call.reject("请先确认发送这段文字到 MiniMax");
        } else {
            main.post(() -> {
                if (!foreground) { call.reject("请在应用前台朗读"); return; }
                if (current != null) { call.reject("请先停止当前朗读"); return; }
                current = new Reading(call, text);
                current.start(online);
            });
        }
    }

    @PluginMethod public void stop(PluginCall call) {
        main.post(() -> { cancel(); call.resolve(); });
    }

    private void cancel() {
        if (current != null) current.finish(true, null);
    }

    @Override protected void handleOnResume() { foreground = true; }
    @Override protected void handleOnPause() { foreground = false; cancel(); }
    @Override protected void handleOnDestroy() {
        foreground = false;
        cancel();
        worker.shutdownNow();
    }

    // Prefer sentence ends; never cut between the halves of a surrogate pair.
    static int nextEnd(String text, int from, int limit) {
        int end = Math.min(text.length(), from + limit);
        if (end == text.length()) return end;
        for (int i = end; i > from + limit / 2; i--) {
            if ("。！？!?.\n".indexOf(text.charAt(i - 1)) >= 0) return i;
        }
        return Character.isHighSurrogate(text.charAt(end - 1)) ? end - 1 : end;
    }

    // All reading state is confined to the main thread. Late callbacks belong to
    // their old Reading and may never restart playback or settle a newer promise.
    private final class Reading {
        final PluginCall call;
        final String text, lang, voice;
        final float rate;
        final AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
        final Runnable timeout = () -> finish(false, "语音服务超时，请稍后重试");
        AudioFocusRequest focus;
        TextToSpeech tts;
        int offset;
        MiniMaxSpeech.Request request;
        MediaPlayer player;

        Reading(PluginCall call, String text) {
            this.call = call;
            this.text = text;
            lang = call.getString("lang", "zh-CN");
            voice = call.getString("voiceId", "").trim();
            rate = Math.max(0.5f, Math.min(2f, call.getFloat("rate", 1f)));
        }

        void start(boolean online) {
            main.postDelayed(timeout, online ? 90000 : 15000);
            if (online) {
                request = cloud.new Request();
                worker.execute(() -> {
                    try {
                        byte[] mp3 = request.synthesize(text, lang, voice, rate);
                        if (mp3 != null) main.post(() -> play(mp3));
                    } catch (MiniMaxSpeech.Failure e) {
                        main.post(() -> finish(false, e.getMessage()));
                    } catch (Exception e) {
                        main.post(() -> finish(false, "MiniMax 朗读失败，请检查网络和语音设置"));
                    }
                });
            } else {
                try {
                    tts = new TextToSpeech(getContext().getApplicationContext(),
                            status -> main.post(() -> systemReady(status)));
                } catch (RuntimeException e) {
                    finish(false, "系统朗读不可用，请检查文字转语音设置");
                }
            }
        }

        boolean focus() {
            focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(attributes)
                    .setOnAudioFocusChangeListener(change -> { if (change < 0) finish(true, null); }, main)
                    .build();
            if (audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return true;
            finish(false, "暂时无法播放，请稍后再试");
            return false;
        }

        void systemReady(int status) {
            if (current != this) return;
            if (status != TextToSpeech.SUCCESS) {
                finish(false, "系统朗读不可用，请检查文字转语音设置");
                return;
            }
            try {
                Voice local = offlineVoice(tts.getVoices(), Locale.forLanguageTag(lang));
                if (local == null || tts.setVoice(local) != TextToSpeech.SUCCESS) {
                    finish(false, "请先在系统文字转语音设置中安装对应语言的离线语音包");
                    return;
                }
                if (!focus()) return;
                tts.setAudioAttributes(attributes);
                tts.setSpeechRate(rate);
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override public void onStart(String id) {}
                    @Override public void onDone(String id) { main.post(() -> next(id)); }
                    @Override public void onError(String id) { main.post(() -> finish(false, "系统朗读失败")); }
                    @Override public void onStop(String id, boolean interrupted) { main.post(() -> finish(true, null)); }
                });
                next("0");
            } catch (RuntimeException e) {
                finish(false, "系统朗读失败，请检查语音包");
            }
        }

        void next(String previous) {
            if (current != this || !Integer.toString(offset).equals(previous)) return;
            main.removeCallbacks(timeout);
            if (offset == text.length()) { finish(false, null); return; }
            main.postDelayed(timeout, 15 * 60 * 1000L);
            int start = offset;
            offset = nextEnd(text, start, Math.min(1000, TextToSpeech.getMaxSpeechInputLength()));
            try {
                if (tts.speak(text.substring(start, offset), TextToSpeech.QUEUE_ADD,
                        null, Integer.toString(offset)) != TextToSpeech.SUCCESS) finish(false, "系统朗读失败");
            } catch (RuntimeException e) {
                finish(false, "系统朗读失败");
            }
        }

        void play(byte[] mp3) {
            if (current != this) return;
            try {
                player = new MediaPlayer();
                player.setAudioAttributes(attributes);
                // No note audio in Documents, caches, backups or external media players.
                player.setDataSource(new MediaDataSource() {
                    @Override public int readAt(long pos, byte[] target, int offset, int size) {
                        if (pos < 0 || pos >= mp3.length) return -1;
                        int count = Math.min(size, mp3.length - (int) pos);
                        System.arraycopy(mp3, (int) pos, target, offset, count);
                        return count;
                    }
                    @Override public long getSize() { return mp3.length; }
                    @Override public void close() {}
                });
                player.setOnErrorListener((p, what, extra) -> { finish(false, "无法播放 MiniMax 音频"); return true; });
                player.setOnCompletionListener(p -> finish(false, null));
                player.setOnPreparedListener(p -> {
                    if (current != this) return;
                    main.removeCallbacks(timeout);
                    try {
                        if (focus()) p.start();
                    } catch (RuntimeException e) {
                        finish(false, "无法播放 MiniMax 音频");
                    }
                });
                player.prepareAsync();
            } catch (Exception e) {
                finish(false, "无法播放 MiniMax 音频");
            }
        }

        void finish(boolean stopped, String error) {
            if (current != this) return;
            current = null;
            main.removeCallbacks(timeout);
            if (request != null) request.cancel();
            if (tts != null) { tts.stop(); tts.shutdown(); }
            if (player != null) player.release();
            if (focus != null) audio.abandonAudioFocusRequest(focus);
            if (error != null) call.reject(error);
            else call.resolve(new JSObject().put("stopped", stopped));
        }
    }

    private static Voice offlineVoice(Set<Voice> voices, Locale target) {
        if (voices == null) return null;
        Voice fallback = null;
        for (Voice voice : voices) {
            if (!voice.getLocale().getLanguage().equals(target.getLanguage())
                    || voice.isNetworkConnectionRequired()
                    || (voice.getFeatures() != null &&
                        voice.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED))) continue;
            if (target.getCountry().equals(voice.getLocale().getCountry())) return voice;
            if (fallback == null) fallback = voice;
        }
        return fallback;
    }
}
