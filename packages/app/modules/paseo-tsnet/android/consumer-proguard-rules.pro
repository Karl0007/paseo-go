# Keep Go/gomobile JNI runtime & tsnetbridge bindings intact under R8 minification.
-keep class go.** { *; }
-keep class tsnetbridge.** { *; }
-keep class sh.paseo.tsnet.** { *; }
-dontwarn go.**
-dontwarn tsnetbridge.**
