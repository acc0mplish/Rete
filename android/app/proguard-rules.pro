# Rust 核心按名字找 JNI 方法（Java_app_rete_android_core_Native_*）
-keep class app.rete.android.core.Native { *; }
-keepclasseswithmembernames class * {
    native <methods>;
}
