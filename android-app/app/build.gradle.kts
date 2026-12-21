plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
// Optional build-time default for the server field (empty by default): -PjarvisDefaultServer=https://jarvis.example.com
// or jarvisDefaultServer=... in ~/.gradle/gradle.properties. Must be an HTTPS origin; a saved address wins.
val jarvisDefaultServer = (project.findProperty("jarvisDefaultServer") as String?)?.trim()?.trimEnd('/').orEmpty()
require(jarvisDefaultServer.isEmpty() || Regex("https://[A-Za-z0-9.-]+(:[0-9]{1,5})?").matches(jarvisDefaultServer)) {
    "jarvisDefaultServer must be an HTTPS origin such as https://jarvis.example.com (no path)."
}

android {
    namespace = "com.jarvis.companion"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.jarvis.companion"
        minSdk = 28
        targetSdk = 35
        versionCode = 9
        versionName = "0.2.0"
        buildConfigField("String", "JARVIS_DEFAULT_SERVER", "\"$jarvisDefaultServer\"")
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}
dependencies {
    implementation("net.i2p.crypto:eddsa:0.3.0")
    // Free AndroidX libraries only: local approval notifications and periodic polling (no Firebase/paid push).
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    testImplementation("junit:junit:4.13.2")
}
