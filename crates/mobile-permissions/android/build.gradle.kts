import java.io.OutputStream
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.HexFormat
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.qiphon.autobackup.permissions"
    compileSdk = 36
    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

// TransferTest uses API 34. Resolve its instrumented SDK through Gradle's
// dependency cache, outside both the app and unit test classpaths.
val robolectricSdk = configurations.create("robolectricSdk") {
    isCanBeConsumed = false
    isTransitive = false
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.16")
    robolectricSdk("org.robolectric:android-all-instrumented:14-robolectric-10818077-i7")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("androidx.work:work-runtime:2.10.1")
    implementation("com.google.android.gms:play-services-auth-blockstore:16.4.0")
    implementation("androidx.activity:activity:1.10.1")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation(project(":tauri-android"))
}

val sdkDir = layout.buildDirectory.dir("robolectric-sdk")
val prepareRobolectricSdk = tasks.register<Sync>("prepareRobolectricSdk") {
    from(robolectricSdk)
    into(sdkDir)
    // Preserve the integrity check normally performed by MavenArtifactFetcher.
    val sha512 = "7cdc0b1306e7865f1acd25a363073149654caee5b8e278c5ae37ff4724185724" +
        "eff39f0b0111800b521e640bb28698d9d2e655134a801569a0f07470e7b5f455"
    inputs.property("sha512", sha512)
    doFirst {
        val jar = inputs.files.singleFile
        val digest = MessageDigest.getInstance("SHA-512")
        DigestInputStream(jar.inputStream(), digest).use { it.transferTo(OutputStream.nullOutputStream()) }
        check(HexFormat.of().formatHex(digest.digest()) == sha512) {
            "Robolectric SDK checksum mismatch for ${jar.name}"
        }
    }
}

tasks.withType<Test>().configureEach {
    inputs.files(prepareRobolectricSdk)
    systemProperty("robolectric.offline", "true")
    systemProperty("robolectric.dependency.dir", sdkDir.get().asFile.absolutePath)
}
