import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.io.File

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
}

/*
 * ---------------------------------------------------------------------------
 * Release signing material.
 *
 * Resolved from ENVIRONMENT VARIABLES only - never hardcoded, never committed.
 * A Gradle property carrying the same name is accepted as a fallback so a CI
 * runner can inject the secrets through ~/.gradle/gradle.properties:
 *
 *   MOBILECLOUD_KEYSTORE_FILE       path to the release .jks (absolute, or
 *                                   relative to the root project directory)
 *   MOBILECLOUD_KEYSTORE_PASSWORD   keystore store password
 *   MOBILECLOUD_KEY_ALIAS           key alias inside the keystore
 *   MOBILECLOUD_KEY_PASSWORD        key password
 *
 * When any of the four is missing the release variant STILL COMPILES - it is
 * then simply left unsigned, so a secret-less CI build is never broken.
 * ---------------------------------------------------------------------------
 */
fun secretValue(name: String): String? =
    System.getenv(name)?.takeIf { it.isNotBlank() }
        ?: providers.gradleProperty(name).orNull?.takeIf { it.isNotBlank() }

val keystoreFilePath = secretValue("MOBILECLOUD_KEYSTORE_FILE")
val keystorePassword = secretValue("MOBILECLOUD_KEYSTORE_PASSWORD")
val keyAliasValue = secretValue("MOBILECLOUD_KEY_ALIAS")
val keyPassword = secretValue("MOBILECLOUD_KEY_PASSWORD")

// A relative keystore path is resolved against the root project directory,
// i.e. the directory that holds `gradlew.bat`.
val releaseKeystoreFile: File? = keystoreFilePath?.let { raw ->
    val candidate = File(raw)
    if (candidate.isAbsolute) candidate else File(rootProject.projectDir, raw)
}

// The signing configuration is only created when *every* secret is present and
// the keystore file really exists - an incomplete signing config makes AGP
// fail the build instead of falling back to an unsigned APK.
val releaseSigningReady: Boolean =
    releaseKeystoreFile != null && releaseKeystoreFile.isFile &&
        !keystorePassword.isNullOrBlank() &&
        !keyAliasValue.isNullOrBlank() &&
        !keyPassword.isNullOrBlank()

