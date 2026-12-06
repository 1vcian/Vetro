#!/bin/sh
# QEMU for Vetro Connect's runs on the build VM, in ~/connect-qemu only: the
# VM's ~/qemu (10.0.0) has no crypto library, so it cannot give VNC a password
# ("Cipher backend does not support DES algorithm"), and /usr/bin's QEMU is
# 6.2, too old for the phone's multitouch screen. Built from the same
# 10.0.0 tarball, ARM system emulator only, with nettle: its headers come from
# `apt-get download nettle-dev` (no root), unpacked inside ~/connect-qemu and
# linked against the system's own libnettle8. Nothing outside ~/connect-qemu
# is written.
#
#   tools/remote/vm-run.sh --weight 2 functional connect 45 -- tools/aosp/connect-qemu-vm.sh
set -eu
top=$HOME/connect-qemu
tarball=$HOME/qemu-10.0.0.tar.xz
mkdir -p "$top/deps" "$top/src"
cd "$top/deps"
apt-get download nettle-dev
dpkg -x nettle-dev_*.deb root
arch=$(dpkg-architecture -qDEB_HOST_MULTIARCH 2>/dev/null || echo x86_64-linux-gnu)
lib=$top/deps/root/usr/lib/$arch
# The package's .so links point at the runtime library, which lives in /usr/lib.
for link in "$lib"/*.so; do
  target=$(readlink "$link")
  ln -sf "/usr/lib/$arch/$target" "$link"
done
sed -i "s|^prefix=.*|prefix=$top/deps/root/usr|" "$lib"/pkgconfig/*.pc
export PKG_CONFIG_PATH="$lib/pkgconfig"
pkg-config --modversion nettle
cd "$top/src"
[ -d qemu-10.0.0 ] || tar xf "$tarball"
mkdir -p build && cd build
../qemu-10.0.0/configure --prefix="$top" --target-list=aarch64-softmmu --enable-nettle --enable-vnc \
  --disable-docs --disable-werror \
  --extra-cflags="-I$top/deps/root/usr/include" --extra-ldflags="-L$lib -Wl,-rpath,/usr/lib/$arch"
make -j4
make install
"$top/bin/qemu-system-aarch64" --version | head -n 1
"$top/bin/qemu-system-aarch64" -device help | grep -q '"virtio-multitouch-device"'
"$top/bin/qemu-img" --version | head -n 1
# VNC with a password: the start Connect makes, with no machine.
out=$(printf '{"execute":"qmp_capabilities"}\n{"execute":"set_password","arguments":{"protocol":"vnc","password":"12345678"}}\n{"execute":"quit"}\n' |
  timeout 30 "$top/bin/qemu-system-aarch64" -machine none -nodefaults -display none -vnc 127.0.0.1:0,to=99,password=on -qmp stdio 2>&1)
echo "$out"
if echo "$out" | grep -q 'DES\|error'; then echo "VNC password: not supported" >&2; exit 1; fi
echo "connect-qemu: ready"
