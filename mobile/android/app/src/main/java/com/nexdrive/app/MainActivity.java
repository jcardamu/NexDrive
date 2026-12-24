package com.nexdrive.app;

import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static final long MAX_CACHE_COPY_BYTES = 100L * 1024L * 1024L; // 100 MiB safety cap

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(NexDriveNativePlugin.class);
        super.onCreate(savedInstanceState);
        handleShareIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleShareIntent(intent);
    }

    private String sanitizeFilename(String raw, int index) {
        if (raw == null || raw.trim().isEmpty()) {
            return "shared_" + (index + 1);
        }
        String cleaned = raw.replaceAll("[^a-zA-Z0-9._-]", "_");
        return cleaned.length() > 120 ? cleaned.substring(cleaned.length() - 120) : cleaned;
    }

    private File copyUriToCache(Uri uri, String safeName, int index) {
        File cacheDir = new File(getCacheDir(), "shared_imports");
        if (!cacheDir.exists() && !cacheDir.mkdirs()) {
            return null;
        }
        File outFile = new File(cacheDir, System.currentTimeMillis() + "_" + index + "_" + safeName);
        try (InputStream in = getContentResolver().openInputStream(uri);
             FileOutputStream out = new FileOutputStream(outFile)) {
            if (in == null) {
                return null;
            }
            byte[] buf = new byte[16384];
            long total = 0L;
            int read;
            while ((read = in.read(buf)) != -1) {
                total += read;
                if (total > MAX_CACHE_COPY_BYTES) {
                    outFile.delete();
                    return null;
                }
                out.write(buf, 0, read);
            }
            return outFile;
        } catch (Exception ignored) {
            outFile.delete();
            return null;
        }
    }

    private void handleShareIntent(Intent intent) {
        if (intent == null) {
            return;
        }
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return;
        }

        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri single = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (single != null) {
                uris.add(single);
            }
        } else {
            ArrayList<Uri> multiple = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (multiple != null) {
                uris.addAll(multiple);
            }
        }

        if (uris.isEmpty()) {
            return;
        }

        JSONArray payload = new JSONArray();
        for (int i = 0; i < uris.size(); i++) {
            Uri uri = uris.get(i);
            try {
                String mimeType = getContentResolver().getType(uri);
                if (mimeType == null || mimeType.isEmpty()) {
                    mimeType = "application/octet-stream";
                }
                String displayName = "shared_" + (i + 1);
                long fileSize = 0L;

                try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                        int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                        if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                            displayName = cursor.getString(nameIdx);
                        }
                        if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                            fileSize = cursor.getLong(sizeIdx);
                        }
                    }
                }

                String safeName = sanitizeFilename(displayName, i);
                File cached = copyUriToCache(uri, safeName, i);
                String webReadableUri = cached != null
                    ? (getBridge() != null
                        ? getBridge().getLocalUrl() + "/_capacitor_file_" + cached.getAbsolutePath()
                        : Uri.fromFile(cached).toString())
                    : uri.toString();

                JSONObject entry = new JSONObject();
                entry.put("id", "share-" + System.currentTimeMillis() + "-" + i);
                entry.put("name", displayName);
                entry.put("mimeType", mimeType);
                entry.put("size", cached != null ? cached.length() : fileSize);
                entry.put("uri", webReadableUri);
                payload.put(entry);
            } catch (Exception ignored) {
                // Skip unreadable URIs safely
            }
        }

        if (payload.length() == 0) {
            return;
        }

        final String detailJson = JSONObject.quote(payload.toString());
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.postDelayed(
                () -> {
                    String js =
                        "window.dispatchEvent(new CustomEvent('nexdrive:share-intent', { detail: { files: JSON.parse("
                            + detailJson
                            + ") } }));";
                    webView.evaluateJavascript(js, null);
                },
                350
            );
        }
    }
}
