import java.io.File
import java.io.StringReader
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

// 产品版本与桌面客户端一致（client/src-tauri/tauri.conf.json）；发布时 CI 按 tag 改写（.github/scripts/set-version.mjs）
val appVersion = "0.5.7"

/**
 * versionCode 由版本号算出：主版本 × 1000000 + 次版本 × 10000 + 修订号 × 100 + 后缀（rc.N → N，正式版 → 99）。
 * 例：0.4.0-rc.1 → 40001，0.4.0 → 40099，0.4.1 → 40199。只增不减，rc 总比同版本的正式版小，
 * 装了 rc 的设备可以直接升级到正式版；不用手动维护，同一个版本号算出来的总是同一个值
 */
val appVersionCode: Int = run {
    val m = requireNotNull(Regex("""(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?""").matchEntire(appVersion)) {
        "appVersion must be X.Y.Z or X.Y.Z-rc.N, got $appVersion"
    }
    val (major, minor, patch, rc) = m.destructured
    val suffix = if (rc.isEmpty()) 99 else rc.toInt()
    require(minor.toInt() <= 99 && patch.toInt() <= 99 && (rc.isEmpty() || suffix in 1..98)) {
        "appVersion $appVersion is out of range for versionCode: minor and patch go up to 99, rc.N from 1 to 98"
    }
    major.toInt() * 1_000_000 + minor.toInt() * 10_000 + patch.toInt() * 100 + suffix
}

/**
 * Build setting aliases (M2 decision A): accept the new `rete.<name>` Gradle
 * property or `RETE_<ENV>` environment variable first, then the legacy
 * `airhand.<name>` / `AIRHAND_<ENV>` pair for one major release. Blank values
 * are ignored at every step.
 */
fun setting(name: String, envName: String): String? =
    (findProperty("rete.$name") as String?)?.takeIf { it.isNotBlank() }
        ?: System.getenv("RETE_$envName")?.takeIf { it.isNotBlank() }
        ?: (findProperty("airhand.$name") as String?)?.takeIf { it.isNotBlank() }
        ?: System.getenv("AIRHAND_$envName")?.takeIf { it.isNotBlank() }

// Optional explicit update profile override (Gradle property or environment),
// mirroring the iOS RETE_UPDATE_PROFILE build setting (legacy AIRHAND_UPDATE_PROFILE).
// The resolver derives the base profile from RETE_PROFILE / RETE_BUILD_PROFILE
// (legacy AIRHAND_PROFILE / AIRHAND_BUILD_PROFILE); when this
// override is set it must agree with those inputs and is forwarded as both so
// BuildConfig.UPDATE_PROFILE and the release asset names stay in sync.
val whiteLabelUpdateProfileOverride = setting("updateProfile", "UPDATE_PROFILE")?.trim()

// ───────────── Platform identity (M2/M4 identifier single source) ─────────────
// Base values come from client/build-identity.json. Optional:
// set -Prete.whiteLabelPlan=/path/plan.json or RETE_WHITE_LABEL_PLAN (legacy
// -Pairhand.whiteLabelPlan / AIRHAND_WHITE_LABEL_PLAN) to the validated plan
// JSON emitted by `rete-white-label-build` (see
// scripts/mobile/README.md). Both base and white-label builds resolve their
// values through scripts/mobile/white-label-config.mjs.
val repoRootDir = rootProject.projectDir.parentFile

fun resolveWhiteLabelPlan(raw: String): File {
    val candidates = listOf(file(raw), rootProject.file(raw), repoRootDir.resolve(raw), File(raw))
    return candidates.firstOrNull { it.isFile } ?: candidates.first()
}

