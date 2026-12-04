// The page's entry point. Normally the emulator in this browser (main.mjs).
// Opened by Vetro Connect with "Run Android on this computer"
// (`?gateway=http://127.0.0.1:<port>#local=<key>`), the same page drives the
// Android that Connect runs on this computer with its hardware accelerator:
// the workspace module comes from that Connect, which checks the key.
// Only a loopback gateway is accepted, so a link cannot load code from
// another host into this origin.
// The key leaves the address bar once the workspace has read it
// (local-key.mjs); a reload finds it again in this tab.
import { peekLocalKey } from './local-key.mjs';

const gateway = new URLSearchParams(location.search).get('gateway');
const local = /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(gateway ?? '') && /^local=|^$/.test(location.hash.slice(1)) && peekLocalKey() !== '';
if (!local) {
  // A first visit that asks for cores is reloaded once under the isolation
  // worker (isolation.js, ADR 0042 and 0076): start nothing before it.
  await globalThis.vetroIsolation;
  await import('./main.mjs');
}
else {
  try {
    // Chrome asks once whether this site may reach this computer (the
    // `loopback-network` permission); a fetch waits for the answer.
    await fetch(new URL('/health', gateway), {cache: 'no-store'});
    await import(new URL('/machine/app/main.mjs', gateway).href);
  } catch {
    document.querySelector('#progress-text').textContent =
      'Vetro cannot reach Vetro Connect on this computer. Check that Connect is running, allow this site to access ' +
      'this computer (the icon at the left of the address bar, "Local network access"), then reload the page.';
  }
}
