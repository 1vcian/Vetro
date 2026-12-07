#!/vendor/bin/sh
# Select the portrait Vetro wallpaper when the virtio-gpu scanout is taller
# than wide (phone profiles), keeping the landscape wallpaper otherwise.
PATH=/vendor/bin:/system/bin
mode=""
for f in /sys/class/drm/card*-Virtual-*/modes; do
    [ -r "$f" ] || continue
    read -r mode < "$f" || continue
    [ -n "$mode" ] && break
done
w=${mode%x*}
h=${mode#*x}
case "$w:$h" in
    ""|*[!0-9:]*|:*|*:)
        echo "VETRO: vetro-wallpaper: no DRM mode found ($mode)" > /dev/kmsg 2>/dev/null || true
        exit 0
        ;;
esac
if [ "$h" -gt "$w" ] && [ -f /product/media/wallpaper/vetro-phone.png ]; then
    if mount -o bind /product/media/wallpaper/vetro-phone.png /product/media/wallpaper/vetro.png; then
        echo "VETRO: portrait display (${w}x${h}), bound vetro-phone.png" > /dev/kmsg 2>/dev/null || true
    else
        echo "VETRO: portrait display (${w}x${h}), bind mount failed" > /dev/kmsg 2>/dev/null || true
    fi
else
    echo "VETRO: landscape display (${w}x${h}), keeping vetro.png" > /dev/kmsg 2>/dev/null || true
fi
exit 0
