/*! coi-serviceworker v0.1.7 - Guido Zuidhof and contributors, licensed under MIT */
let coepCredentialless = false;

// Vetro (ADR 0079): the requests this worker leaves to the browser, as if it
// were not there.
// - The emulator's own module (a same-origin `.wasm`): a response the worker
//   rebuilds has no place in the HTTP cache, and Chrome keeps the compiled
//   code of a module between visits (its WebAssembly code cache) only for a
//   response that has one. A same-origin fetch needs no CORP header, so the
//   page stays isolated.
// - Vetro Connect's local phone (`?gateway=http://127.0.0.1:<port>`, see
//   isolation.js) and any request to this computer: the page must not be
//   isolated by this worker, and a request to Connect must leave from the
//   page, where Chrome can ask for Local Network Access. The worker is
//   registered ahead of time by the landing page (early.js), so it may
//   already be there when Connect opens its page.
function vetroPassThrough(r, origin) {
    const u = new URL(r.url);
    if (/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname) && u.origin !== origin) return true;
    if (r.mode === "navigate" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(u.searchParams.get("gateway") ?? "")) return true;
    return r.method === "GET" && u.origin === origin && u.pathname.endsWith(".wasm");
}
if (typeof window === 'undefined') {
    self.addEventListener("install", () => self.skipWaiting());
    self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

    self.addEventListener("message", (ev) => {
        if (!ev.data) {
            return;
        } else if (ev.data.type === "deregister") {
            self.registration
                .unregister()
                .then(() => {
                    return self.clients.matchAll();
                })
                .then(clients => {
                    clients.forEach((client) => client.navigate(client.url));
                });
        } else if (ev.data.type === "coepCredentialless") {
            coepCredentialless = ev.data.value;
        }
    });

    self.addEventListener("fetch", function (event) {
        const r = event.request;
        if (r.cache === "only-if-cached" && r.mode !== "same-origin") {
            return;
        }
        if (vetroPassThrough(r, self.location.origin)) {
            return;
        }

        // Vetro (ADR 0076): a page loaded in a frame (an embedded phone on
        // another site, the live demo's) gets Document-Isolation-Policy
        // instead of COOP/COEP. It isolates that one document even when the
        // embedding page is not isolated, where COOP/COEP cannot (Chrome and
        // Edge 137+ on desktop; elsewhere the header is ignored and the page
        // keeps one core). `dip=0` in the page's address: COOP/COEP as before.
        const dip = r.mode === "navigate" && (r.destination === "iframe" || r.destination === "frame") &&
            !/[?&]dip=0(&|$)/.test(new URL(r.url).search);
        const request = (coepCredentialless && r.mode === "no-cors")
            ? new Request(r, {
                credentials: "omit",
            })
            : r;
        event.respondWith(
            fetch(request)
                .then((response) => {
                    if (response.status === 0) {
                        return response;
                    }

                    const newHeaders = new Headers(response.headers);
                    if (dip) {
                        newHeaders.set("Document-Isolation-Policy", "isolate-and-require-corp");
                        return new Response(response.body, {
                            status: response.status,
                            statusText: response.statusText,
                            headers: newHeaders,
                        });
                    }
                    newHeaders.set("Cross-Origin-Embedder-Policy",
                        coepCredentialless ? "credentialless" : "require-corp"
                    );
                    if (!coepCredentialless) {
                        newHeaders.set("Cross-Origin-Resource-Policy", "cross-origin");
                    }
                    newHeaders.set("Cross-Origin-Opener-Policy", "same-origin");

                    return new Response(response.body, {
                        status: response.status,
                        statusText: response.statusText,
                        headers: newHeaders,
                    });
                })
                .catch((e) => console.error(e))
        );
    });

} else {
    (() => {
        // You can customize the behavior of this script through a global `coi` variable.
        const coi = {
            shouldRegister: () => true,
            shouldDeregister: () => false,
            coepCredentialless: () => !(window.chrome || window.netscape),
            doReload: () => window.location.reload(),
            quiet: false,
            ...window.coi
        };

        const n = navigator;

        if (n.serviceWorker && n.serviceWorker.controller) {
            n.serviceWorker.controller.postMessage({
                type: "coepCredentialless",
                value: coi.coepCredentialless(),
            });

            if (coi.shouldDeregister()) {
                n.serviceWorker.controller.postMessage({ type: "deregister" });
            }
        }

        // If we're already coi: do nothing. Perhaps it's due to this script doing its job, or COOP/COEP are
        // already set from the origin server. Also if the browser has no notion of crossOriginIsolated, just give up here.
        if (window.crossOriginIsolated !== false || !coi.shouldRegister()) return;

        if (!window.isSecureContext) {
            !coi.quiet && console.log("COOP/COEP Service Worker not registered, a secure context is required.");
            return;
        }

        // In some environments (e.g. Chrome incognito mode) this won't be available
        if (n.serviceWorker) {
            n.serviceWorker.register(window.document.currentScript.src).then(
                (registration) => {
                    !coi.quiet && console.log("COOP/COEP Service Worker registered", registration.scope);

                    registration.addEventListener("updatefound", () => {
                        !coi.quiet && console.log("Reloading page to make use of updated COOP/COEP Service Worker.");
                        coi.doReload();
                    });

                    // If the registration is active, but it's not controlling the page
                    if (registration.active && !n.serviceWorker.controller) {
                        !coi.quiet && console.log("Reloading page to make use of COOP/COEP Service Worker.");
                        coi.doReload();
                    }
                },
                (err) => {
                    !coi.quiet && console.error("COOP/COEP Service Worker failed to register:", err);
                }
            );
        }
    })();
}
