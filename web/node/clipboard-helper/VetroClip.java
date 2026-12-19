// The guest's clipboard helper (ADR 0098): run by the page through adb with
// `app_process` (the commands are in web/node/clipboard.mjs).
//
//   serve [Class]  stays running on one adb stream and answers one line per
//        request line on its standard input (the page's ClipServer):
//          set <base64 UTF-8>  -> "clip ok"
//          get                 -> "clip text <base64 UTF-8>", "clip empty"
//                                 or "clip notext"
//          plan <b64 dir> <b64 name>...
//                              -> "clip plan <free bytes> <b64 name>": the
//                                 first name not in dir, "-" if all are (a
//                                 dropped file's name, ADR 0098)
//        and "clip err <message>" when a request fails. It prints
//        "clip ready" once the clipboard service is reached. With a class
//        name (the rotation watcher, RotationTurn, ADR 0081 amended by ADR
//        0098) it also runs that class's main in the same process: the
//        class sees a standard input that ends when the real one ends, and
//        its lines share the standard output (they never start with "clip").
//        It exits when its standard input closes (the page's stream ended).
//   set  reads its standard input to the end (UTF-8) and makes it Android's
//        primary clip; one run per action (the first version, kept for
//        a shell).
//   get  prints the primary clip's text (UTF-8, nothing added); exit code 3
//        when the clipboard is empty, 4 when the clip has no text.
//
// The image has no shell command that sets the clipboard (`cmd clipboard`
// has no shell implementation), so the helper talks to the clipboard service
// the way an app's ClipboardManager does: its binder interface
// (android.content.IClipboard, a hidden API) as the shell package
// (com.android.shell), reached by reflection so that it builds against the
// public android.jar. The methods' trailing arguments (attribution tag, user,
// device) changed between Android versions: they are filled by type, so the
// call fits the image's signature.
//
// Built by build.sh (javac against the SDK's android.jar, then d8); the dex
// goes into clipboard.mjs as base64 with its SHA-256.

import android.content.ClipData;
import android.os.IBinder;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.concurrent.CountDownLatch;

public final class VetroClip {
    private static final String PACKAGE = "com.android.shell";

    public static void main(String[] args) throws Exception {
        String op = args.length > 0 ? args[0] : "";
        if (op.equals("serve")) {
            serve(args.length > 1 ? args[1] : null);
            return;
        }
        Object clipboard = clipboard();
        if (clipboard == null) fail("no clipboard service", 2);
        if (op.equals("set")) {
            String text = new String(readAll(System.in), StandardCharsets.UTF_8);
            call(clipboard, "setPrimaryClip", ClipData.newPlainText("Vetro", text));
            System.exit(0);
        } else if (op.equals("get")) {
            CharSequence text = text(clipboard);
            if (text == EMPTY) fail("the clipboard is empty", 3);
            if (text == null) fail("the clip has no text", 4);
            FileOutputStream out = new FileOutputStream(FileDescriptor.out);
            out.write(text.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();
            System.exit(0);
        }
        fail("usage: VetroClip serve [Class] | set | get", 1);
    }

    /** The clipboard service's interface, or null. */
    private static Object clipboard() throws Exception {
        Class<?> sm = Class.forName("android.os.ServiceManager");
        IBinder binder = (IBinder) sm.getMethod("getService", String.class).invoke(null, "clipboard");
        if (binder == null) return null;
        return Class.forName("android.content.IClipboard$Stub").getMethod("asInterface", IBinder.class).invoke(null, binder);
    }

    /** The primary clip's text, "" marked as empty by EMPTY, or null if not text. */
    private static final String EMPTY = new String("");

    private static CharSequence text(Object clipboard) throws Exception {
        ClipData clip = (ClipData) call(clipboard, "getPrimaryClip", null);
        if (clip == null || clip.getItemCount() == 0) return EMPTY;
        ClipData.Item item = clip.getItemAt(0);
        CharSequence text = item.getText();
        if (text == null) text = item.getHtmlText();
        return text;
    }

    private static void out(String line) {
        // One println per line: the PrintStream's lock keeps it whole next to
        // the other class's lines.
        System.out.println(line);
        System.out.flush();
    }

    /** The request loop (see the top). */
    private static void serve(String other) throws Exception {
        InputStream stdin = System.in;
        CountDownLatch ended = new CountDownLatch(1);
        if (other != null) {
            // The other class's standard input: nothing, then its end when ours ends.
            System.setIn(new InputStream() {
                @Override
                public int read() {
                    try {
                        ended.await();
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return -1;
                }
            });
            Method main = Class.forName(other).getMethod("main", String[].class);
            Thread t = new Thread(() -> {
                try {
                    main.invoke(null, (Object) new String[0]);
                } catch (Throwable e) {
                    System.err.println("vetro-clip: " + other + ": " + e);
                }
            }, other);
            t.start();
        }
        Object clipboard = clipboard();
        out(clipboard == null ? "clip err no clipboard service" : "clip ready");
        BufferedReader in = new BufferedReader(new InputStreamReader(stdin, StandardCharsets.UTF_8));
        Base64.Encoder b64 = Base64.getEncoder();
        Base64.Decoder unb64 = Base64.getDecoder();
        for (String line; (line = in.readLine()) != null; ) {
            line = line.trim();
            if (line.isEmpty()) continue;
            try {
                if (clipboard == null) clipboard = clipboard();
                if (clipboard == null && !line.startsWith("plan ")) {
                    out("clip err no clipboard service");
                } else if (line.startsWith("set ") || line.equals("set")) {
                    String text = new String(unb64.decode(line.substring(3).trim()), StandardCharsets.UTF_8);
                    call(clipboard, "setPrimaryClip", ClipData.newPlainText("Vetro", text));
                    out("clip ok");
                } else if (line.equals("get")) {
                    CharSequence text = text(clipboard);
                    if (text == EMPTY) out("clip empty");
                    else if (text == null) out("clip notext");
                    else out("clip text " + b64.encodeToString(text.toString().getBytes(StandardCharsets.UTF_8)));
                } else if (line.startsWith("plan ")) {
                    String[] w = line.split(" ");
                    String dir = new String(unb64.decode(w[1]), StandardCharsets.UTF_8);
                    String free = String.valueOf(new android.os.StatFs(dir).getAvailableBytes());
                    String pick = "-";
                    for (int i = 2; i < w.length; i++) {
                        String name = new String(unb64.decode(w[i]), StandardCharsets.UTF_8);
                        if (name.isEmpty() || name.contains("/")) continue;
                        if (!new java.io.File(dir, name).exists()) {
                            pick = w[i];
                            break;
                        }
                    }
                    out("clip plan " + free + " " + pick);
                } else {
                    out("clip err unknown request");
                }
            } catch (Throwable e) {
                Throwable c = e.getCause() != null ? e.getCause() : e;
                out("clip err " + String.valueOf(c).replace('\n', ' '));
            }
        }
        ended.countDown();
        // The other class exits by itself when its input ends (RotationTurn
        // does); a moment for that, then the process ends anyway.
        Thread.sleep(200);
        System.exit(0);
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
        throw new NoSuchMethodException("no method " + name + " in the clipboard service");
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
