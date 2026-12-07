#!/vendor/bin/sh
# Select the portrait Vetro wallpaper when the virtio-gpu scanout is taller
# than wide (phone profiles), keeping the landscape wallpaper otherwise.
PATH=/vendor/bin:/system/bin
for f in /sys/class/drm/card*-Virtual-*/modes; do
    [ -r "$f" ] || continue
    read -r mode < "$f" || continue
    w=${mode%x*}
    h=${mode#*x}
    case "$w:$h" in
        *[!0-9:]*|:*|*:) continue ;;
    esac
    if [ "$h" -gt "$w" ] && [ -f /product/media/wallpaper/vetro-phone.png ]; then
        if mount -o bind /product/media/wallpaper/vetro-phone.png /product/media/wallpaper/vetro.png; then
            echo "VETRO: portrait display (${w}x${h}), bound vetro-phone.png" > /dev/kmsg 2>/dev/null || true
        fi
    fi
    break
done
exit 0
