/*
 * Guest TLS client of the out-of-band HTTPS decryption test (ADR 0092,
 * tests/boot/tests/tls.rs).
 *
 *   vetro-tls-client ADDRESS PORT PATH CIPHERSUITE OUT
 *
 * TLS 1.3 only, with the one cipher suite given, SNI "tls.example". The
 * server certificate is not verified: there is no CA in the guest, and the
 * decryption from outside does not depend on trust (nothing is intercepted).
 * Sends "GET /PATH HTTP/1.0", writes every byte it reads to OUT and prints
 *   VETRO-TLS <negotiated suite> <bytes read>
 * Static (musl, OpenSSL from Alpine), stripped: the test finds no symbols.
 */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static int fail(const char *what) {
    fprintf(stderr, "vetro-tls-client: %s\n", what);
    ERR_print_errors_fp(stderr);
    return 1;
}

int main(int argc, char **argv) {
    if (argc != 6) {
        fprintf(stderr, "usage: %s ADDRESS PORT PATH CIPHERSUITE OUT\n", argv[0]);
        return 2;
    }
    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx || !SSL_CTX_set_min_proto_version(ctx, TLS1_3_VERSION) ||
        !SSL_CTX_set_ciphersuites(ctx, argv[4]))
        return fail("context");
    SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, NULL);

    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_port = htons((unsigned short)atoi(argv[2]));
    if (fd < 0 || inet_pton(AF_INET, argv[1], &sa.sin_addr) != 1 ||
        connect(fd, (struct sockaddr *)&sa, sizeof sa) != 0)
        return fail("connect");

    SSL *ssl = SSL_new(ctx);
    if (!ssl || !SSL_set_fd(ssl, fd) || !SSL_set_tlsext_host_name(ssl, "tls.example"))
        return fail("session");
    if (SSL_connect(ssl) != 1)
        return fail("handshake");

    char req[512];
    int n = snprintf(req, sizeof req, "GET /%s HTTP/1.0\r\nHost: tls.example\r\n\r\n", argv[3]);
    if (n <= 0 || n >= (int)sizeof req || SSL_write(ssl, req, n) != n)
        return fail("write");

    FILE *out = fopen(argv[5], "wb");
    if (!out)
        return fail("output file");
    static char buf[16384];
    long total = 0;
    int r;
    while ((r = SSL_read(ssl, buf, sizeof buf)) > 0) {
        if (fwrite(buf, 1, (size_t)r, out) != (size_t)r)
            return fail("output write");
        total += r;
    }
    fclose(out);
    printf("VETRO-TLS %s %ld\n", SSL_get_cipher_name(ssl), total);
    SSL_shutdown(ssl);
    SSL_free(ssl);
    close(fd);
    SSL_CTX_free(ctx);
    return 0;
}
