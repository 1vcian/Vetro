// The Network tab's sample capture (ADR 0110): a small capture Vetro itself
// made, shown on request where the phone has no internet and the tab would
// be empty. `sample-traffic.json` is written by tests/web/android-tls.mjs
// (`buildSample`): two test apps on the emulated phone talk TLS 1.3 to that
// test's own local server, and Vetro decrypts them from outside (ADR 0092).
// It holds what the page showed of those requests, in the Worker's own
// shapes (`analysis` and `request`, vetro-analysis net/view.rs), and nothing
// of the phone's other traffic. No DOM: unit-tested in tests/web/unit.mjs.

export const SAMPLE_FORMAT = 'vetro-sample-traffic-1';

/** The only host a sample may name: the test's own server (a reserved .test name). */
export const SAMPLE_HOST = 'https-fixture.vetro.test';

/** Next to the app, downloaded only when the visitor asks for it. */
export const SAMPLE_URL = new URL('sample-traffic.json', import.meta.url).href;

/**
 * The sample from a running page: `list` is the page's `requests`, `details`
 * the `request` answers for the host's rows, `tls` the decryption's state.
 * Only what concerns `host` is kept, renumbered from 0.
 */
export function buildSample({ host, list, details, tls, recorded, commit }) {
  const rows = details.map((d, i) => ({ ...d, row: { ...d.row, i } }));
  const servers = new Set(rows.map((d) => d.row.server));
  const sample = {
    format: SAMPLE_FORMAT,
    recorded,
    commit,
    requests: {
      requests: rows.map((d) => d.row),
      dns: list.dns.filter((d) => d.name === host),
      tls: list.tls.filter((t) => t.sni === host),
    },
    details: rows,
    connections: tls.connections.filter((c) => servers.has(c.server) && c.records[0] > 0)
      .map(({ process, pid, client, server, host: name, status, bytes, records }) => ({ process, pid, client, server, host: name, status, bytes, records })),
  };
  return checkSample(sample);
}

/** `sample` if it is one this page can show, or an error saying what is wrong. */
export function checkSample(sample) {
  const bad = (why) => { throw new Error(`not a sample capture: ${why}`); };
  if (sample?.format !== SAMPLE_FORMAT) bad(`format ${sample?.format}`);
  const { requests, dns, tls } = sample.requests ?? {};
  if (!Array.isArray(requests) || !requests.length || !Array.isArray(dns) || !Array.isArray(tls)) bad('no requests');
  if (sample.details?.length !== requests.length) bad('a request without its detail');
  requests.forEach((r, i) => {
    if (r.i !== i || r.host !== SAMPLE_HOST || !r.secure) bad(`request ${i}: ${r.method} ${r.host}`);
    if (sample.details[i].row.url !== r.url) bad(`the detail of request ${i} is another request's`);
  });
  for (const d of dns) if (d.name !== SAMPLE_HOST) bad(`a lookup of ${d.name}`);
  for (const t of tls) if (t.sni !== SAMPLE_HOST) bad(`a connection to ${t.sni}`);
  if (!Array.isArray(sample.connections) || !sample.connections.length) bad('no decrypted connection');
  return sample;
}

/** Downloads the sample from this site. */
export async function loadSample(get = globalThis.fetch) {
  const r = await get(SAMPLE_URL);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return checkSample(await r.json());
}
