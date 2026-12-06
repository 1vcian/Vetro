// The guest's rotation watcher with the end of a turn (ADR 0081, "Turning
// with the frame"): run by the page through adb as
// `app_process / --nice-name=vetro-rotation RotationTurn`. It prints, with
// the guest's uptime in ms after the value:
// - `rotation <n> <ms>`: WindowManager's rotation watcher
//   (IWindowManager.watchRotation): the display's rotation changed, at the
//   start of the turn, before the turned frame is drawn;
// - `shown <n> <ms>`: the composition has taken that rotation: SurfaceFlinger's
//   window infos (WindowInfosListener, ACCESS_SURFACE_FLINGER, which the
//   shell has) report display 0's transform for rotation n. The listener is
//   registered only while a turn is in flight (from `rotation` until `shown`,
//   or CAP_MS), so between turns nothing runs but the rotation watcher;
// - `calls <k> <ms>` when a turn's listener is removed: the callbacks it took.
// At start: `rotation <n>`, then `shown <n>` once the composition is read.
// A second rotation during a turn retargets it; the listener's first
// callback (its registration) carries the current state, so a turn that
// completed before it is seen at once. It exits when its stdin closes (the
// page's adb stream ended).
//
// Built by build.sh on the AOSP build machine (CLASS=RotationTurn).

import android.graphics.Matrix;
import android.os.ServiceManager;
import android.os.SystemClock;
import android.view.IRotationWatcher;
import android.view.IWindowManager;
import android.view.InputWindowHandle;
import android.window.WindowInfosListener;

public final class RotationTurn {
    /** How long a turn's listener stays at most (uptime ms). */
    static final long CAP_MS = 10_000;

    static int target = -1;
    static long since = 0;
    static int calls = 0;
    static WindowInfosListener listener = null;

    static synchronized void out(String s) {
        System.out.println(s + " " + SystemClock.uptimeMillis());
        System.out.flush();
    }

    /** Surface.ROTATION_* of a physical-to-logical display transform, or -1. */
    static int rotationOf(Matrix m) {
        float[] v = new float[9];
        m.getValues(v);
        if (v[0] > 0.5f) return 0;
        if (v[0] < -0.5f) return 2;
        if (v[1] > 0.5f) return 1;
        if (v[1] < -0.5f) return 3;
        return -1;
    }

    static synchronized void turn(int rotation) {
        target = rotation;
        since = SystemClock.uptimeMillis();
        if (listener != null) return;
        calls = 0;
        listener = new WindowInfosListener() {
            @Override
            public void onWindowInfosChanged(InputWindowHandle[] windows, DisplayInfo[] displays) {
                check(this, displays);
            }
        };
        WindowInfosListener l = listener;
        // The cap, also when no callback comes.
        Thread cap = new Thread(() -> {
            SystemClock.sleep(CAP_MS + 500);
            synchronized (RotationTurn.class) {
                if (listener == l) stop();
            }
        });
        cap.setDaemon(true);
        cap.start();
        check(l, l.register().second);
    }

    static synchronized void check(WindowInfosListener l, WindowInfosListener.DisplayInfo[] displays) {
        if (l != listener) return;
        calls++;
        for (WindowInfosListener.DisplayInfo d : displays) {
            if (d.mDisplayId == 0 && rotationOf(d.mTransform) == target) {
                out("shown " + target);
                stop();
                return;
            }
        }
        if (SystemClock.uptimeMillis() - since > CAP_MS) stop();
    }

    static synchronized void stop() {
        WindowInfosListener l = listener;
        listener = null;
        out("calls " + calls);
        // Unregistered from another thread: not inside its own callback.
        new Thread(l::unregister).start();
    }

    public static void main(String[] args) throws Exception {
        IWindowManager wm = IWindowManager.Stub.asInterface(ServiceManager.getService("window"));
        int now = wm.watchRotation(new IRotationWatcher.Stub() {
            @Override
            public void onRotationChanged(int rotation) {
                out("rotation " + rotation);
                turn(rotation);
            }
        }, 0);
        out("rotation " + now);
        turn(now);
        while (System.in.read() >= 0) {
            // Nothing comes in: the read returns when the stream closes.
        }
        System.exit(0);
    }
}
