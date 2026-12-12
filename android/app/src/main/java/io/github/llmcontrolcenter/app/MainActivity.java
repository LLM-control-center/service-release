package io.github.llmcontrolcenter.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Android app for LLM Control Center.
 *
 * A phone can't run the CLI sessions itself, so this app is a client of the Mac app:
 * it pairs once with the 6-digit code shown on the Mac (menu "휴대폰 연결…"), keeps the
 * access token, and shows the Mac's own UI in a WebView. Rooms, sessions and keys stay
 * on the Mac.
 */
public class MainActivity extends Activity {
    private static final String ASSET_PAGE = "file:///android_asset/connect.html";
    private static final int FILE_REQUEST = 1;
    private static final int DEFAULT_PORT = 4317;

    private WebView web;
    private SharedPreferences prefs;
    private ValueCallback<Uri[]> fileCallback;
    private boolean onConnectPage;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences("connection", MODE_PRIVATE);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0F1115"));
        setContentView(web);
        applyInsets();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false); // assets still load; nothing else on the phone does
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        CookieManager.getInstance().setAcceptCookie(true);

        web.addJavascriptInterface(new Bridge(), "LLMCC");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());

        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }

        if (savedInstanceState != null && web.restoreState(savedInstanceState) != null) {
            onConnectPage = savedInstanceState.getBoolean("onConnectPage");
        } else if (hasConnection()) {
            openApp();
        } else {
            showConnect(null);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
        out.putBoolean("onConnectPage", onConnectPage);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    // Edge-to-edge is on for new Android versions: keep the page clear of bars and keyboard.
    private void applyInsets() {
        if (Build.VERSION.SDK_INT >= 30) {
            web.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            web.setFitsSystemWindows(true);
        }
    }

    // ---- connection ----

    private boolean hasConnection() {
        return prefs.getString("base", null) != null && prefs.getString("token", null) != null;
    }

    private String base() {
        return prefs.getString("base", null);
    }

    private void openApp() {
        onConnectPage = false;
        // /?token=… stores the token as an HttpOnly cookie on the Mac's origin, then redirects to /.
        web.loadUrl(base() + "/?token=" + Uri.encode(prefs.getString("token", "")));
    }

    private void showConnect(String message) {
        onConnectPage = true;
        String url = ASSET_PAGE;
        if (message != null) url += "#" + Uri.encode(message);
        web.loadUrl(url);
    }

    private void handleBack() {
        if (web.canGoBack() && !onConnectPage) {
            web.goBack();
        } else if (!onConnectPage) {
            showConnect(null);
        } else {
            finish();
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleBack();
    }

    /** "192.168.0.12" / "192.168.0.12:4317" / "http://host:port" → "http://host:port". */
    static String normalize(String input) {
        String a = input == null ? "" : input.trim();
        if (a.isEmpty()) return null;
        if (!a.startsWith("http://") && !a.startsWith("https://")) a = "http://" + a;
        Uri u = Uri.parse(a);
        if (u.getHost() == null || u.getHost().isEmpty()) return null;
        int port = u.getPort() > 0 ? u.getPort() : DEFAULT_PORT;
        String host = u.getHost().contains(":") ? "[" + u.getHost() + "]" : u.getHost();
        return u.getScheme() + "://" + host + ":" + port;
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0 && out.size() < 64 * 1024) out.write(buf, 0, n);
        return out.toString("UTF-8");
    }

    private static JSONObject request(String url, String method, String body) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(5000);
        c.setReadTimeout(8000);
        c.setRequestMethod(method);
        c.setInstanceFollowRedirects(false);
        if (body != null) {
            c.setDoOutput(true);
            c.setRequestProperty("content-type", "application/json");
            try (OutputStream o = c.getOutputStream()) {
                o.write(body.getBytes(StandardCharsets.UTF_8));
            }
        }
        int status = c.getResponseCode();
        String text = readAll(status < 400 ? c.getInputStream() : c.getErrorStream());
        c.disconnect();
        JSONObject json = text.isEmpty() ? new JSONObject() : new JSONObject(text);
        json.put("_status", status);
        return json;
    }

    private void reportToPage(String error) {
        runOnUiThread(() -> {
            if (!onConnectPage) return;
            String arg = JSONObject.quote(error == null ? "" : error);
            web.evaluateJavascript("window.onPairResult && window.onPairResult(" + arg + ")", null);
        });
    }

    /** Called from connect.html only (checked on every call). */
    private class Bridge {
        private boolean fromConnectPage() {
            final boolean[] ok = {false};
            final Object lock = new Object();
            runOnUiThread(() -> {
                String url = web.getUrl();
                synchronized (lock) {
                    ok[0] = onConnectPage && url != null && url.startsWith(ASSET_PAGE);
                    lock.notifyAll();
                }
            });
            synchronized (lock) {
                try {
                    lock.wait(1000);
                } catch (InterruptedException ignored) {
                }
            }
            return ok[0];
        }

        @JavascriptInterface
        public String saved() {
            if (!fromConnectPage()) return "{}";
            try {
                JSONObject o = new JSONObject();
                String b = base();
                if (b != null) o.put("address", Uri.parse(b).getAuthority());
                o.put("name", prefs.getString("name", ""));
                o.put("connected", hasConnection());
                return o.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void reconnect() {
            if (!fromConnectPage() || !hasConnection()) return;
            runOnUiThread(MainActivity.this::openApp);
        }

        @JavascriptInterface
        public void forget() {
            if (!fromConnectPage()) return;
            prefs.edit().clear().apply();
            CookieManager.getInstance().removeAllCookies(null);
        }

        @JavascriptInterface
        public void pair(String address, String code) {
            if (!fromConnectPage()) return;
            new Thread(() -> {
                String b = normalize(address);
                if (b == null) {
                    reportToPage("주소를 다시 확인해 주세요. 예: 192.168.0.12:4317");
                    return;
                }
                try {
                    JSONObject hello = request(b + "/pair", "GET", null);
                    if (hello.getInt("_status") == 404) {
                        reportToPage("Mac 앱에서 '휴대폰에서 접속 허용'을 켜 주세요.");
                        return;
                    }
                    if (!"llm-control-center".equals(hello.optString("app"))) {
                        reportToPage("이 주소에서 LLM Control Center를 찾지 못했어요.");
                        return;
                    }
                    JSONObject body = new JSONObject();
                    body.put("code", code == null ? "" : code);
                    JSONObject res = request(b + "/pair", "POST", body.toString());
                    String token = res.optString("token", "");
                    if (res.getInt("_status") != 200 || token.isEmpty()) {
                        reportToPage(res.optString("error", "연결하지 못했어요."));
                        return;
                    }
                    prefs.edit()
                            .putString("base", b)
                            .putString("token", token)
                            .putString("name", hello.optString("name", res.optString("name", "")))
                            .apply();
                    runOnUiThread(MainActivity.this::openApp);
                } catch (Exception e) {
                    reportToPage("Mac에 닿지 않아요. 같은 Wi-Fi(또는 Tailscale)인지, Mac 앱이 켜져 있는지 확인해 주세요.");
                }
            }).start();
        }
    }

    // ---- WebView behaviour ----

    private boolean isAppUrl(Uri u) {
        String b = base();
        if (b == null) return false;
        Uri bu = Uri.parse(b);
        int port = u.getPort() > 0 ? u.getPort() : ("https".equals(u.getScheme()) ? 443 : 80);
        return bu.getScheme().equals(u.getScheme()) && bu.getHost().equalsIgnoreCase(u.getHost()) && bu.getPort() == port;
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if (u.toString().startsWith(ASSET_PAGE) || isAppUrl(u)) return false;
            // Links to anywhere else open in the phone's browser.
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, u));
            } catch (ActivityNotFoundException ignored) {
            }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
            if (req.isForMainFrame() && !onConnectPage) {
                showConnect("Mac에 연결하지 못했어요. Mac 앱이 켜져 있고 '휴대폰에서 접속 허용'이 켜져 있는지 확인해 주세요.");
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest req, WebResourceResponse res) {
            if (req.isForMainFrame() && !onConnectPage && res.getStatusCode() == 401) {
                // The Mac revoked access ("연결된 휴대폰 모두 끊기"): pair again.
                prefs.edit().remove("token").apply();
                showConnect("Mac에서 연결을 끊었어요. 새 코드로 다시 연결해 주세요.");
            }
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            try {
                startActivityForResult(params.createIntent(), FILE_REQUEST);
                return true;
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                return false;
            }
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_REQUEST && fileCallback != null) {
            fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }
}