fun runWhiteLabelHelper(vararg args: String): String {
    val node = System.getenv("RETE_NODE")?.takeIf { it.isNotBlank() }
        ?: System.getenv("AIRHAND_NODE")?.takeIf { it.isNotBlank() }
        ?: "node"
    val script = repoRootDir.resolve("scripts/mobile/white-label-config.mjs").absolutePath
    val builder = ProcessBuilder(listOf(node, script) + args).directory(repoRootDir)
    whiteLabelUpdateProfileOverride?.let { profile ->
        val env = builder.environment()
        for (name in listOf(
            "RETE_PROFILE", "RETE_BUILD_PROFILE",
            "AIRHAND_PROFILE", "AIRHAND_BUILD_PROFILE",
        )) {
            val current = env[name]?.trim().orEmpty()
            require(current.isEmpty() || current == profile) {
                "$name=$current conflicts with RETE_UPDATE_PROFILE=$profile"
            }
        }
        // Set the new primary names and keep the legacy aliases in sync for the
        // one-major compatibility window.
        for (name in listOf(
            "RETE_PROFILE", "RETE_BUILD_PROFILE",
            "AIRHAND_PROFILE", "AIRHAND_BUILD_PROFILE",
        )) {
            env[name] = profile
        }
    }
    val process = try {
        builder.start()
    } catch (e: java.io.IOException) {
        throw IllegalStateException("platform identity resolution requires Node.js (node) to be available: ${e.message}", e)
    }
    // Drain stdout and stderr concurrently; reading one to EOF first can deadlock
    // the helper when the other pipe fills up.
    val stdout = StringBuilder()
    val stderr = StringBuilder()
    val stdoutReader = Thread {
        process.inputStream.bufferedReader().use { reader -> stdout.append(reader.readText()) }
    }
    val stderrReader = Thread {
        process.errorStream.bufferedReader().use { reader -> stderr.append(reader.readText()) }
    }
    stdoutReader.start()
    stderrReader.start()
    val exit = process.waitFor()
    stdoutReader.join()
    stderrReader.join()
    require(exit == 0) { "platform identity resolution failed (exit $exit): ${stderr.toString().trim()}" }
    val output = stdout.toString()
    require(output.isNotBlank()) { "platform identity resolution produced empty output" }
    return output
}

val whiteLabelPlanRaw = setting("whiteLabelPlan", "WHITE_LABEL_PLAN")
val whiteLabelPlanFile = whiteLabelPlanRaw?.let { resolveWhiteLabelPlan(it) }
val whiteLabelBaseIdentityRaw = setting("buildIdentity", "BUILD_IDENTITY")
val whiteLabelHelperArgs = mutableListOf("gradle-properties")
whiteLabelPlanFile?.let { whiteLabelHelperArgs += listOf("--plan", it.absolutePath) }
whiteLabelBaseIdentityRaw?.let { whiteLabelHelperArgs += listOf("--base-identity", it) }
val whiteLabelHelperOutput = runWhiteLabelHelper(*whiteLabelHelperArgs.toTypedArray())
val whiteLabelProps = Properties().apply {
    try {
        load(StringReader(whiteLabelHelperOutput))
    } catch (e: IllegalArgumentException) {
        throw IllegalStateException("platform identity resolution returned invalid properties: ${e.message}", e)
    }
    require(getProperty("displayName")?.isNotBlank() == true) {
        "platform identity resolution returned invalid output (missing displayName)"
    }
}
fun whiteLabelValue(key: String): String? = whiteLabelProps.getProperty(key)?.takeIf { it.isNotBlank() }
fun requiredWhiteLabelValue(key: String): String =
    whiteLabelValue(key) ?: throw IllegalStateException("identity resolver did not provide $key")