android {
    namespace = "com.furlpay.edge"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.furlpay.edge"
        minSdk = 31
        targetSdk = 36
        versionCode = 20261204
        versionName = "1.0.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        vectorDrawables { useSupportLibrary = true }

        // Control-plane endpoint used for device registration / session
        // refresh. Overridable through the MOBILECLOUD_CONTROL_PLANE_URL
        // environment variable (or the identically named Gradle property) so
        // no environment specific host is hardcoded into the sources.
        buildConfigField(
            "String",
            "CONTROL_PLANE_URL",
            "\"${secretValue("MOBILECLOUD_CONTROL_PLANE_URL") ?: "https://control.furlpay.example"}\""
        )

        // Firebase options are OPTIONAL. They are only injected when a real
        // Firebase project is supplied through the environment; without them
        // the app never touches Firebase and falls back to the outbound
        // WebSocket channel. No project id, api key or sender id is invented.
        buildConfigField(
            "String",
            "FIREBASE_APPLICATION_ID",
            "\"${secretValue("MOBILECLOUD_FIREBASE_OPTIONS_APPLICATION_ID") ?: ""}\""
        )
        buildConfigField(
            "String",
            "FIREBASE_PROJECT_ID",
            "\"${secretValue("MOBILECLOUD_FIREBASE_OPTIONS_PROJECT_ID") ?: ""}\""
        )
        buildConfigField(
            "String",
            "FIREBASE_API_KEY",
            "\"${secretValue("MOBILECLOUD_FIREBASE_OPTIONS_API_KEY") ?: ""}\""
        )
        buildConfigField(
            "String",
            "FIREBASE_SENDER_ID",
            "\"${secretValue("MOBILECLOUD_FIREBASE_OPTIONS_SENDER_ID") ?: ""}\""
        )
        buildConfigField(
            "String",
            "FIREBASE_DATABASE_URL",
            "\"${secretValue("MOBILECLOUD_FIREBASE_OPTIONS_DATABASE_URL") ?: ""}\""
        )

        // Edge endpoint + certificate-pinning configuration, injectable per
        // build (e.g. -Pedge.syncWssUrl=... on the command line). Empty values
        // fall back to the documented placeholders in EdgeEndpoints.
        val edgeSyncWssUrl = providers.gradleProperty("edge.syncWssUrl").getOrElse("")
        val edgeHeartbeatUrl = providers.gradleProperty("edge.heartbeatUrl").getOrElse("")
        val edgeCertPins = providers.gradleProperty("edge.certPins").getOrElse("")
        buildConfigField("String", "EDGE_SYNC_WSS_URL", "\"$edgeSyncWssUrl\"")
        buildConfigField("String", "EDGE_HEARTBEAT_URL", "\"$edgeHeartbeatUrl\"")
        buildConfigField("String", "EDGE_CERT_PINS", "\"$edgeCertPins\"")
    }

    signingConfigs {
        // Only materialised when the full secret set is available; otherwise
        // the release variant is built UNSIGNED so CI never breaks.
        if (releaseSigningReady) {
            create("release") {
                storeFile = releaseKeystoreFile
                storePassword = keystorePassword
                keyAlias = keyAliasValue
                keyPassword = keyPassword
                // v1 (JAR) is kept for the sideloaded enterprise fleets, v2/v3
                // cover every Android 12+ sideload path.
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            // AND-04: ship a minified, resource-shrunk financial client. R8 is
            // enabled so the shipped APK only carries the code paths the edge
            // node actually uses; the keep rules in `app/proguard-rules.pro`
            // preserve Room, kotlinx.serialization and the WorkManager worker
            // entry points.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            if (releaseSigningReady) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

// AND-01: export the Room schema so every migration is reviewable and testable in CI.
ksp {
    arg("room.schemaLocation", "$projectDir/schemas")
}

/*
 * Android 17 QPR2 (SDK 37.2) declarative <memory-budget> tags.
 *
 * The default build targets compileSdk 36, whose AAPT2 rejects <memory-budget>
 * (it is a forward-looking element). The tags are therefore kept in the isolated
 * fragment `app/src/qpr2/AndroidManifest.xml` and merged into the variant only
 * when explicitly requested:
 *
 *     ./gradlew :app:assembleRelease -Pfurlpay.qpr2MemoryBudget=true
 *
 * which must be run against an Android 17 QPR2 (API 37) platform. Without the
 * flag the fragment is never added and the standard build links cleanly.
 */
val qpr2MemoryBudget: Boolean =
    providers.gradleProperty("furlpay.qpr2MemoryBudget").map(String::toBoolean).getOrElse(false)

androidComponents {
    onVariants { variant ->
        if (qpr2MemoryBudget) {
            variant.sources.manifests.addStaticManifestFile("src/qpr2/AndroidManifest.xml")
        }
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.activity.compose)

    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.graphics)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.compose.material3)
    implementation(libs.compose.material3.nav.suite)
    implementation(libs.compose.material.icons.extended)

    implementation(libs.room.runtime)
    implementation(libs.room.ktx)
    ksp(libs.room.compiler)

    implementation(libs.work.runtime.ktx)

    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)

    // Cloud-originated push events. Firebase is initialised conditionally -
    // without real Firebase options the app keeps using the outbound
    // WebSocket channel and never touches Firebase.
    implementation(libs.firebase.messaging)

    // firebase-messaging drags androidx.fragment:1.1.0 in transitively (via
    // play-services-base). That ancient pin sits below the 1.3.0 floor the
    // AndroidX InvalidFragmentVersionForActivityResult check enforces, which
    // fails the release lint pass even though this app is a ComponentActivity
    // host and never uses a Fragment. Lift the transitive version instead of
    // pinning an unused direct dependency.
    constraints {
        implementation("androidx.fragment:fragment:1.8.5")
    }

    debugImplementation(libs.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core.ktx)
    testImplementation(libs.androidx.test.ext.junit)
    testImplementation(libs.room.testing)
    testImplementation(libs.work.testing)

    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.room.testing)
    androidTestImplementation(libs.kotlinx.coroutines.test)
}
