// A Conscrypt TLS client for the guest (tools/aosp/tls-handshake.mjs): runs
// with app_process, times each connection's phases with System.nanoTime.
//
//   CLASSPATH=/data/local/tmp/tlsprobe.dex app_process / TlsProbe HOST[,HOST...]
//
// One line per connection: name, DNS, TCP connect, handshake (and in it the
// trust manager's checkServerTrusted), the request's answer, protocol, cipher
// suite, whether the session was resumed. The first connection pays the
// process's cold code; the second to the same name resumes the session
// (Conscrypt's client cache); another name on the same server is a full
// handshake with warm code.
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509ExtendedTrustManager;
import javax.net.ssl.X509TrustManager;

public class TlsProbe {
  static long verifyNs;

  static final class Timed extends X509ExtendedTrustManager {
    final X509ExtendedTrustManager d;
    Timed(X509ExtendedTrustManager d) { this.d = d; }
    public void checkClientTrusted(X509Certificate[] c, String a) throws CertificateException { d.checkClientTrusted(c, a); }
    public void checkServerTrusted(X509Certificate[] c, String a) throws CertificateException {
      long t = System.nanoTime();
      try { d.checkServerTrusted(c, a); } finally { verifyNs += System.nanoTime() - t; }
    }
    public void checkClientTrusted(X509Certificate[] c, String a, Socket s) throws CertificateException { d.checkClientTrusted(c, a, s); }
    public void checkServerTrusted(X509Certificate[] c, String a, Socket s) throws CertificateException {
      long t = System.nanoTime();
      try { d.checkServerTrusted(c, a, s); } finally { verifyNs += System.nanoTime() - t; }
    }
    public void checkClientTrusted(X509Certificate[] c, String a, SSLEngine e) throws CertificateException { d.checkClientTrusted(c, a, e); }
    public void checkServerTrusted(X509Certificate[] c, String a, SSLEngine e) throws CertificateException {
      long t = System.nanoTime();
      try { d.checkServerTrusted(c, a, e); } finally { verifyNs += System.nanoTime() - t; }
    }
    public X509Certificate[] getAcceptedIssuers() { return d.getAcceptedIssuers(); }
  }

  static String ms(long ns) { return String.format("%.0f", ns / 1e6); }

  public static void main(String[] args) throws Exception {
    long t0 = System.nanoTime();
    TrustManagerFactory f = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    f.init((KeyStore) null);
    X509ExtendedTrustManager tm = null;
    for (TrustManager t : f.getTrustManagers()) if (t instanceof X509ExtendedTrustManager) tm = (X509ExtendedTrustManager) t;
    SSLContext ctx = SSLContext.getInstance("TLS");
    ctx.init(null, new TrustManager[] { new Timed(tm) }, null);
    System.out.println("tlsprobe setup_ms=" + ms(System.nanoTime() - t0) + " provider=" + ctx.getProvider().getName());
    for (String host : args[0].split(",")) {
      try {
        one(ctx, host);
      } catch (Exception x) {
        System.out.println("tlsprobe host=" + host + " error=" + x + (x.getCause() != null ? " cause=" + x.getCause() : "") + " verify_ms=" + ms(verifyNs));
      }
    }
    // Conscrypt's and the runtime's threads would keep app_process alive.
    System.exit(0);
  }

  static void one(SSLContext ctx, String host) throws Exception {
    {
      verifyNs = 0;
      long a = System.nanoTime();
      InetAddress ip = InetAddress.getByName(host);
      long b = System.nanoTime();
      Socket raw = new Socket();
      raw.connect(new InetSocketAddress(ip, 443), 30000);
      long c = System.nanoTime();
      SSLSocket s = (SSLSocket) ctx.getSocketFactory().createSocket(raw, host, 443, true);
      s.startHandshake();
      long d = System.nanoTime();
      SSLSession ses = s.getSession();
      OutputStream o = s.getOutputStream();
      o.write(("GET /probe HTTP/1.1\r\nHost: " + host + "\r\nConnection: close\r\n\r\n").getBytes("US-ASCII"));
      o.flush();
      InputStream in = s.getInputStream();
      byte[] buf = new byte[4096];
      int n = 0;
      for (int r; (r = in.read(buf)) > 0;) n += r;
      long e = System.nanoTime();
      s.close();
      System.out.println("tlsprobe host=" + host + " dns_ms=" + ms(b - a) + " tcp_ms=" + ms(c - b) + " handshake_ms=" + ms(d - c)
          + " verify_ms=" + ms(verifyNs) + " response_ms=" + ms(e - d) + " bytes=" + n + " protocol=" + ses.getProtocol()
          + " suite=" + ses.getCipherSuite() + " id=" + (ses.getId().length > 0 ? String.format("%02x%02x", ses.getId()[0], ses.getId()[1]) : "-"));
    }
  }
}
