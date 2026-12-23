#!/bin/bash
# Kernel, modules and initramfs of the trial, in target/trial.
set -euo pipefail
cd "$(dirname "$0")/.."; o=target/trial; mkdir -p $o/root/lib/modules
B=https://cdn.1vcian.me/aosp/android-15.0.0_r36-BP1A.250505.005.D1-160cb2d
for f in boot.img vendor_boot.img; do curl -fsS --retry 3 -o $o/$f $B/$f; done
python3 - $o <<'P'
import struct,sys
o=sys.argv[1]
b=open(o+'/boot.img','rb').read(); ks=struct.unpack('<I',b[8:12])[0]; open(o+'/Image','wb').write(b[4096:4096+ks])
b=open(o+'/vendor_boot.img','rb').read(); ver,page,ka,ra,vrs=struct.unpack('<5I',b[8:28]); hs=struct.unpack('<I',b[2096:2100])[0]
a=(hs+page-1)//page*page; open(o+'/vrd.lz4','wb').write(b[a:a+vrs])
P
lz4 -dqf $o/vrd.lz4 $o/vrd.cpio
(cd $o && cpio -id --quiet 'lib/modules/virtio_mmio.ko' 'lib/modules/virtio_blk.ko' < vrd.cpio)
cp $o/lib/modules/*.ko $o/root/lib/modules/
aarch64-linux-gnu-gcc -O2 -static -Wall -o $o/root/init trial/init.c
(cd $o/root && find . | cpio -o -H newc --quiet | gzip -1 > ../initrd.gz)
truncate -s 3G $o/disk.img
if [ "${FSTYPE:-f2fs}" = f2fs ]; then mkfs.f2fs -q -f -O encrypt $o/disk.img; else mkfs.ext4 -q -F -O encrypt,stable_inodes $o/disk.img; fi
ls -la $o
