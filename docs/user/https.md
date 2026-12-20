# HTTPS in clear

The **Network** tab can show what the phone's apps send and receive over
HTTPS, in clear, with nothing installed in the phone: no certificate
authority, no agent, no change to the app. Vetro watches the whole machine
from the outside. It sees the encrypted records as the app's own sockets
carry them, finds the TLS session secrets in the app's memory, and decrypts
the records itself. A secret counts only if it opens a real record (the
record's authentication tag must check), so what you see is exactly what the
app sent or received, or nothing.

## Turning it on

In the **Network** tab, tick **Decrypt HTTPS**. The first time, Vetro loads
the kernel's symbol table and type layout from the phone image (the same
ones the [Memory scanner](memory-scanner.md) uses). From then on:

- each TLS connection an app opens gets a line under the toolbar: the app,
  the server, and its status (`decrypted 14/14 records`, `searching memory
  for the secrets: 12 of 192 MiB`, `secrets not found ...`, or
  `not supported: ...` with the reason);
- the requests decrypted appear in the list with the others, marked
  **TLS**, with their headers and bodies decoded as usual, and in the HAR
  export;
- **Export key log** downloads the session secrets in the `SSLKEYLOGFILE`
  format, and **Export pcapng + keys** downloads the network capture with
  the secrets inside, which Wireshark opens and decrypts with no other file.
  Turn on **Allow subdissector to reassemble TCP streams out of order**
  (Preferences, Protocols, TCP; or `tshark -o
  tcp.reassemble_out_of_order:TRUE`): without it Wireshark sometimes stops
  following a connection after its first 16 KB of data, although every
  packet is in the file.

Only connections opened after you tick the box are followed. Untick it to
stop: the phone then runs exactly as before, and the secrets are forgotten.

## What it costs

Nothing while it is off. While it is on, each new connection costs a search
of the app's memory. Most searches end in under a second, but a search can
take up to about a minute, and the phone runs slower while it goes on (the
status line says so, with its progress). Apps are searched before the
phone's own system connections. The details and the measurements are in
the [design notes](https://github.com/1vcian/Vetro/blob/main/docs/adr/0092-tls-secrets-from-outside.md).

When the phone runs several cores in parallel (a computer with 6 threads or
more), the search needs the phone to stand still: while one goes on, the
cores run in turns, one at a time, and they go back to parallel when it
ends. Before 2026-12-20 Decrypt HTTPS saw no connection at all with the
cores in parallel. Measured since on an M2 Pro Mac with four cores: both
tested apps decrypted byte for byte in three runs; other computers and
Windows are not checked yet, and the project's automated tests run the
phone on one core
([ADR 0109](https://github.com/1vcian/Vetro/blob/main/docs/adr/0109-recording-refused-without-room-and-files-during-pause.md)).

## What is covered

- **TLS 1.3**, with the three standard cipher suites
  (AES-128-GCM, AES-256-GCM, ChaCha20-Poly1305).
- Apps that use the **platform's TLS** (Conscrypt, the system's BoringSSL):
  `HttpsURLConnection`, OkHttp and the libraries built on them. Tested on
  the current image.
- Apps that show web pages with the **WebView** (Chromium's own copy of
  BoringSSL). Tested on the current image.
- The method does not depend on the TLS library, so Chromium-based
  browsers, Cronet and Flutter apps may work too, but they have not been
  tested yet.

## What is not covered (yet)

- TLS 1.2 and older: the connection says `not supported`.
- QUIC and HTTP/3 (used by Chromium towards some servers): not TLS over
  TCP, not decrypted.
- A connection whose app had already ended, or closed it and wiped its
  TLS state, before the search reached it (short connections while many
  others are being searched).
- Connections that were already open when you ticked the box.

The status line of each connection says which case it is.