val whiteLabelDisplayName = requiredWhiteLabelValue("displayName")
val whiteLabelApplicationId = requiredWhiteLabelValue("applicationId")
val whiteLabelDataPath = requiredWhiteLabelValue("dataPath")
val whiteLabelServiceIdentifier = requiredWhiteLabelValue("serviceIdentifier")
val whiteLabelVirtualDeviceIdentifier = requiredWhiteLabelValue("virtualDeviceIdentifier")
val whiteLabelBrandId = whiteLabelValue("brandId").orEmpty()
val whiteLabelUpdateChannel = requiredWhiteLabelValue("updateChannel")
val whiteLabelUpdateProfile = requiredWhiteLabelValue("profile")
whiteLabelUpdateProfileOverride?.let { expected ->
    require(whiteLabelUpdateProfile == expected) {
        "resolved update profile $whiteLabelUpdateProfile conflicts with RETE_UPDATE_PROFILE=$expected"
    }
}
val whiteLabelUpdateAssetName = requiredWhiteLabelValue("updateAssetName")
val whiteLabelUpdateSigningKeyId = whiteLabelValue("updateSigningKeyId").orEmpty()
val whiteLabelIconPath = whiteLabelValue("iconPath")?.let { file(it) }?.takeIf { it.isFile }
val whiteLabelIconBackground = requiredWhiteLabelValue("iconBackground")
val whiteLabelManifestIcon = requiredWhiteLabelValue("manifestIcon")
val whiteLabelAppNameResource = whiteLabelDisplayName
    .replace("\\", "\\\\").replace("'", "\\'").replace("\"", "\\\"")
fun quotedBuildConfig(value: String): String =
    "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\""

// 中转服务器地址和证书指纹的默认值编译进程序（和桌面版一样），装好之后可以在"设置"里改
// An explicit -Prete.server / RETE_SERVER (legacy -Pairhand.server / AIRHAND_SERVER) still wins over the plan default.
val defaultServer = setting("server", "SERVER")
    ?: requiredWhiteLabelValue("defaultServer")
val defaultFingerprint = setting("serverFp", "SERVER_FP") ?: ""
run {
    // 指纹写错了在构建时就报错（规则与 rete_link::net::parse_fingerprint 相同）
    val hexDigits = "0123456789abcdef"
    val ok = defaultFingerprint.all { it.isWhitespace() || it == ':' || it.lowercaseChar() in hexDigits }
    val digits = defaultFingerprint.count { it.lowercaseChar() in hexDigits }
    require(ok && (digits == 0 || digits == 64)) {
        "RETE_SERVER_FP (legacy AIRHAND_SERVER_FP) must be the 64 hex digit fingerprint printed in the server log (`:` and spaces are allowed)"
    }
}

// 自动更新从哪个 GitHub 仓库的 Releases 取新版本（owner/repo，见 core/Update.kt）。发布流程设成仓库自己；
// 没有设置时不检查更新：发布的 APK 里编译进去的是发布者的中转服务器，自己部署服务器的不该被它替换
val updateRepo = setting("updateRepo", "UPDATE_REPO")?.trim() ?: ""
require(updateRepo.isEmpty() || Regex("""[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+""").matches(updateRepo)) {
    "RETE_UPDATE_REPO (legacy AIRHAND_UPDATE_REPO) must be a GitHub repository like sqlpxc/airhand, got $updateRepo"
}
val updatePublicKey = setting("updatePublicKey", "UPDATE_PUBLIC_KEY")?.trim().orEmpty()
require(updatePublicKey.isEmpty() || Regex("""[A-Za-z0-9+/]{122}==""").matches(updatePublicKey)) {
    "RETE_UPDATE_PUBLIC_KEY (legacy AIRHAND_UPDATE_PUBLIC_KEY) must be a base64 P-256 SPKI public key"
}

// 编译哪些 ABI 的 Rust 库：默认手机 / 电视常见的三种；调试时可以只编一种（-Prete.abis=x86_64，旧名 -Pairhand.abis）
val rustAbis = (setting("abis", "ABIS") ?: "arm64-v8a,armeabi-v7a,x86_64")
    .split(',').map { it.trim() }.filter { it.isNotEmpty() }

// 发布版签名：设置了 RETE_KEYSTORE（旧名 AIRHAND_KEYSTORE）就用它，否则用调试签名（这样构建出来的 APK 也能直接安装）
val keystore = setting("keystore", "KEYSTORE")?.let { file(it) }

