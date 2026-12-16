import java.io.File
import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

base {
    archivesName.set("iTube")
}

android {
    namespace = "com.github.itube"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.github.itube"
        minSdk = 26
        targetSdk = 36
        versionCode = 7
        versionName = "1.3.0"
    }

    splits {
        abi {
            isEnable = true
            reset()
            include("armeabi-v7a", "arm64-v8a", "x86", "x86_64")
            isUniversalApk = true
        }
    }

    signingConfigs {
        val keystorePropertiesFile = rootProject.file("keystore.properties")
        val envStoreFile = System.getenv("SIGNING_STORE_FILE")?.takeIf { it.isNotBlank() }
        if (keystorePropertiesFile.exists()) {
            val properties = Properties()
            FileInputStream(keystorePropertiesFile).use { properties.load(it) }
            create("release") {
                storeFile = file(properties.getProperty("storeFile"))
                storePassword = properties.getProperty("storePassword")
                keyAlias = properties.getProperty("keyAlias")
                keyPassword = properties.getProperty("keyPassword")
            }
        } else if (envStoreFile != null) {
            create("release") {
                storeFile = file(envStoreFile)
                storePassword = System.getenv("KEYSTORE_PASSWORD")
                keyAlias = System.getenv("KEY_ALIAS")
                keyPassword = System.getenv("KEY_PASSWORD")?.takeIf { it.isNotEmpty() }
                    ?: System.getenv("KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            isShrinkResources = false
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfigs.findByName("release")?.let {
                signingConfig = it
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        // NewPipeExtractor uses java.nio / java.time APIs that need desugaring below API 33.
        isCoreLibraryDesugaringEnabled = true
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true; buildConfig = true }

    packaging {
        // Compressed in the APK (unpacked on install): the translator's library shrinks from 16 MB to under 7.
        jniLibs { useLegacyPackaging = true }
        resources {
            excludes += listOf("META-INF/AL2.0", "META-INF/LGPL2.1", "META-INF/*.kotlin_module", "META-INF/DEPENDENCIES")
        }
    }
}

// Ensure clean output: keep only canonical iTube-{architecture}-release.apk artifacts and remove duplicates.
afterEvaluate {
    val validReleaseApkRegex = Regex("""^iTube-(arm64-v8a|armeabi-v7a|universal|x86|x86_64)-release\.apk$""")

    val copyReleaseApk = tasks.register("copyReleaseApkAsITube") {
        mustRunAfter("packageRelease")
        doLast {
            val dir = layout.buildDirectory.dir("outputs/apk/release").get().asFile
            val targetDir = project.file("release")
            targetDir.mkdirs()
            if (dir.exists()) {
                // Delete any duplicate / alias / obsolete APKs from build output dir
                dir.listFiles { _, name ->
                    name.endsWith(".apk") && !validReleaseApkRegex.matches(name)
                }?.forEach { it.delete() }

                // Clean any duplicate / alias / obsolete APKs from target release dir
                targetDir.listFiles { _, name ->
                    name.endsWith(".apk") && !validReleaseApkRegex.matches(name)
                }?.forEach { it.delete() }

                // Copy only canonical iTube-*-release.apk files to app/release/
                dir.listFiles { _, name ->
                    validReleaseApkRegex.matches(name)
                }?.forEach { apk ->
                    val dest = File(targetDir, apk.name)
                    if (apk.canonicalPath != dest.canonicalPath) {
                        apk.copyTo(dest, overwrite = true)
                    }
                }
            }
        }
    }
    // copyReleaseApkAsITube is available on demand, but not run as an automatic finalizer
    // to avoid overwriting APKs signed via Android Studio GUI.

    val validDebugApkRegex = Regex("""^iTube-(arm64-v8a|armeabi-v7a|universal|x86|x86_64)-debug\.apk$""")

    val cleanDebugApks = tasks.register("cleanDebugDuplicateApks") {
        mustRunAfter("packageDebug")
        doLast {
            val dir = layout.buildDirectory.dir("outputs/apk/debug").get().asFile
            if (dir.exists()) {
                dir.listFiles { _, name ->
                    name.endsWith(".apk") && !validDebugApkRegex.matches(name)
                }?.forEach { it.delete() }
            }
        }
    }
    tasks.named("assembleDebug") {
        finalizedBy(cleanDebugApks)
    }
    tasks.named("packageDebug") {
        finalizedBy(cleanDebugApks)
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.09.03")
    val media3 = "1.10.1"

    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs_nio:2.1.5")

    implementation(composeBom)
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.palette:palette:1.0.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3:1.5.0-alpha18")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-dash:$media3")
    implementation("androidx.media3:media3-exoplayer-hls:$media3")
    implementation("androidx.media3:media3-datasource-okhttp:$media3")
    implementation("androidx.media3:media3-session:$media3")
    implementation("androidx.media3:media3-ui-compose:$media3")

    implementation("com.github.TeamNewPipe:NewPipeExtractor:v0.26.5")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("io.coil-kt:coil-compose:2.7.0")
    implementation("com.google.guava:guava:33.3.1-android")
    // Captions translated on the phone (YouTube refuses its own auto-translate): a model per language, downloaded on first use.
    implementation("com.google.mlkit:translate:17.0.3")
    // The bell's new-video check runs every 15 minutes with no window open (NewVideos).
    implementation("androidx.work:work-runtime-ktx:2.10.0")

    // Parser tests run on the JVM against real InnerTube responses (src/test/resources).
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
