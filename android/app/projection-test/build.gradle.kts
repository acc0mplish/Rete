import java.util.zip.ZipFile

plugins {
    kotlin("jvm") version "2.4.21"
}

repositories {
    google()
    mavenCentral()
}

kotlin {
    jvmToolchain(21)
    sourceSets.test {
        kotlin.srcDir("../src/main/java/app/rete/android/host")
        kotlin.include(
            "HostService.kt",
            "ProjectionLifecycle.kt",
            "HostState.kt",
            "ShareReadiness.kt",
            "app/rete/android/**/*.kt",
        )
    }
}

val localLibs = providers.environmentVariable("KTLIBS")
val androidFramework = files(localLibs.map { file(it).resolve("android-all-15-robolectric-12650502.jar") })
val coroutinesCore = files(localLibs.map { file(it).resolve("kotlinx-coroutines-core-jvm-1.7.3.jar") })

val androidTestAars by configurations.creating {
    isCanBeConsumed = false
    isTransitive = false
}

val androidTestClasses = layout.buildDirectory.dir("android-test-aars")
val unpackAndroidTestAars by tasks.registering {
    inputs.files(androidTestAars)
    outputs.dir(androidTestClasses)
    doLast {
        val destination = androidTestClasses.get().asFile
        destination.mkdirs()
        androidTestAars.forEach { aar ->
            ZipFile(aar).use { archive ->
                archive.getInputStream(archive.getEntry("classes.jar")).use { classes ->
                    destination.resolve("${aar.nameWithoutExtension}.jar").outputStream().use { output ->
                        classes.copyTo(output)
                    }
                }
            }
        }
    }
}

dependencies {
    testImplementation(androidFramework)
    testImplementation(coroutinesCore)
    testRuntimeOnly("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3") {
        isTransitive = false
    }
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.14.1") {
        exclude(group = "androidx.test", module = "monitor")
        exclude(group = "androidx.test.espresso", module = "espresso-idling-resource")
    }
    androidTestAars("androidx.test:monitor:1.7.2@aar")
    androidTestAars("androidx.test.espresso:espresso-idling-resource:3.6.1@aar")
    testRuntimeOnly(fileTree(androidTestClasses) {
        include("*.jar")
        builtBy(unpackAndroidTestAars)
    })
}

tasks.test {
    useJUnit()
    systemProperty("robolectric.offline", "true")
    systemProperty("robolectric.usePreinstrumentedJars", "false")
    systemProperty("robolectric.dependency.dir", localLibs.get())
    doFirst {
        listOf(androidFramework.singleFile, coroutinesCore.singleFile).forEach {
            require(it.isFile) { "Missing local dependency: ${it.absolutePath}" }
        }
    }
}
