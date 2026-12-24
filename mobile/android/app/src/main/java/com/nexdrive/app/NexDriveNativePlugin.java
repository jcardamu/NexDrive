package com.nexdrive.app;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "NexDriveNative")
public class NexDriveNativePlugin extends Plugin {

    private static final int BUFFER_SIZE = 16 * 1024; // 16 KB
    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final int MAX_FILENAME_LENGTH = 150;
    private static final String DISPLAY_DIR_PREFIX = "Descargas/";
    private static final String NOTIFICATION_CHANNEL_ID = "nexdrive_downloads";
    private static final String NOTIFICATION_CHANNEL_NAME = "Descargas de NexDrive";
    private static final AtomicInteger NOTIFICATION_ID_COUNTER = new AtomicInteger(1001);

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private static final class SavedFileResult {
        final Uri uri;
        final String actualName;
        final long size;

        SavedFileResult(Uri uri, String actualName, long size) {
            this.uri = uri;
            this.actualName = actualName;
            this.size = size;
        }
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void downloadUrlToDownloads(PluginCall call) {
        final String rawUrl = call.getString("url");
        final String rawFilename = call.getString("filename");
        final String requestedMime = call.getString("mimeType");
        final String authHeader = call.getString("authHeader");

        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("Missing required parameter: url");
            return;
        }

        final String safeName = sanitizeFilename(rawFilename);

        executor.execute(() -> {
            HttpURLConnection connection = null;
            InputStream in = null;
            try {
                connection = openConnectionWithRedirects(rawUrl.trim(), authHeader);
                int statusCode = connection.getResponseCode();
                if (statusCode < 200 || statusCode >= 300) {
                    call.reject("HTTP " + statusCode);
                    return;
                }

                String responseMime = stripContentTypeParams(connection.getContentType());
                String resolvedMime = resolveMimeType(requestedMime, responseMime, safeName);

                in = connection.getInputStream();
                SavedFileResult saved = writeStreamToDownloads(in, safeName, resolvedMime);
                postDownloadNotification(saved, resolvedMime);

                JSObject result = new JSObject();
                result.put("uri", saved.uri.toString());
                result.put("displayPath", DISPLAY_DIR_PREFIX + saved.actualName);
                result.put("fileName", saved.actualName);
                result.put("mimeType", resolvedMime);
                result.put("size", saved.size);
                call.resolve(result);
            } catch (Exception e) {
                String msg = e.getMessage();
                call.reject(msg != null && !msg.isEmpty() ? msg : "Download failed", e);
            } finally {
                if (in != null) {
                    try {
                        in.close();
                    } catch (IOException ignored) {
                    }
                }
                if (connection != null) {
                    connection.disconnect();
                }
            }
        });
    }

    @PluginMethod
    public void saveBase64ToDownloads(PluginCall call) {
        final String rawFilename = call.getString("filename");
        final String requestedMime = call.getString("mimeType");
        final String rawBase64 = call.getString("base64Data");

        if (rawBase64 == null || rawBase64.trim().isEmpty()) {
            call.reject("Missing required parameter: base64Data");
            return;
        }

        final String safeName = sanitizeFilename(rawFilename);

        executor.execute(() -> {
            try {
                String data = rawBase64.trim();
                String dataUrlMime = null;
                int commaIdx = data.indexOf(',');
                if (commaIdx > 0) {
                    String prefix = data.substring(0, commaIdx);
                    if (prefix.startsWith("data:") && prefix.contains(";base64")) {
                        String meta = prefix.substring(5);
                        int semiIdx = meta.indexOf(';');
                        if (semiIdx > 0) {
                            dataUrlMime = stripContentTypeParams(meta.substring(0, semiIdx));
                        }
                        data = data.substring(commaIdx + 1);
                    }
                }

                byte[] decoded;
                try {
                    decoded = Base64.decode(data, Base64.DEFAULT);
                } catch (IllegalArgumentException e) {
                    call.reject("Invalid base64 data", e);
                    return;
                }

                String resolvedMime = resolveMimeType(requestedMime, dataUrlMime, safeName);
                SavedFileResult saved;
                try (ByteArrayInputStream bais = new ByteArrayInputStream(decoded)) {
                    saved = writeStreamToDownloads(bais, safeName, resolvedMime);
                }
                postDownloadNotification(saved, resolvedMime);

                JSObject result = new JSObject();
                result.put("uri", saved.uri.toString());
                result.put("displayPath", DISPLAY_DIR_PREFIX + saved.actualName);
                result.put("fileName", saved.actualName);
                result.put("mimeType", resolvedMime);
                result.put("size", saved.size);
                call.resolve(result);
            } catch (Exception e) {
                String msg = e.getMessage();
                call.reject(msg != null && !msg.isEmpty() ? msg : "Failed saving file", e);
            }
        });
    }

