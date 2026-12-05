// The guest's rotation watcher (ADR 0081): run by the page through adb as
// `app_process / --nice-name=vetro-rotation RotationWatch` (the command is
// ROTATION_WATCH in web/node/rotation-watch.mjs). It prints the default
// display's rotation (Surface.ROTATION_*, "rotation <n>") once at start and
// again on every change, as WindowManager reports it to rotation watchers
// (IWindowManager.watchRotation, the call scrcpy uses): no polling, nothing
// runs between changes. It exits when its stdin closes (the page's adb
// stream ended).
//
// Built by build.sh on the AOSP build machine (javac against the image's
// framework classes, d8); the dex goes into rotation-watch.mjs.

import android.os.ServiceManager;
import android.view.IRotationWatcher;
import android.view.IWindowManager;

public final class RotationWatch {
    public static void main(String[] args) throws Exception {
        IWindowManager wm = IWindowManager.Stub.asInterface(ServiceManager.getService("window"));
        int now = wm.watchRotation(new IRotationWatcher.Stub() {
            @Override
            public void onRotationChanged(int rotation) {
                System.out.println("rotation " + rotation);
                System.out.flush();
            }
        }, 0);
        System.out.println("rotation " + now);
        System.out.flush();
        while (System.in.read() >= 0) {
            // Nothing comes in: the read returns when the stream closes.
        }
        System.exit(0);
    }
}
