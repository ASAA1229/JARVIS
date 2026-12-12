plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.jarvis.studio"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.jarvis.studio"
        minSdk = 28
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        manifestPlaceholders["studioAllowHttp"] = "false"
        manifestPlaceholders["studioNetworkSecurityConfig"] = "@xml/studio_network_security_config"
    }

    buildTypes {
        getByName("debug") {
            manifestPlaceholders["studioAllowHttp"] = "true"
            manifestPlaceholders["studioNetworkSecurityConfig"] = "@xml/studio_network_security_config_debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions { jvmTarget = "17" }
}
