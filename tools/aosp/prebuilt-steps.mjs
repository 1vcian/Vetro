// Guest commands of the ready-made phone maker (prebuilt-chrome.mjs) that
// are not the page's own: kept here so they can be tested without a phone.

/**
 * ADR 0083: the command that gives a catalog app a vdex (`verify`), forced
 * so it is redone even if ART thinks the app is up to date.
 */
export function verifyAppCommand(pkg) {
  if (!/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(pkg)) throw new Error(`not a package name: ${pkg}`);
  return `cmd package compile -m verify -f ${pkg}`;
}
