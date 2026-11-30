#
# Vetro arm64 for embedded phones (ADR 0054): the vetro_arm64 product plus
# embed/embed.mk. Lunch target vetro_arm64_embed-bp1a-userdebug; images
# published as their own version, never as the site's default.
#

$(call inherit-product, device/vetro/vetro_arm64/vetro_arm64.mk)
$(call inherit-product, device/vetro/vetro_arm64/embed/embed.mk)

PRODUCT_NAME := vetro_arm64_embed