android {
    namespace = "app.airhand.android"
    compileSdk = 35
    ndkVersion = "27.2.12479018"

    defaultConfig {
        applicationId = whiteLabelApplicationId
        minSdk = 24
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersion
        resValue("string", "app_name", whiteLabelAppNameResource)
        manifestPlaceholders["appIcon"] = whiteLabelManifestIcon
        buildConfigField("String", "DEFAULT_SERVER", quotedBuildConfig(defaultServer))
        // Release application id without the debug suffix, used by the update installer.
        buildConfigField("String", "RELEASE_APPLICATION_ID", quotedBuildConfig(whiteLabelApplicationId))
        buildConfigField("String", "DEFAULT_SERVER_FP", "\"${defaultFingerprint.trim()}\"")
        buildConfigField("String", "UPDATE_REPO", "\"$updateRepo\"")
        buildConfigField("String", "UPDATE_PUBLIC_KEY", "\"$updatePublicKey\"")
        buildConfigField("String", "BRAND_ID", quotedBuildConfig(whiteLabelBrandId))
        buildConfigField("String", "DATA_PATH", quotedBuildConfig(whiteLabelDataPath))
        buildConfigField("String", "SERVICE_IDENTIFIER", quotedBuildConfig(whiteLabelServiceIdentifier))
        buildConfigField("String", "VIRTUAL_DEVICE_IDENTIFIER", quotedBuildConfig(whiteLabelVirtualDeviceIdentifier))
        buildConfigField("String", "UPDATE_CHANNEL", quotedBuildConfig(whiteLabelUpdateChannel))
        buildConfigField("String", "UPDATE_PROFILE", quotedBuildConfig(whiteLabelUpdateProfile))
        buildConfigField("String", "UPDATE_ASSET_NAME", quotedBuildConfig(whiteLabelUpdateAssetName))
        buildConfigField("String", "UPDATE_SIGNING_KEY_ID", quotedBuildConfig(whiteLabelUpdateSigningKeyId))
        ndk { abiFilters += rustAbis }
    }

    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = keystore
                storePassword = setting("keystorePassword", "KEYSTORE_PASSWORD")
                keyAlias = setting("keyAlias", "KEY_ALIAS")
                keyPassword = setting("keyPassword", "KEY_PASSWORD")
                    ?: setting("keystorePassword", "KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
        debug {
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        buildConfig = true
        resValues = true
    }
    // 应用内可以离线切换语言，即使从 App Bundle 安装也要带上完整的中英文资源。
    bundle {
        language { enableSplit = false }
    }
    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
    lint {
        checkReleaseBuilds = true
        abortOnError = true
        fatal += "NewApi"
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
        unitTests.all { test ->
            // MessagesTest 直接读 Rust 源码里的 Problem / NoticeView 和两种语言的 strings.xml，检查每一种都有文案。
            // 把这些文件声明为输入：只改了 Rust 或者只改了某一种语言时测试也会重新跑，不会被当成"已是最新"跳过
            val repo = rootProject.projectDir.parentFile
            test.systemProperty("rete.repo", repo.absolutePath)
            test.inputs.files(
                repo.resolve("crates/rete-link/src/problem.rs"),
                repo.resolve("crates/rete-link/src/controller/session.rs"),
                repo.resolve("crates/rete-proto/src/session.rs"),
            ).withPropertyName("rustMessageEnums").withPathSensitivity(PathSensitivity.RELATIVE)
            // ProtocolTest 读和 Rust、桌面控制台共用的协议样例
            test.inputs.file(repo.resolve("crates/rete-link/tests/protocol.json"))
                .withPropertyName("protocolFixture").withPathSensitivity(PathSensitivity.RELATIVE)
            test.inputs.file(repo.resolve(".github/scripts/test-update.json"))
                .withPropertyName("updateFixture").withPathSensitivity(PathSensitivity.RELATIVE)
            test.inputs.files(fileTree("src/main/res") { include("values*/strings.xml") })
                .withPropertyName("strings").withPathSensitivity(PathSensitivity.RELATIVE)
            test.inputs.file("src/main/res/xml/locales_config.xml")
                .withPropertyName("localesConfig").withPathSensitivity(PathSensitivity.RELATIVE)
        }
    }
}

base {
    archivesName.set("Rete-$appVersion")
}

// ───────────── Rust 核心：用 cargo-ndk 编译 ../native，输出到 build/rustJniLibs/<abi>/ ─────────────
abstract class CargoNdk : Exec() {
    @get:OutputDirectory abstract val jniLibs: DirectoryProperty
}

val cargoBuild = tasks.register<CargoNdk>("cargoBuild") {
    description = "Builds the Rust core (android/native) for $rustAbis with cargo-ndk"
    group = "build"
    val nativeDir = rootProject.file("native")
    jniLibs.set(layout.buildDirectory.dir("rustJniLibs"))
    workingDir = nativeDir
    inputs.dir(nativeDir.resolve("src"))
    inputs.files(nativeDir.resolve("Cargo.toml"), nativeDir.resolve("Cargo.lock"))
    inputs.dir(rootProject.file("../crates"))
    inputs.property("abis", rustAbis)
    val ndkDirectory = androidComponents.sdkComponents.ndkDirectory
    inputs.property("ndkVersion", android.ndkVersion!!)
    doFirst {
        val ndkPath = ndkDirectory.get().asFile.absolutePath
        environment("ANDROID_NDK_HOME", ndkPath)
        // CI 的运行环境预先把 ANDROID_NDK_ROOT 设成它自带的 NDK：不一致的话 cargo-ndk 会警告（它用的是 ANDROID_NDK_HOME）
        environment("ANDROID_NDK_ROOT", ndkPath)
    }
    val args = mutableListOf("cargo", "ndk")
    rustAbis.forEach { args += listOf("-t", it) }
    args += listOf("--platform", "24", "-o", jniLibs.get().asFile.absolutePath, "build", "--release")
    commandLine(args)
}

// ───────────── White-label launcher icon overlay (only when a plan sets an icon) ─────────────
abstract class WhiteLabelRes : DefaultTask() {
    @get:InputFile abstract val icon: RegularFileProperty
    @get:Input abstract val backgroundColor: Property<String>
    @get:OutputDirectory abstract val resDir: DirectoryProperty

    @TaskAction
    fun generate() {
        val out = resDir.get().asFile
        val source = icon.get().asFile
        val densities = listOf("mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi")
        for (density in densities) {
            val dir = File(out, "mipmap-$density")
            dir.mkdirs()
            source.copyTo(File(dir, "ic_launcher_white_label.png"), overwrite = true)
        }
        val anydpi = File(out, "mipmap-anydpi-v26")
        anydpi.mkdirs()
        val foregroundDir = File(out, "mipmap-xxxhdpi")
        foregroundDir.mkdirs()
        source.copyTo(File(foregroundDir, "ic_launcher_white_label_foreground.png"), overwrite = true)
        val color = backgroundColor.get().trim().let {
            if (Regex("#[0-9A-Fa-f]{6}").matches(it)) it else "#FFFFFF"
        }
        val values = File(out, "values")
        values.mkdirs()
        File(values, "white_label.xml").writeText(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
                "<resources>\n" +
                "    <color name=\"ic_launcher_white_label_background\">$color</color>\n" +
                "</resources>\n"
        )
        File(anydpi, "ic_launcher_white_label.xml").writeText(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
                "<adaptive-icon xmlns:android=\"http://schemas.android.com/apk/res/android\">\n" +
                "    <background android:drawable=\"@color/ic_launcher_white_label_background\" />\n" +
                "    <foreground android:drawable=\"@mipmap/ic_launcher_white_label_foreground\" />\n" +
                "</adaptive-icon>\n"
        )
    }
}

val whiteLabelResTask = whiteLabelIconPath?.let { iconFile ->
    tasks.register<WhiteLabelRes>("whiteLabelResources") {
        icon.set(iconFile)
        backgroundColor.set(whiteLabelIconBackground)
    }
}

// debug 和 release 共用同一份 Rust 库；AGP 从生成任务推导依赖，不用挂到 preBuild。
androidComponents.onVariants { variant ->
    variant.sources.jniLibs?.addGeneratedSourceDirectory(cargoBuild, CargoNdk::jniLibs)
    whiteLabelResTask?.let { variant.sources.res?.addGeneratedSourceDirectory(it, WhiteLabelRes::resDir) }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons)
    debugImplementation(libs.androidx.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.json)
}
