// The guest's clipboard helper (ADR 0098): run by the page through adb as
// `app_process / --nice-name=vetro-clip VetroClip set|get` (the commands are
// CLIP_SET and CLIP_GET in web/node/clipboard.mjs), once per action of the
// visitor; nothing stays running.
//
//   set  reads its standard input to the end (UTF-8) and makes it Android's
//        primary clip, plain text, as the shell package (com.android.shell).
//   get  prints the primary clip's text (UTF-8, nothing added); exit code 3
//        when the clipboard is empty, 4 when the clip has no text.
//
// The image has no shell command that sets the clipboard, so the helper talks
// to the clipboard service the way an app's ClipboardManager does: its binder
// interface (android.content.IClipboard, a hidden API), reached by
// reflection so that it builds against the public android.jar. The methods'
// trailing arguments (attribution tag, user, device) changed between Android
// versions: they are filled by type, so the call fits the image's signature.
//
// Built by build.sh (javac against the SDK's android.jar, then d8); the dex
// goes into clipboard.mjs as base64 with its SHA-256.

import android.content.ClipData;
import android.os.IBinder;

import java.io.ByteArrayOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;

public final class VetroClip {
    private static final String PACKAGE = "com.android.shell";

    public static void main(String[] args) throws Exception {
        String op = args.length > 0 ? args[0] : "";
        Class<?> sm = Class.forName("android.os.ServiceManager");
        IBinder binder = (IBinder) sm.getMethod("getService", String.class).invoke(null, "clipboard");
        if (binder == null) fail("no clipboard service", 2);
        Object clipboard = Class.forName("android.content.IClipboard$Stub")
                .getMethod("asInterface", IBinder.class).invoke(null, binder);
        if (op.equals("set")) {
            String text = new String(readAll(System.in), StandardCharsets.UTF_8);
            call(clipboard, "setPrimaryClip", ClipData.newPlainText("Vetro", text));
            System.exit(0);
        } else if (op.equals("get")) {
            ClipData clip = (ClipData) call(clipboard, "getPrimaryClip", null);
            if (clip == null || clip.getItemCount() == 0) fail("the clipboard is empty", 3);
            ClipData.Item item = clip.getItemAt(0);
            CharSequence text = item.getText();
            if (text == null) text = item.getHtmlText();
            if (text == null) fail("the clip has no text", 4);
            FileOutputStream out = new FileOutputStream(FileDescriptor.out);
            out.write(text.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();
            System.exit(0);
        }
        fail("usage: VetroClip set|get", 1);
    }

    /**
     * Calls the clipboard's method `name` (the first with that name), its
     * arguments filled by type: the clip, then the package for the first
     * String and null for the others (the attribution tag), 0 for the ints
     * (the user and the device).
     */
    private static Object call(Object clipboard, String name, ClipData clip) throws Exception {
        for (Method m : clipboard.getClass().getMethods()) {
            if (!m.getName().equals(name)) continue;
            Class<?>[] types = m.getParameterTypes();
            Object[] values = new Object[types.length];
            boolean packageGiven = false;
            for (int i = 0; i < types.length; i++) {
                if (types[i] == ClipData.class) values[i] = clip;
                else if (types[i] == String.class) {
                    values[i] = packageGiven ? null : PACKAGE;
                    packageGiven = true;
                } else if (types[i] == int.class) values[i] = 0;
                else if (types[i] == boolean.class) values[i] = false;
                else values[i] = null;
            }
            return m.invoke(clipboard, values);
        }
        fail("no method " + name + " in the clipboard service", 2);
        return null;
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        for (int n; (n = in.read(buf)) >= 0; ) out.write(buf, 0, n);
        return out.toByteArray();
    }

    private static void fail(String why, int code) {
        System.err.println("vetro-clip: " + why);
        System.exit(code);
    }
}
