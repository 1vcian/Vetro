// Vetro's WebView test app: a page drawn by Chromium inside Android, through
// the guest's GPU path (gfxstream on WebGL2). Chromium's compositor and Skia
// use GL in ways simple apps never do (shaders deleted after linking, index
// data uploaded through ARRAY_BUFFER: ArchiveBox's PRs #1 and #4), so a bug
// there shows here as missing text or images while backgrounds still draw.
//
// Three bands, top to bottom: red; huge black text on white; a yellow SVG
// circle on green. tests/web/android-chrome.mjs checks the pixels of each.
// "vetro-webpage: loaded" goes to the log when the page has finished.
package it.vetro.webpage;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.net.http.SslError;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

public class Main extends Activity {
    static final String FIXTURE_HOST = "https-fixture.vetro.test";
    static final String PAGE = "<!doctype html><html><head><meta name=viewport content='width=device-width'>"
        + "<style>html,body{margin:0;height:100%;overflow:hidden;font-family:sans-serif}"
        + "div{height:33.4%;display:flex;align-items:center;justify-content:center}"
        + "#a{background:#c62828}#b{background:#fff;color:#000;font-weight:900;font-size:24vh;line-height:1}"
        + "#c{background:#2e7d32}img{height:80%}</style></head><body>"
        + "<div id=a></div><div id=b>VETRO WEB</div><div id=c><img src=\"data:image/svg+xml,"
        + "%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'%3E%3Ccircle cx='5' cy='5' r='5' fill='%23fdd835'/%3E%3C/svg%3E\">"
        + "</div></body></html>";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        WebView w = new WebView(this);
        w.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                Log.i("vetro-webpage", "loaded");
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                Log.i("vetro-webpage", "error " + err.getErrorCode() + " " + err.getDescription() + " " + req.getUrl());
            }

            // The out-of-band HTTPS test's server (tests/web/android-tls.mjs)
            // has a certificate of its own: accepted for that host only.
            // Nothing is added to the system's trust; the decryption does
            // not depend on it.
            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                Log.i("vetro-webpage", "certificate of " + error.getUrl() + ": " + error.getPrimaryError());
                if (error.getUrl() != null && error.getUrl().startsWith("https://" + FIXTURE_HOST + "/")) {
                    handler.proceed();
                } else {
                    handler.cancel();
                }
            }
        });
        setContentView(w);
        // `-d https://...` (or `--es url https://...`): that page instead of
        // the built-in one.
        String url = getIntent().getDataString();
        if (url == null) {
            url = getIntent().getStringExtra("url");
        }
        if (url != null) {
            Log.i("vetro-webpage", "loading " + url);
            w.loadUrl(url);
        } else {
            w.loadDataWithBaseURL(null, PAGE, "text/html", "utf-8", null);
        }
    }
}
