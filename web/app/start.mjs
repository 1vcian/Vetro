// The page's entry point. Normally the emulator in this browser (main.mjs).
// Opened by Vetro Connect with "Run Android on this computer"
// (`?gateway=http://127.0.0.1:<port>#local=<key>`), the same page drives the
// Android that Connect runs on this computer with its hardware accelerator:
// the workspace module comes from that Connect, which checks the key.
// Only a loopback gateway is accepted, so a link cannot load code from
// another host into this origin.
const gateway = new URLSearchParams(location.search).get('gateway');
const local = /^#local=[\w-]{16,}$/.test(location.hash) && /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(gateway ?? '');
if (local) await import(new URL('/machine/app/main.mjs', gateway).href);
else await import('./main.mjs');
