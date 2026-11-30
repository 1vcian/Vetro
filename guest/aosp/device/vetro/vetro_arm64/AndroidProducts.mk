#
# Vetro products (docs/adr/0022-vetro-aosp-image.md; the low-RAM "Go"
# variant: docs/adr/0037-accelerated-guest-graphics.md; the "embed" variant
# for embedded phones: docs/adr/0054-embed-image.md).
#

PRODUCT_MAKEFILES := \
    vetro_arm64:$(LOCAL_DIR)/vetro_arm64.mk \
    vetro_arm64_go:$(LOCAL_DIR)/vetro_arm64_go.mk \
    vetro_arm64_embed:$(LOCAL_DIR)/vetro_arm64_embed.mk

COMMON_LUNCH_CHOICES := \
    vetro_arm64-bp1a-userdebug \
    vetro_arm64_go-bp1a-userdebug \
    vetro_arm64_embed-bp1a-userdebug
