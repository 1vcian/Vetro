// Trial: an init for the phone's own kernel (GKI 6.6) that copies a big file on an
// fscrypt-encrypted f2fs (inline crypto, blk-crypto fallback: the phone's /data) and checks it.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fiemap.h>
#include <linux/fs.h>
#include <linux/fscrypt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/sendfile.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <time.h>
#include <unistd.h>
#define P 4096
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }
static void die(const char *w) { printf("FAIL %s: %s\n", w, strerror(errno)); fflush(stdout); sync(); reboot(RB_POWER_OFF); for (;;) pause(); }
static void put(const char *f, const char *s) { int d = open(f, O_WRONLY); if (d >= 0) { if (write(d, s, strlen(s)) < 0) {} close(d); } }
static void insmod(const char *f) {
  int d = open(f, O_RDONLY | O_CLOEXEC); if (d < 0) die(f);
  if (syscall(SYS_finit_module, d, "", 0) && errno != EEXIST) die(f);
  close(d);
}
static uint64_t mix(uint64_t x) { x ^= x >> 30; x *= 0xbf58476d1ce4e5b9ull; x ^= x >> 27; x *= 0x94d049bb133111ebull; return x ^ x >> 31; }
static void fill(uint64_t *b, uint64_t i) { b[0] = 0x4f52544556ull; b[1] = i; uint64_t s = mix(i + 1); for (int k = 2; k < 512; k++) { s = s * 6364136223846793005ull + 1442695040888963407ull; b[k] = s; } }
static void drop(void) { put("/proc/sys/vm/drop_caches", "3"); }
static long arg(const char *n, long d) { char *s = getenv(n); return s ? atol(s) : d; }
static uint64_t phys(int fd, uint64_t off) {
  union { struct fiemap m; char b[sizeof(struct fiemap) + sizeof(struct fiemap_extent)]; } u; memset(&u, 0, sizeof u);
  u.m.fm_start = off; u.m.fm_length = P; u.m.fm_extent_count = 1;
  if (ioctl(fd, FS_IOC_FIEMAP, &u.m) || !u.m.fm_mapped_extents) return 0;
  struct fiemap_extent *e = u.m.fm_extents; return e->fe_physical + (off - e->fe_logical);
}
static unsigned char raw[P] __attribute__((aligned(P))), raw2[P] __attribute__((aligned(P)));
static int bad_pages(const char *f, long n, long *list, int max) {
  static uint64_t buf[512 * 32] __attribute__((aligned(P))); uint64_t want[512];
  int fd = open(f, O_RDONLY), bad = 0; if (fd < 0) die(f);
  for (long i = 0; i < n; i += 32) {
    ssize_t r = pread(fd, buf, sizeof buf, i * P); if (r < 0) { printf("read error at %ld: %s\n", i, strerror(errno)); continue; }
    for (long j = 0; j < 32 && i + j < n; j++) { fill(want, i + j); if (memcmp(want, buf + j * 512, P)) { if (bad < max) list[bad] = i + j; bad++; } }
  }
  close(fd); return bad;
}
static void hex(const unsigned char *b, int n) { for (int i = 0; i < n; i++) printf("%02x", b[i]); }
static void describe(const char *f, const char *when, long *l, int bad, int dump) {
  printf("BAD %s %s: %d pages:", f, when, bad);
  for (int i = 0; i < bad && i < 64; i++) printf(" %ld", l[i]);
  printf("\n");
  int fd = open(f, O_RDONLY), dev = open("/dev/vda", O_RDONLY | O_DIRECT); uint64_t want[512], got[512];
  for (int i = 0; i < bad && i < dump; i++) {
    uint64_t ph = phys(fd, l[i] * P); fill(want, l[i]);
    if (pread(fd, got, P, l[i] * P) != P) printf(" short read");
    int same = 0; for (int k = 0; k < 256; k++) same += !memcmp((char *)want + k * 16, (char *)got + k * 16, 16);
    struct stat st; fstat(fd, &st);
    printf("PAGE %ld ino %lu phys %lu sector %lu same16 %d got ", l[i], (unsigned long)st.st_ino, (unsigned long)ph, (unsigned long)ph / 512, same); hex((void *)got, 32);
    if (ph && pread(dev, raw, P, ph) == P) { printf(" raw "); hex(raw, 32); printf(" .. "); hex(raw + P - 16, 16); }
    printf("\n");
  }
  close(fd); close(dev);
}
// As an ordinary program on the phone (adb shell): t MIB ROUNDS SENDFILE, files in the current directory.
static void forget(const char *f) { int d = open(f, O_RDONLY); posix_fadvise(d, 0, 0, POSIX_FADV_DONTNEED); close(d); }
static int phone(int c, char **v) {
  if (!strcmp(v[1], "raw")) {
    int d = open(v[2], O_RDONLY | O_DIRECT); unsigned char *b = mmap(0, 1 << 20, 3, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (d < 0 || pread(d, b, 1 << 20, (off_t)atol(v[3]) << 20) != 1 << 20) return perror("raw"), 1;
    uint64_t h = 1; long z = 0; for (int i = 0; i < 1 << 20; i++) { h = (h ^ b[i]) * 0x100000001b3ull; z += !b[i]; }
    printf("%016lx zeros %ld ", (unsigned long)h, z); hex(b, 16); printf(" @512 "); hex(b + 512, 16); printf("\n"); return 0;
  }
  long n = atol(v[1]) * 256, rounds = atol(v[2]), l[64]; int mode = c > 3 ? atoi(v[3]) : 0, total = 0; static uint64_t buf[512 * 32] __attribute__((aligned(P)));
  setvbuf(stdout, 0, _IOLBF, 0); struct stat st;
  if (stat("src", &st) || st.st_size != n * P) {
    int s = open("src", O_CREAT | O_TRUNC | O_RDWR, 0600); if (s < 0) return perror("src"), 1;
    for (long i = 0; i < n; i += 32) { for (int j = 0; j < 32; j++) fill(buf + j * 512, i + j); if (write(s, buf, sizeof buf) != sizeof buf) return perror("write"), 1; }
    fsync(s); close(s); forget("src"); int b = bad_pages("src", n, l, 64); printf("SRC bad %d\n", b); if (b) describe("src", "disk", l, b, 8);
  }
  for (int r = 0; r < rounds; r++) {
    double t = now(); int a = open("src", O_RDONLY), b = open("copy", O_CREAT | O_TRUNC | O_RDWR, 0600);
    for (long i = 0; i < n;) { ssize_t w; if (!mode) w = sendfile(b, a, 0, 1 << 20); else { w = read(a, buf, 65536); if (w > 0 && write(b, buf, w) != w) w = -1; } if (w <= 0) return perror("copy"), 1; i += w / P; }
    double t1 = now(); fsync(b); close(a); close(b); double t2 = now();
    int c0 = bad_pages("copy", n, l, 64); if (c0) describe("copy", "cached", l, c0, 4);
    forget("copy"); int c1 = bad_pages("copy", n, l, 64); if (c1) describe("copy", "disk", l, c1, 16);
    forget("copy"); int c2 = bad_pages("copy", n, l, 64); total += !!c1; forget("copy"); forget("src");
    printf("ROUND %d copy %.1f s sync %.1f s bad cached %d disk %d again %d\n", r, t1 - t, t2 - t1, c0, c1, c2);
  }
  printf("RESULT %d bad copies of %ld\n", total, rounds); return 0;
}
int main(int argc, char **argv) {
  if (getpid() != 1) return phone(argc, argv);
  mkdir("/proc", 0755); mkdir("/sys", 0755); mkdir("/dev", 0755); mkdir("/d", 0755);
  mount("proc", "/proc", "proc", 0, 0); mount("sysfs", "/sys", "sysfs", 0, 0);
  mount("tmpfs", "/dev", "tmpfs", 0, 0);
  mknod("/dev/ttyAMA0", S_IFCHR | 0600, makedev(204, 64)); mknod("/dev/null", S_IFCHR | 0666, makedev(1, 3)); mknod("/dev/kmsg", S_IFCHR | 0600, makedev(1, 11));
  int c = open("/dev/ttyAMA0", O_RDWR); if (c >= 0) { dup2(c, 0); dup2(c, 1); dup2(c, 2); }
  setvbuf(stdout, 0, _IOLBF, 0);
  insmod("/lib/modules/virtio_mmio.ko"); insmod("/lib/modules/virtio_blk.ko");
  int maj = 0, min = 0;
  for (int i = 0; i < 200 && !maj; i++) { FILE *f = fopen("/sys/block/vda/dev", "r"); if (f) { if (fscanf(f, "%d:%d", &maj, &min) != 2) maj = 0; fclose(f); } usleep(20000); }
  if (!maj) die("no vda");
  mknod("/dev/vda", S_IFBLK | 0600, makedev(maj, min));
  long mib = arg("MIB", 364), rounds = arg("ROUNDS", 4), crypt = arg("CRYPT", 1), mode = arg("COPY", 0), hog = arg("HOG", 0);
  const char *fs = getenv("FSTYPE"); if (!fs) fs = "f2fs";
  if (mount("/dev/vda", "/d", fs, MS_NOATIME, crypt ? "inlinecrypt" : "")) die("mount");
  mkdir("/d/x", 0755);
  if (crypt) {
    struct { struct fscrypt_add_key_arg a; unsigned char k[64]; } k; memset(&k, 0, sizeof k);
    k.a.key_spec.type = FSCRYPT_KEY_SPEC_TYPE_IDENTIFIER; k.a.raw_size = 64; for (int i = 0; i < 64; i++) k.k[i] = i * 7 + 3;
    int d = open("/d/x", O_RDONLY);
    if (ioctl(d, FS_IOC_ADD_ENCRYPTION_KEY, &k.a)) die("add key");
    struct fscrypt_policy_v2 p; memset(&p, 0, sizeof p); p.version = 2; p.contents_encryption_mode = FSCRYPT_MODE_AES_256_XTS; p.filenames_encryption_mode = FSCRYPT_MODE_AES_256_CTS;
    p.flags = FSCRYPT_POLICY_FLAGS_PAD_16 | FSCRYPT_POLICY_FLAG_IV_INO_LBLK_64; memcpy(p.master_key_identifier, k.a.key_spec.u.identifier, 16);
    if (ioctl(d, FS_IOC_SET_ENCRYPTION_POLICY, &p)) die("policy");
    close(d);
  }
  if (hog) { char *h = mmap(0, hog << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_LOCKED, -1, 0); if (h == MAP_FAILED) die("hog"); }
  long n = mib * 256, l[64]; static uint64_t buf[512 * 32] __attribute__((aligned(P)));
  double t = now(); int s = open("/d/x/src", O_CREAT | O_TRUNC | O_RDWR, 0600); if (s < 0) die("src");
  for (long i = 0; i < n; i += 32) { for (int j = 0; j < 32; j++) fill(buf + j * 512, i + j); if (write(s, buf, sizeof buf) != sizeof buf) die("write src"); }
  fsync(s); close(s);
  int total = 0, bad;
  printf("SRC written %.1f s\n", now() - t);
  if ((bad = bad_pages("/d/x/src", n, l, 64))) describe("/d/x/src", "cached", l, bad, 4);
  drop(); t = now();
  if ((bad = bad_pages("/d/x/src", n, l, 64))) { describe("/d/x/src", "disk", l, bad, 16); total++; }
  printf("SRC checked %.1f s\n", now() - t);
  for (int r = 0; r < rounds; r++) {
    drop(); t = now();
    int a = open("/d/x/src", O_RDONLY), b = open("/d/x/copy", O_CREAT | O_TRUNC | O_RDWR, 0600); if (b < 0) die("copy");
    for (long i = 0; i < n; ) {
      ssize_t w;
      if (mode == 0) { w = sendfile(b, a, 0, 1 << 20); if (w <= 0) die("sendfile"); }
      else { w = read(a, buf, 65536); if (w <= 0 || write(b, buf, w) != w) die("copy"); }
      i += w / P;
    }
    double t1 = now(); fsync(b); sync(); close(a); close(b); double t2 = now();
    int c0 = bad_pages("/d/x/copy", n, l, 64); if (c0) describe("/d/x/copy", "cached", l, c0, 4);
    drop(); int c1 = bad_pages("/d/x/copy", n, l, 64); if (c1) describe("/d/x/copy", "disk", l, c1, 16);
    drop(); int c2 = bad_pages("/d/x/copy", n, l, 64);
    total += !!c1;
    printf("ROUND %d copy %.1f s sync %.1f s bad cached %d disk %d again %d\n", r, t1 - t, t2 - t1, c0, c1, c2);
  }
  printf("RESULT %d bad files of %ld\n", total, rounds + 1);
  fflush(stdout); sync(); reboot(RB_POWER_OFF); for (;;) pause();
}
