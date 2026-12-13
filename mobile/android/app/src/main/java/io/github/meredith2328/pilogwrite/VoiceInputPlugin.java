package io.github.meredith2328.pilogwrite;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.speech.RecognizerIntent;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;

/** Delegate one utterance to Android's speech UI. PiLog never receives the audio. */
@CapacitorPlugin(name = "VoiceInput")
public class VoiceInputPlugin extends Plugin {
    // Capacitor tracks one activity call per plugin. Check and update on the UI thread.
    private boolean listening;

    @PluginMethod
    public void recognize(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (listening) {
                call.reject("语音输入正在进行中", "BUSY");
                return;
            }
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, call.getString("language", "zh-CN"))
                .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            listening = true;
            try {
                // Launch directly: package visibility can hide a working provider from resolveActivity.
                startActivityForResult(call, intent, "onRecognition");
            } catch (ActivityNotFoundException | SecurityException e) {
                listening = false;
                call.reject("系统语音识别服务不可用", "UNAVAILABLE");
            } catch (IllegalStateException e) {
                listening = false;
                call.reject("暂时无法启动语音输入", "FAILED");
            }
        });
    }

    @ActivityCallback
    private void onRecognition(PluginCall call, ActivityResult result) {
        listening = false;
        if (call == null) return;
        JSObject response = new JSObject();
        int code = result.getResultCode();
        if (code == Activity.RESULT_CANCELED) {
            response.put("cancelled", true);
            call.resolve(response);
            return;
        }
        if (code != Activity.RESULT_OK && code != RecognizerIntent.RESULT_NO_MATCH) {
            call.reject("语音识别失败，请重试", "FAILED");
            return;
        }
        Intent data = result.getData();
        ArrayList<String> matches = data == null ? null : data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        String text = matches == null || matches.isEmpty() ? null : matches.get(0);
        if (code == RecognizerIntent.RESULT_NO_MATCH || text == null || text.trim().isEmpty()) {
            call.reject("没有识别到文字，请重试", "NO_MATCH");
            return;
        }
        response.put("text", text.trim());
        call.resolve(response);
    }
}
