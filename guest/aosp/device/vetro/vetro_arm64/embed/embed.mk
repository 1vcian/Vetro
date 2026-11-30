#
# Vetro "embed" image, build-time part (ADR 0054): a phone that shows one
# app (ADR 0052, docs/user/embedding.md). The snapshot pipeline installs the
# app, opens it and pins it (`am task lock`); nothing else is ever on the
# screen, so the apps a visitor never sees are not installed and their
# processes never take RAM in the saved snapshot.
#
# - VetroEmbedHome (embed/Android.bp) replaces Launcher3QuickStep: a HOME
#   activity without code that shows the wallpaper, direct-boot aware so
#   Settings' FallbackHome never runs either.
# - VetroEmbedRemovals (Android.mk) removes the user-facing apps an embedded
#   phone never opens.
# - ro.vetro.image=embed: SystemUI draws its own navigation bar (patch
#   frameworks/base/0002: in bp1a the phone's 3-button bar is Launcher3's
#   taskbar, and there is no Launcher3 here).
# Kept on purpose: SystemUI, Settings, PackageInstaller, DocumentsUI,
# IntentResolver, the keyboard, WebView and Browser2 (links), microG.
#

PRODUCT_PACKAGES += \
    VetroEmbedHome \
    VetroEmbedRemovals

PRODUCT_PRODUCT_PROPERTIES += \
    ro.vetro.image=embed
