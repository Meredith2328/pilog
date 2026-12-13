package io.github.meredith2328.pilogwrite;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;

/** Private to the speech plugin: no key getter on the JavaScript bridge. */
final class MiniMaxSpeech {
    private static final String ALIAS = "pilog.speech.v1";
    private static final String STORE = "AndroidKeyStore";
    private final SharedPreferences prefs;

    MiniMaxSpeech(Context context) {
        prefs = context.getSharedPreferences(ALIAS, Context.MODE_PRIVATE);
    }

    JSObject status() {
        return new JSObject().put("configured", prefs.contains("secret"))
                .put("region", prefs.getString("region", "cn"));
    }

    boolean clear() {
        return prefs.edit().clear().commit();
    }

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance(STORE);
        ks.load(null);
        if (ks.containsAlias(ALIAS)) return (SecretKey) ks.getKey(ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
        return generator.generateKey();
    }

    boolean save(String region, String secret) throws Exception {
        if (!("cn".equals(region) || "global".equals(region)) || !secret.matches("[!-~]{1,4096}")) return false;
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        cipher.updateAAD(region.getBytes(StandardCharsets.UTF_8));
        byte[] encrypted = cipher.doFinal(secret.getBytes(StandardCharsets.UTF_8));
        return prefs.edit().putString("region", region)
                .putString("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .putString("secret", Base64.encodeToString(encrypted, Base64.NO_WRAP)).commit();
    }

    // Only these fixed messages, never server messages or caught exception text, reach the UI.
    static final class Failure extends Exception {
        Failure(String message) { super(message); }
    }

    private String readKey(String region) throws Failure {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            byte[] iv = Base64.decode(prefs.getString("iv", ""), Base64.NO_WRAP);
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, iv));
            cipher.updateAAD(region.getBytes(StandardCharsets.UTF_8));
            byte[] encrypted = Base64.decode(prefs.getString("secret", ""), Base64.NO_WRAP);
            return new String(cipher.doFinal(encrypted), StandardCharsets.UTF_8);
        } catch (Exception e) {
            throw new Failure("请在语音设置中重新保存 MiniMax 订阅 Key");
        }
    }

    static byte[] request(String text, String lang, String voice, float rate) throws Exception {
        if (voice.isEmpty()) {
            if ("ja-JP".equals(lang)) voice = "Japanese_CalmLady";
            else if ("en-US".equals(lang)) voice = "English_expressive_narrator";
            else voice = "female-chengshu";
        }
        return new JSONObject().put("model", "speech-2.8-turbo")
                .put("text", text).put("stream", false).put("output_format", "hex")
                .put("voice_setting", new JSONObject().put("voice_id", voice).put("speed", rate))
                .put("audio_setting", new JSONObject().put("format", "mp3").put("channel", 1)
                        .put("sample_rate", 32000).put("bitrate", 64000))
                .toString().getBytes(StandardCharsets.UTF_8);
    }

    static byte[] decode(JSONObject response) throws Exception {
        int code = response.getJSONObject("base_resp").getInt("status_code");
        if (code != 0) throw new Failure("MiniMax 合成失败（" + code + "），请检查订阅权限、额度与音色");
        String hex = response.getJSONObject("data").getString("audio");
        if (hex.isEmpty() || (hex.length() & 1) != 0) throw new Failure("MiniMax 返回的音频无效");
        byte[] audio = new byte[hex.length() / 2];
        for (int i = 0; i < audio.length; i++) {
            int high = Character.digit(hex.charAt(2 * i), 16);
            int low = Character.digit(hex.charAt(2 * i + 1), 16);
            if (high < 0 || low < 0) throw new Failure("MiniMax 返回的音频无效");
            audio[i] = (byte) (high * 16 + low);
        }
        return audio;
    }

    // One user-confirmed read, one POST. No redirects, automatic splitting, retries or URL playback.
    final class Request {
        private volatile boolean cancelled;
        private volatile HttpsURLConnection connection;

        void cancel() {
            cancelled = true;
            HttpsURLConnection active = connection;
            if (active != null) new Thread(active::disconnect, "pilog-stop-speech").start();
        }

        byte[] synthesize(String text, String lang, String voice, float rate) throws Exception {
            String region = prefs.getString("region", "");
            if (cancelled) return null;
            if (!prefs.contains("secret")) throw new Failure("请先在语音设置中填写 MiniMax 订阅 Key");
            String token = readKey(region);
            byte[] body = request(text, lang, voice, rate);
            String host = "cn".equals(region) ? "api.minimax.cn" : "api.minimax.io";
            HttpsURLConnection http = (HttpsURLConnection) new URL("https://" + host + "/v1/t2a_v2").openConnection();
            connection = http;
            try {
                if (cancelled) return null;
                http.setInstanceFollowRedirects(false);
                http.setUseCaches(false);
                http.setConnectTimeout(10000);
                http.setReadTimeout(60000);
                http.setRequestMethod("POST");
                http.setRequestProperty("Authorization", "Bearer " + token);
                http.setRequestProperty("Content-Type", "application/json");
                http.setDoOutput(true);
                http.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = http.getOutputStream()) {
                    if (cancelled) return null;
                    out.write(body);
                }
                int status = http.getResponseCode();
                if (status != 200) throw new Failure("MiniMax 请求失败（HTTP " + status + "），请检查区域、订阅 Key 与额度");
                try (InputStream in = http.getInputStream()) {
                    ByteArrayOutputStream data = new ByteArrayOutputStream();
                    byte[] buffer = new byte[8192];
                    int n;
                    while ((n = in.read(buffer)) != -1) {
                        if (cancelled) return null;
                        if (data.size() + n > 8 * 1024 * 1024) throw new Failure("音频过长，请选一段较短的文字");
                        data.write(buffer, 0, n);
                    }
                    return decode(new JSONObject(data.toString("UTF-8")));
                }
            } finally {
                connection = null;
                http.disconnect();
            }
        }
    }
}
