import ssl
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from vetro_connect import tls

# A throwaway self-signed CA (no key kept): only its presence in the store matters.
CA = """-----BEGIN CERTIFICATE-----
MIIBZjCCAQygAwIBAgIUNiDpybCWH5nDxE5XzaxI7FWzxSYwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNVmV0cm8gdGVzdCBDQTAgFw0yNjExMjkyMTU0MjdaGA8yMTI2
MTEwNTIxNTQyN1owGDEWMBQGA1UEAwwNVmV0cm8gdGVzdCBDQTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABH521uDlg1JoSUAE3cs3aUnDOOt6qSh/I9MXnHS7Hs5j
F5mYWYy7eTnlGM6PB5DpGgpOgo6CMl5RHb2S4c0hJI+jMjAwMB0GA1UdDgQWBBS0
UkcZfmzvcqBRm5AhLxG16VeqWDAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMC
A0gAMEUCIQCbNFrodr3zoAUxxz+k7a+4wTKAa1rJjX8ZbLR3MFlYMgIgRK0GAzyH
dNn+s7GbO+OiHSIB5hy4e+vypcl8gS+p9go=
-----END CERTIFICATE-----
"""


def empty_store():
    # What a python.org macOS build without "Install Certificates" gives.
    return ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)


NO_PATHS = ssl.DefaultVerifyPaths(None, None, "SSL_CERT_FILE", "/nonexistent/cert.pem", "SSL_CERT_DIR", "/nonexistent/certs")


class TlsTests(unittest.TestCase):
    def test_empty_python_store_falls_back_to_system_bundle(self):
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "cert.pem"
            bundle.write_text(CA)
            with patch("ssl.create_default_context", empty_store), patch("ssl.get_default_verify_paths", return_value=NO_PATHS), \
                    patch.dict("os.environ", {}, clear=True):
                ctx = tls.make_context([str(Path(tmp) / "missing.pem"), str(bundle)])
        self.assertEqual(ctx.cert_store_stats()["x509_ca"], 1)
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)

    def test_no_bundle_keeps_verification_on(self):
        with patch("ssl.create_default_context", empty_store), patch("ssl.get_default_verify_paths", return_value=NO_PATHS), \
                patch.dict("os.environ", {}, clear=True):
            ctx = tls.make_context(["/nonexistent/a.pem"])
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)

    def test_working_default_store_is_kept(self):
        loaded = empty_store()
        loaded.load_verify_locations(cadata=CA)
        with patch("ssl.create_default_context", return_value=loaded):
            self.assertIs(tls.make_context(["/should/not/be/read.pem"]), loaded)


if __name__ == "__main__":
    unittest.main()
