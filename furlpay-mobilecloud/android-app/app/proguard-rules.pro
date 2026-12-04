# ---------------------------------------------------------------------------
# FurlPay MobileCloud - Android edge node release shrink rules.
#
# The release variant runs R8 on top of `proguard-android-optimize.txt` plus
# this file. Every rule below exists because the affected component is
# resolved *reflectively* (Room, WorkManager, kotlinx.serialization) and would
# otherwise be renamed or stripped - which breaks the node at RUNTIME, long
# after the build reported success.
# ---------------------------------------------------------------------------

# R8 needs the annotations to recognise @Serializable / @Entity / @Dao.
-keepattributes *Annotation*, InnerClasses, Signature, RuntimeVisibleAnnotations, AnnotationDefault, EnclosingMethod, Exceptions

# --- kotlinx.serialization -------------------------------------------------
# The generated serializer() accessors hang off the Companion object, so the
# Companion and its members must survive shrinking.
-keepclassmembers @kotlinx.serialization.Serializable class ** {
    static <1>$Companion Companion;
}
-keepclasseswithmembers class ** {
    kotlinx.serialization.KSerializer serializer(...);
}
# The generated `Xxx$$serializer` bridge classes.
-keep,includedescriptorclasses class com.furlpay.edge.**$$serializer { *; }
-keepclassmembers class com.furlpay.edge.** {
    *** Companion;
}
# The wire protocol frames are matched on their "type" discriminator and the
# inbound frames form a sealed hierarchy - keep the whole protocol package.
-keep class com.furlpay.edge.sync.** { *; }
-dontnote kotlinx.serialization.**

# --- Room -------------------------------------------------------------------
# Room instantiates the generated `*_Impl` classes reflectively.
-keep class * extends androidx.room.RoomDatabase { <init>(); }
-keep @androidx.room.Entity class * { *; }
-keep @androidx.room.Dao interface * { *; }
-keep class com.furlpay.edge.data.**_Impl { *; }
# Room persists enums by NAME - renaming a constant would corrupt the rows.
-keepclassmembers enum com.furlpay.edge.data.** { *; }

# --- WorkManager ------------------------------------------------------------
# Workers are created through the default WorkerFactory, which resolves the
# class name stored in the WorkSpec reflectively.
-keep class * extends androidx.work.ListenableWorker { <init>(...); }
-keep class com.furlpay.edge.recovery.WatchdogWorker { <init>(...); }
-keep class androidx.work.impl.** { *; }
-dontwarn androidx.work.**

# Room matches enum constants by name; R8 must not rename them.
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}
-keepclassmembers enum com.furlpay.edge.** { *; }

# kotlinx.serialization: keep the generated serializers and companions for the
# @Serializable wire types (all live under com.furlpay.edge).
-keepclassmembers class kotlinx.serialization.json.** { *** Companion; }
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# --- OkHttp / Okio ----------------------------------------------------------
# OkHttp references several optional platform integrations that do not exist
# on Android - silence them so R8 does not treat them as missing classes.
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn org.codehaus.mojo.animal_sniffer.**
-dontwarn javax.annotation.**
-dontwarn org.ietf.jgss.**
-dontwarn org.brotli.**
-dontwarn org.checkerframework.**
-dontwarn com.google.errorprone.**
-dontwarn javax.net.ssl.**

# --- Application components -------------------------------------------------
# AGP keeps manifest components automatically; these two are additionally
# referenced from the persistent notification and from the boot receiver.
-keep class com.furlpay.edge.service.FurlPayEdgeService { *; }
-keep class com.furlpay.edge.recovery.BootAndPackageReceiver { *; }
