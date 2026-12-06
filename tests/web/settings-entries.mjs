// The Settings-entries check's pure parts (tests/web/browser-settings-entries.mjs),
// unit-tested in tests/web/unit.mjs.

/**
 * Top-level Settings entries known to crash, per image version (the
 * manifest's `version`), by fragment class. An image not listed: none (the
 * gate). fc198d7 and c60d1ad: Connected devices, Accessibility, Safety &
 * emergency (causes below and in docs/progress/M5.md; fixed in the next image).
 */
const NO_BLUETOOTH_NO_EMERGENCY = [
  // No Bluetooth stack: BluetoothAdapter.getDefaultAdapter() is null and
  // SavedBluetoothDeviceUpdater.forceUpdate (:61) calls isEnabled() on it.
  'com.android.settings.connecteddevice.ConnectedDeviceDashboardFragment',
  // No Bluetooth stack: AccessibilityHearingAidPreferenceController's
  // constructor (:73-75) throws on the null LocalBluetoothManager, so use()
  // is null in AccessibilitySettings.onAttach (:201-202).
  'com.android.settings.accessibility.AccessibilitySettings',
  // EmergencyInfo is not in the image (vetro_arm64.mk leaves out
  // telephony_system_ext.mk): "Unknown authority com.android.emergency.gesture"
  // from EmergencyNumberUtils.getEmergencyGestureEnabled (:150) in onResume.
  'com.android.settings.emergency.EmergencyDashboardFragment',
];
export const KNOWN_CRASHES = {
  'android-15.0.0_r36-BP1A.250505.005.D1-fc198d7': NO_BLUETOOTH_NO_EMERGENCY,
  'android-15.0.0_r36-BP1A.250505.005.D1-c60d1ad': NO_BLUETOOTH_NO_EMERGENCY,
};

/**
 * The verdict over a report's entries ({ title, fragment, result }) for the
 * known crashes `known`: { ok, failures, fixed }.
 */
export function settingsVerdict(entries, known = []) {
  const failures = [];
  const fixed = [];
  for (const e of entries) {
    if (e.result === 'crash' && !known.includes(e.fragment)) failures.push(`${e.title} (${e.fragment ?? 'fragment unknown'}) crashes Settings`);
    if (e.result === 'anr') failures.push(`${e.title} (${e.fragment ?? 'fragment unknown'}) did not answer (ANR)`);
    if (e.result === 'left Settings') failures.push(`${e.title} (${e.fragment ?? 'fragment unknown'}) left Settings without a crash record`);
  }
  for (const k of known) {
    const e = entries.find((x) => x.fragment === k);
    if (e && e.result !== 'crash') fixed.push(`${e.title} (${k}) opened: fixed, remove from the list`);
    if (!e) failures.push(`${k}: a known crash not found among the entries`);
  }
  if (entries.length <= 3) failures.push(`only ${entries.length} entries read`);
  return { ok: failures.length === 0, failures, fixed };
}

/** The top-level entries in a uiautomator dump of Settings' home: [{ title, x, y }]. */
export function settingsEntries(xml) {
  const out = [];
  for (const m of xml.matchAll(/<node [^>]*?text="([^"]+)"[^>]*?resource-id="android:id\/title"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)) {
    const [x1, y1, x2, y2] = m.slice(2, 6).map(Number);
    if (x2 > x1 && y2 > y1) out.push({ title: m[1], x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) });
  }
  return out;
}