    @PluginMethod
    public void openFileUri(PluginCall call) {
        final String rawUri = call.getString("uri");
        final String requestedMime = call.getString("mimeType");

        if (rawUri == null || rawUri.trim().isEmpty()) {
            call.reject("Missing required parameter: uri");
            return;
        }

        final Uri parsed;
        try {
            parsed = Uri.parse(rawUri.trim());
        } catch (Exception e) {
            call.reject("Invalid URI", e);
            return;
        }

        if (parsed == null || parsed.getScheme() == null || parsed.getScheme().trim().isEmpty()) {
            call.reject("Invalid URI scheme");
            return;
        }

        Context context = getContext();
        String detectedMime = null;
        try {
            detectedMime = context.getContentResolver().getType(parsed);
        } catch (Exception ignored) {
        }
        String resolvedMime = resolveMimeType(
            requestedMime,
            detectedMime,
            parsed.getLastPathSegment()
        );

        Runnable launcher = () -> {
            try {
                Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                viewIntent.setDataAndType(parsed, resolvedMime);
                viewIntent.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
                );

                Intent chooser = Intent.createChooser(viewIntent, "Abrir archivo");
                chooser.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
                );

                Activity activity = getActivity();
                if (activity != null) {
                    activity.startActivity(chooser);
                } else {
                    context.startActivity(chooser);
                }
                call.resolve();
            } catch (ActivityNotFoundException e) {
                call.reject("No app available to open this file", e);
            } catch (Exception e) {
                String msg = e.getMessage();
                call.reject(msg != null && !msg.isEmpty() ? msg : "Unable to open file", e);
            }
        };

        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(launcher);
        } else {
            launcher.run();
        }
    }

    @PluginMethod
    public void shareFileUri(PluginCall call) {
        final String rawUri = call.getString("uri");
        final String requestedMime = call.getString("mimeType");
        final String rawTitle = call.getString("title");
        final String rawFileName = call.getString("fileName");

        if (rawUri == null || rawUri.trim().isEmpty()) {
            call.reject("Missing required parameter: uri");
            return;
        }

        final Context context = getContext();
        final String trimmedUri = rawUri.trim();
        Uri parsed;
        try {
            if (trimmedUri.startsWith("/")) {
                File f = new File(trimmedUri);
                parsed = FileProvider.getUriForFile(
                    context,
                    context.getPackageName() + ".fileprovider",
                    f
                );
            } else {
                parsed = Uri.parse(trimmedUri);
                if (parsed != null && "file".equalsIgnoreCase(parsed.getScheme()) && parsed.getPath() != null) {
                    try {
                        parsed = FileProvider.getUriForFile(
                            context,
                            context.getPackageName() + ".fileprovider",
                            new File(parsed.getPath())
                        );
                    } catch (Exception ignored) {
                    }
                }
            }
        } catch (Exception e) {
            call.reject("Invalid URI", e);
            return;
        }

        if (parsed == null || parsed.getScheme() == null || parsed.getScheme().trim().isEmpty()) {
            call.reject("Invalid URI scheme");
            return;
        }

        final Uri shareUri = parsed;
        String detectedMime = null;
        try {
            detectedMime = context.getContentResolver().getType(shareUri);
        } catch (Exception ignored) {
        }
        final String shareTitle = (rawTitle != null && !rawTitle.trim().isEmpty())
            ? rawTitle.trim()
            : (rawFileName != null && !rawFileName.trim().isEmpty() ? rawFileName.trim() : "Compartir archivo");
        final String resolvedMime = resolveMimeType(
            requestedMime,
            detectedMime,
            rawFileName != null && !rawFileName.trim().isEmpty() ? rawFileName : shareUri.getLastPathSegment()
        );

        Runnable launcher = () -> {
            try {
                Intent sendIntent = new Intent(Intent.ACTION_SEND);
                sendIntent.setType(resolvedMime);
                sendIntent.putExtra(Intent.EXTRA_STREAM, shareUri);
                sendIntent.putExtra(Intent.EXTRA_TITLE, shareTitle);
                sendIntent.putExtra(Intent.EXTRA_SUBJECT, shareTitle);
                sendIntent.setClipData(ClipData.newRawUri(shareTitle, shareUri));
                sendIntent.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
                );

                Intent chooser = Intent.createChooser(sendIntent, shareTitle);
                chooser.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
                );

                Activity activity = getActivity();
                if (activity != null) {
                    activity.startActivity(chooser);
                } else {
                    context.startActivity(chooser);
                }
                call.resolve();
            } catch (ActivityNotFoundException e) {
                call.reject("No app available to share this file", e);
            } catch (Exception e) {
                String msg = e.getMessage();
                call.reject(msg != null && !msg.isEmpty() ? msg : "Unable to share file", e);
            }
        };

        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(launcher);
        } else {
            launcher.run();
        }
    }

    private HttpURLConnection openConnectionWithRedirects(String initialUrl, String authHeader)
        throws IOException {
        URL currentUrl = validateHttpUrl(new URL(initialUrl));
        final String initialOrigin = originKey(currentUrl);
        final boolean hasAuth = authHeader != null && !authHeader.trim().isEmpty();

        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            HttpURLConnection conn = (HttpURLConnection) currentUrl.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setUseCaches(false);

            // Forward Authorization only to the original origin to avoid leaking tokens on cross-origin redirects.
            if (hasAuth && originKey(currentUrl).equals(initialOrigin)) {
                conn.setRequestProperty("Authorization", authHeader.trim());
            }

            int code = conn.getResponseCode();
            if (isRedirectCode(code)) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new IOException("Redirect response missing Location header (HTTP " + code + ")");
                }
                if (hop == MAX_REDIRECTS) {
                    throw new IOException("Too many redirects");
                }
                currentUrl = validateHttpUrl(new URL(currentUrl, location.trim()));
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects");
    }

    private static boolean isRedirectCode(int code) {
        return code == HttpURLConnection.HTTP_MOVED_PERM
            || code == HttpURLConnection.HTTP_MOVED_TEMP
            || code == HttpURLConnection.HTTP_SEE_OTHER
            || code == 307
            || code == 308;
    }

    private static URL validateHttpUrl(URL url) throws IOException {
        String protocol = url.getProtocol();
        if (protocol == null) {
            throw new IOException("Invalid URL protocol");
        }
        String lower = protocol.toLowerCase(Locale.ROOT);
        if (!"http".equals(lower) && !"https".equals(lower)) {
            throw new IOException("Unsupported URL protocol: " + protocol);
        }
        return url;
    }

    private static String originKey(URL url) {
        String protocol = url.getProtocol().toLowerCase(Locale.ROOT);
        String host = url.getHost().toLowerCase(Locale.ROOT);
        int port = url.getPort();
        if (port < 0) {
            port = "https".equals(protocol) ? 443 : 80;
        }
        return protocol + "://" + host + ":" + port;
    }

    private SavedFileResult writeStreamToDownloads(InputStream in, String safeName, String mimeType)
        throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return writeViaMediaStore(in, safeName, mimeType);
        }
        return writeViaLegacyDownloads(in, safeName, mimeType);
    }

    private SavedFileResult writeViaMediaStore(InputStream in, String safeName, String mimeType)
        throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
        values.put(
            MediaStore.MediaColumns.RELATIVE_PATH,
            Environment.DIRECTORY_DOWNLOADS + "/"
        );
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        Uri itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (itemUri == null) {
            throw new IOException("Failed to create MediaStore download entry");
        }

        long totalBytes = 0L;
        boolean finalized = false;
        try {
            try (OutputStream out = resolver.openOutputStream(itemUri)) {
                if (out == null) {
                    throw new IOException("Failed to open output stream for download");
                }
                totalBytes = copyStream(in, out);
                out.flush();
            }

            ContentValues finishValues = new ContentValues();
            finishValues.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(itemUri, finishValues, null, null);
            finalized = true;

            String actualName = queryDisplayName(resolver, itemUri, safeName);
            return new SavedFileResult(itemUri, actualName, totalBytes);
        } catch (IOException | RuntimeException e) {
            if (!finalized) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (Exception ignored) {
                }
            }
            throw e;
        }
    }

    @SuppressWarnings("deprecation")
    private SavedFileResult writeViaLegacyDownloads(InputStream in, String safeName, String mimeType)
        throws IOException {
        File targetDir = Environment.getExternalStoragePublicDirectory(
            Environment.DIRECTORY_DOWNLOADS
        );
        if (!targetDir.exists() && !targetDir.mkdirs()) {
            throw new IOException("Could not create Downloads directory");
        }

        File outFile = allocateUniqueFile(targetDir, safeName);
        long totalBytes;
        try (FileOutputStream out = new FileOutputStream(outFile)) {
            totalBytes = copyStream(in, out);
            out.flush();
        } catch (IOException | RuntimeException e) {
            if (outFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                outFile.delete();
            }
            throw e;
        }

        Context context = getContext();
        try {
            DownloadManager downloadManager = (DownloadManager) context.getSystemService(
                Context.DOWNLOAD_SERVICE
            );
            if (downloadManager != null && totalBytes > 0) {
                downloadManager.addCompletedDownload(
                    outFile.getName(),
                    "Guardado en Descargas",
                    true,
                    mimeType,
                    outFile.getAbsolutePath(),
                    totalBytes,
                    false
                );
            }
        } catch (Exception ignored) {
        }

        try {
            MediaScannerConnection.scanFile(
                context,
                new String[] { outFile.getAbsolutePath() },
                new String[] { mimeType },
                null
            );
        } catch (Exception ignored) {
        }

        Uri contentUri;
        try {
            contentUri = FileProvider.getUriForFile(
                context,
                context.getPackageName() + ".fileprovider",
                outFile
            );
        } catch (Exception e) {
            contentUri = Uri.fromFile(outFile);
        }
        return new SavedFileResult(contentUri, outFile.getName(), totalBytes);
    }

    private void postDownloadNotification(SavedFileResult saved, String mimeType) {
        try {
            Context context = getContext();
            if (context == null || saved == null) {
                return;
            }
            if (
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED
            ) {
                return;
            }

            NotificationManager notificationManager = (NotificationManager) context.getSystemService(
                Context.NOTIFICATION_SERVICE
            );
            if (notificationManager == null) {
                return;
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel channel = new NotificationChannel(
                    NOTIFICATION_CHANNEL_ID,
                    NOTIFICATION_CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_DEFAULT
                );
                channel.setDescription("Notificaciones de archivos descargados desde NexDrive");
                notificationManager.createNotificationChannel(channel);
            }

            int notificationId = NOTIFICATION_ID_COUNTER.getAndIncrement();
            PendingIntent tapIntent = null;
            if (saved.uri != null && "content".equalsIgnoreCase(saved.uri.getScheme())) {
                try {
                    String resolvedMime = resolveMimeType(mimeType, null, saved.actualName);
                    Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                    viewIntent.setDataAndType(saved.uri, resolvedMime);
                    viewIntent.addFlags(
                        Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
                    );
                    int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        piFlags |= PendingIntent.FLAG_IMMUTABLE;
                    }
                    tapIntent = PendingIntent.getActivity(
                        context,
                        notificationId,
                        viewIntent,
                        piFlags
                    );
                } catch (Exception ignored) {
                    tapIntent = null;
                }
            }

            NotificationCompat.Builder builder = new NotificationCompat.Builder(
                context,
                NOTIFICATION_CHANNEL_ID
            )
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(saved.actualName)
                .setContentText("Guardado en Descargas")
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT);

            if (tapIntent != null) {
                builder.setContentIntent(tapIntent);
            }

            notificationManager.notify(notificationId, builder.build());
        } catch (Throwable ignored) {
            // Never fail a completed file download due to notification issues or missing permission.
        }
    }

    private static long copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buffer = new byte[BUFFER_SIZE];
        long total = 0L;
        int read;
        while ((read = in.read(buffer)) != -1) {
            out.write(buffer, 0, read);
            total += read;
        }
        return total;
    }

    private static File allocateUniqueFile(File dir, String safeName) {
        File candidate = new File(dir, safeName);
        if (!candidate.exists()) {
            return candidate;
        }

        int dot = safeName.lastIndexOf('.');
        String base = dot > 0 ? safeName.substring(0, dot) : safeName;
        String ext = dot > 0 ? safeName.substring(dot) : "";

        for (int index = 1; index < 10_000; index++) {
            String nextName = base + " (" + index + ")" + ext;
            candidate = new File(dir, nextName);
            if (!candidate.exists()) {
                return candidate;
            }
        }
        return new File(dir, System.currentTimeMillis() + "_" + safeName);
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri, String fallback) {
        try (Cursor cursor = resolver.query(
            uri,
            new String[] { OpenableColumns.DISPLAY_NAME },
            null,
            null,
            null
        )) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0 && !cursor.isNull(idx)) {
                    String name = cursor.getString(idx);
                    if (name != null && !name.trim().isEmpty()) {
                        return name;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return fallback;
    }

    private static String sanitizeFilename(String raw) {
        if (raw == null) {
            return "archivo";
        }
        String name = raw.replace('\\', '/');
        int lastSlash = name.lastIndexOf('/');
        if (lastSlash >= 0) {
            name = name.substring(lastSlash + 1);
        }

        // Strip control characters and reserved path/filename characters
        name = name.replaceAll("[\\x00-\\x1F\\x7F<>:\"/\\\\|?*]", "_");

        // Remove any traversal sequences
        while (name.contains("..")) {
            name = name.replace("..", ".");
        }

        name = name.trim();
        while (name.startsWith(".")) {
            name = name.substring(1);
        }
        while (name.endsWith(".")) {
            name = name.substring(0, name.length() - 1);
        }
        name = name.trim();

        if (name.isEmpty()) {
            return "archivo";
        }

        if (name.length() > MAX_FILENAME_LENGTH) {
            int dot = name.lastIndexOf('.');
            if (dot > 0 && name.length() - dot <= 16) {
                String ext = name.substring(dot);
                int keep = MAX_FILENAME_LENGTH - ext.length();
                if (keep > 0) {
                    name = name.substring(0, keep) + ext;
                } else {
                    name = name.substring(0, MAX_FILENAME_LENGTH);
                }
            } else {
                name = name.substring(0, MAX_FILENAME_LENGTH);
            }
        }

        return name;
    }

    private static String stripContentTypeParams(String contentType) {
        if (contentType == null) {
            return null;
        }
        int semi = contentType.indexOf(';');
        String clean = (semi >= 0 ? contentType.substring(0, semi) : contentType).trim();
        return clean.isEmpty() ? null : clean;
    }

    private static String resolveMimeType(String primary, String secondary, String filename) {
        String cleanPrimary = stripContentTypeParams(primary);
        if (
            cleanPrimary != null
            && !cleanPrimary.equalsIgnoreCase("application/octet-stream")
            && !cleanPrimary.equals("*/*")
        ) {
            return cleanPrimary;
        }

        String cleanSecondary = stripContentTypeParams(secondary);
        if (
            cleanSecondary != null
            && !cleanSecondary.equalsIgnoreCase("application/octet-stream")
            && !cleanSecondary.equals("*/*")
        ) {
            return cleanSecondary;
        }

        if (filename != null) {
            int dot = filename.lastIndexOf('.');
            if (dot >= 0 && dot < filename.length() - 1) {
                String ext = filename.substring(dot + 1).toLowerCase(Locale.ROOT);
                String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (guessed != null && !guessed.trim().isEmpty()) {
                    return guessed;
                }
            }
        }

        return "application/octet-stream";
    }
}
