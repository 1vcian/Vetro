// A probe for ADR 0081 ("Turning with the frame"), not shipped: does a
// shell-uid process learn, in-process, when a rotation has reached the
// screen? It prints, with the guest's uptime in ms:
// - `rotation <n> <ms>`: WindowManager's rotation watcher (the moment the
//   rotation changes, as the page's sources report it);
// - `display <w>x<h> <transform> <ms>`: SurfaceFlinger's window infos
//   (WindowInfosListener, the input side of composition: ACCESS_SURFACE_FLINGER,
//   which the shell has) whenever the default display's logical size or
//   transform changes, i.e. when the composition uses the new orientation;
// - `calls <n> <ms>` every 20 window-info callbacks (their count is the cost).
// Run in the background as `app_process / RotationShown` (it sleeps until
// killed). Built like RotationWatch (build.sh, CLASS=RotationShown).

import android.os.ServiceManager;
import android.os.SystemClock;
import android.view.IRotationWatcher;
import android.view.IWindowManager;
import android.view.InputWindowHandle;
import android.window.WindowInfosListener;

public final class RotationShown {
    static String last = "";
    static int calls = 0;

    static synchronized void out(String s) {
        System.out.println(s + " " + SystemClock.uptimeMillis());
        System.out.flush();
    }

    public static void main(String[] args) throws Exception {
        IWindowManager wm = IWindowManager.Stub.asInterface(ServiceManager.getService("window"));
        int now = wm.watchRotation(new IRotationWatcher.Stub() {
            @Override
            public void onRotationChanged(int rotation) {
                out("rotation " + rotation);
            }
        }, 0);
        out("rotation " + now);
        WindowInfosListener l = new WindowInfosListener() {
            @Override
            public void onWindowInfosChanged(InputWindowHandle[] windows, DisplayInfo[] displays) {
                show(displays);
            }
        };
        show(l.register().second);
        while (true) Thread.sleep(3_600_000);
    }

    static synchronized void show(WindowInfosListener.DisplayInfo[] displays) {
        if (++calls % 20 == 0) out("calls " + calls);
        for (WindowInfosListener.DisplayInfo d : displays) {
            if (d.mDisplayId != 0) continue;
            String s = d.mLogicalSize.getWidth() + "x" + d.mLogicalSize.getHeight() + " " + d.mTransform.toShortString();
            if (!s.equals(last)) {
                last = s;
                out("display " + s);
            }
        }
    }
}
