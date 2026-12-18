package com.vetro.probe;

import android.app.Activity;
import android.os.Bundle;
import android.widget.Button;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

/** Sends one synthetic event per tap to the Chrome acceptance test's TLS server. */
public class HttpsFixture extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        Button send = new Button(this);
        send.setText("Send HTTPS event");
        setContentView(send);
        send.setOnClickListener(v -> {
            send.setEnabled(false);
            new Thread(() -> {
                String result;
                try {
                    result = "HTTP " + post();
                } catch (Exception e) {
                    result = e.toString();
                }
                final String label = result;
                runOnUiThread(() -> {
                    send.setText(label);
                    send.setEnabled(true);
                });
            }).start();
        });
    }

    private int post() throws Exception {
        KeyStore trust = KeyStore.getInstance(KeyStore.getDefaultType());
        trust.load(null);
        try (InputStream cert = getResources().openRawResource(R.raw.fixture)) {
            trust.setCertificateEntry("fixture", CertificateFactory.getInstance("X.509").generateCertificate(cert));
        }
        TrustManagerFactory tm = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tm.init(trust);
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, tm.getTrustManagers(), null);
        URL endpoint = new URL("https://https-fixture.vetro.test/v1/eventi");
        HttpsURLConnection conn = (HttpsURLConnection) endpoint.openConnection();
        try {
            conn.setSSLSocketFactory(tls.getSocketFactory());
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(15000);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setDoOutput(true);
            try (OutputStream body = conn.getOutputStream()) {
                body.write("{\"event\":\"tap\",\"fixture\":1}".getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            // The whole body: every record of the response goes through the
            // app's TLS (the out-of-band decryption test compares it).
            try (InputStream in = code < 400 ? conn.getInputStream() : conn.getErrorStream()) {
                byte[] buf = new byte[8192];
                while (in != null && in.read(buf) > 0) {
                    // discard
                }
            }
            return code;
        } finally {
            conn.disconnect();
        }
    }
}
