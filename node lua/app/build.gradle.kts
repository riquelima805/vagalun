plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.vagalun.functionslab"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.vagalun.functionslab"      // NÃO colide com com.decentstorage.app
        minSdk = 29                                       // bindIsolatedService(instanceName) e PowerManager.currentThermalStatus
        targetSdk = 34
        versionCode = 7
        versionName = "0.7-fx"
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
        externalNativeBuild { cmake { cppFlags += ""; arguments += listOf("-DANDROID_STL=none", "-DCMAKE_BUILD_TYPE=Release") } }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    externalNativeBuild { cmake { path = file("src/main/cpp/CMakeLists.txt"); version = "3.22.1" } }

    buildTypes {
        // Lab de teste distribuído por APK: debug assinado com a chave de debug local. Sem minify (JNI usa nomes de método).
        debug { isMinifyEnabled = false }
        release { isMinifyEnabled = false; signingConfig = signingConfigs.getByName("debug") }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true; aidl = true }
    composeOptions { kotlinCompilerExtensionVersion = "1.5.14" }
    // libs nativas extraídas: o processo isolado as carrega pelo caminho em nativeLibraryDir
    packaging { jniLibs { useLegacyPackaging = true } }
    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.06.00")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.activity:activity-compose:1.9.0")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("net.i2p.crypto:eddsa:0.3.0")           // mesma lib do app principal (Ed25519)
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")            // org.json real nos testes JVM
    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    androidTestImplementation("androidx.test:runner:1.5.2")
    androidTestImplementation("junit:junit:4.13.2")
}
