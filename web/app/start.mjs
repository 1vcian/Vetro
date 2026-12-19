// The page's entry point. Normally the emulator in this browser (main.mjs).
// Opened by Vetro Connect with "Run Android on this computer"
// (`?gateway=http://127.0.0.1:<port>#local=<key>`), the same page drives the
// Android that Connect runs on this computer with its hardware accelerator:
// the workspace module comes from that Connect, which checks the key.
// Only a loopback gateway is accepted, so a link cannot load code from
// another host into this origin.
// The key leaves the address bar once the workspace has read it
// (local-key.mjs); a reload finds it again in this tab.
import { connectLocalUrl, peekLocalKey } from './local-key.mjs';

// The diagnostic report (ADR 0095), loaded on its own and not awaited: it
// opens even if the app fails to load, and a report that cannot load (a
// failed request, a syntax this browser lacks) never keeps the app or the
// browser notice from starting. Its buttons stay hidden until it has loaded.
import('./report.mjs').then((m) => m.installReport()).catch((e) => console.warn(`diagnostic report not available: ${e.message ?? e}`));

const gateway = new URLSearchParams(location.search).get('gateway');
const localKey = peekLocalKey();
const local = /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(gateway ?? '') && /^local=|^$/.test(location.hash.slice(1)) && localKey !== '';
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
    const line = document.querySelector('#progress-text');
    line.textContent =
      'Vetro cannot reach Vetro Connect on this computer. Check that Connect is running, allow this site to access ' +
      'this computer (the icon at the left of the address bar, "Local network access"), then reload the page';
    const direct = connectLocalUrl(gateway, localKey);
    if (direct) {
      const link = document.createElement('a');
      link.href = direct;
      link.textContent = 'open Vetro Connect directly';
      line.append(' — or on Safari and other browsers that block local requests from HTTPS, ', link, '.');
    } else {
      line.append('.');
    }
  }
}
