package app.rete.android.ui

import app.rete.android.R
import app.rete.android.core.Codec
import app.rete.android.core.MicState
import app.rete.android.core.Notice
import app.rete.android.core.OsKind
import app.rete.android.core.Problem
import app.rete.android.core.SystemAction
import app.rete.android.data.AppLanguage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Strings: every Rust problem / notice has Android copy (Rust sends types only),
 * and the English resource set stays complete. Same check as client/tests/i18n.test.ts.
 */
class MessagesTest {
    /** 仓库根目录（build.gradle.kts 传进来；直接在 android/app 下运行时退回相对路径） */
    private val repo = File(System.getProperty("rete.repo") ?: "../..")

    private data class Variant(val kind: String, val hasDetail: Boolean)

    /** 从 Rust 源码里取出某个枚举的变体（名字转成 serde 的 camelCase），以及它有没有 `detail` 字段 */
    private fun rustVariants(path: String, enumName: String): List<Variant> {
        val file = File(repo, path)
        assertTrue("找不到 ${file.absolutePath}", file.isFile)
        val body = file.readText().replace("\r\n", "\n").substringAfter("pub enum $enumName {", "").substringBefore("\n}")
        assertTrue("$path 里没有找到 enum $enumName", body.isNotBlank())
        val start = Regex("^ {4}([A-Z]\\w*)(.*)$")
        val found = ArrayList<Pair<String, StringBuilder>>()
        for (line in body.lines()) {
            val m = start.find(line)
            when {
                m != null -> found += m.groupValues[1] to StringBuilder(m.groupValues[2])
                // 多行的变体：字段在下一层缩进里（注释不算）
                line.startsWith("        ") && !line.trimStart().startsWith("//") -> found.lastOrNull()?.second?.append(line)
                line == "    }," -> {}
            }
        }
        return found.map { (name, rest) ->
            Variant(name[0].lowercaseChar() + name.substring(1), Regex("\\bdetail\\s*:").containsMatchIn(rest))
        }
    }

    private val problems by lazy { rustVariants("crates/rete-link/src/problem.rs", "Problem") }
    private val notices by lazy { rustVariants("crates/rete-link/src/controller/session.rs", "NoticeView") }

    // ───────────── strings.xml ─────────────

    private data class PluralItem(val quantity: String, val text: String)

    private class Strings(val strings: Map<String, String>, val plurals: Map<String, List<PluralItem>>)

    private fun load(dir: String): Strings {
        val file = File(repo, "android/app/src/main/res/$dir/strings.xml")
        assertTrue("找不到 ${file.absolutePath}", file.isFile)
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        fun elements(tag: String) = doc.getElementsByTagName(tag).let { l -> (0 until l.length).map { l.item(it) as Element } }
        val strings = elements("string")
            .filter { dir != "values" || it.getAttribute("translatable") != "false" }
            .associate { it.getAttribute("name") to it.textContent }
        val plurals = elements("plurals").associate { p ->
            val items = p.getElementsByTagName("item")
            p.getAttribute("name") to (0 until items.length).map {
                val item = items.item(it) as Element
                PluralItem(item.getAttribute("quantity"), item.textContent)
            }
        }
        return Strings(strings, plurals)
    }

    private val en by lazy { load("values") }
    private val ko by lazy { load("values-ko") }

    /** 格式参数，例如 `%1$s`、`%2$d` */
    private fun placeholders(s: String): List<String> = Regex("%(\\d+\\$)?[sdf]").findAll(s).map { it.value }.sorted().toList()

    /** R.string 里的资源 id → 名字 */
    private val names: Map<Int, String> by lazy {
        R.string::class.java.fields.associate { it.getInt(null) to it.name }
    }

    /** 这个文案在两种语言里都存在，并且（需要时）用 `%1$s` 显示 detail */
    private fun checkText(res: Int, what: String, showsDetail: Boolean) {
        val name = names[res]
        assertNotNull("$what 的资源 id $res 不在 R.string 里", name)
        val text = en.strings[name]
        assertNotNull("en is missing $what text $name", text)
        if (showsDetail) assertTrue("en $name does not show $what detail with %1\$s: $text", text!!.contains("%1\$s"))
    }

    // ───────────── 测试 ─────────────

    @Test
    fun rustEnumsParse() {
        val kinds = problems.map { it.kind }
        assertTrue("Problem 解析结果不对: $kinds", kinds.size >= 15 && "certMismatch" in kinds && "incompatible" in kinds)
        // 只检查解析对不对（新增带 detail 的变体不需要改这里）
        val withDetail = problems.filter { it.hasDetail }.map { it.kind }
        assertTrue("带 detail 的 Problem 解析结果不对: $withDetail", withDetail.containsAll(listOf("serverUnreachable", "serverLost", "failed")))
        assertTrue("带 detail 的 Problem 解析结果不对: $withDetail", "certMismatch" !in withDetail && "incompatible" !in withDetail)
        // 提示的种类变了：除了补文案，还要检查 RemoteSession.handleEvent 对提示的处理（xxxRecovered 撤下 xxxFailed）
        assertEquals(
            listOf("noDisplays", "wayland", "captureFailed", "captureRecovered", "audioFailed", "audioRecovered", "missingPermissions", "awdl", "windowsToGo"),
            notices.map { it.kind },
        )
        assertEquals(listOf("captureFailed", "audioFailed"), notices.filter { it.hasDetail }.map { it.kind })
    }

    @Test
    fun everyRustProblemHasText() {
        for (v in problems) {
            val res = Messages.problemRes(Problem(v.kind, detail = "D", server = 3, client = 2))
            assertNotNull("Messages.problemRes 没有处理 Rust 的 Problem::${v.kind}（会显示成通用的\"出错了\"）", res)
            checkText(res!!, "Problem::${v.kind}", v.hasDetail)
        }
        // 版本不一致：按版本号提示更新哪一方
        val newerServer = Messages.problemRes(Problem("incompatible", server = 3, client = 2))
        val olderServer = Messages.problemRes(Problem("incompatible", server = 1, client = 2))
        assertNotNull(olderServer)
        assertNotEquals(newerServer, olderServer)
        checkText(olderServer!!, "Problem::incompatible", false)
        // 不认识的类型（例如更新的 Rust 端）：显示通用的"出错了"
        assertNull(Messages.problemRes(Problem("somethingNew")))
    }

    @Test
    fun everyRustNoticeHasText() {
        for (v in notices) {
            if (v.kind.endsWith("Recovered")) {
                // 只用来撤下对应的提示，本身不显示
                assertTrue("${v.kind} 没有对应的 Failed 提示", notices.any { it.kind == v.kind.removeSuffix("Recovered") + "Failed" })
                assertNull("${v.kind} 不应该显示", Messages.noticeRes(Notice(v.kind), OsKind.WINDOWS))
                continue
            }
            for (os in OsKind.entries) {
                val variants = if (v.kind == "missingPermissions") {
                    listOf(true to true, true to false, false to true).map { (screen, input) -> Notice(v.kind, screen = screen, input = input) }
                } else {
                    listOf(Notice(v.kind, detail = "D"))
                }
                for (n in variants) {
                    val res = Messages.noticeRes(n, os)
                    assertNotNull("Messages.noticeRes 没有处理 Rust 的 NoticeView::${v.kind}（$os）", res)
                    checkText(res!!, "NoticeView::${v.kind}", v.hasDetail)
                }
            }
        }
        // Mac 缺少的是哪一项权限，三种说法各不相同；对方是手机时说的是"远程操作"
        val mac = listOf(true to true, true to false, false to true).map { (s, i) -> Messages.noticeRes(Notice("missingPermissions", screen = s, input = i), OsKind.MAC) }
        assertEquals(3, mac.toSet().size)
        assertEquals(R.string.notice_android_no_input, Messages.noticeRes(Notice("missingPermissions", input = true), OsKind.ANDROID))
    }

    /** 电视只看不操作：对方没给操作权限不用提示；缺屏幕录制权限时只说看不到画面 */
    @Test
    fun viewerSkipsInputPermissionNotices() {
        assertNull(Messages.forViewer(Notice("missingPermissions", screen = false, input = true)))
        assertNull(Messages.forViewer(Notice("missingPermissions", screen = false, input = false)))
        val both = Messages.forViewer(Notice("missingPermissions", screen = true, input = true))
        assertEquals(Notice("missingPermissions", screen = true, input = false), both)
        assertEquals(R.string.notice_mac_no_screen, Messages.noticeRes(both!!, OsKind.MAC))
        val failed = Notice("captureFailed", detail = "D")
        assertEquals(failed, Messages.forViewer(failed))
        // 对方 Mac 走 Wi-Fi 的建议：电视上关不掉，也没法去改，不显示
        assertNull(Messages.forViewer(Notice("awdl", active = true)))
        // 对方电脑被标记成 Windows To Go：同上
        assertNull(Messages.forViewer(Notice("windowsToGo")))
    }

    /** 从 Rust 源码里取出一个开放枚举（`open_enum!`）在 JSON 里的名字：`Back = 0 => "back",` 里的 "back" */
    private fun rustOpenEnumNames(path: String, enumName: String): List<String> {
        val file = File(repo, path)
        assertTrue("找不到 ${file.absolutePath}", file.isFile)
        val body = file.readText().replace("\r\n", "\n").substringAfter("pub enum $enumName {", "").substringBefore("\n    }")
        assertTrue("$path 里没有找到 enum $enumName", body.isNotBlank())
        return Regex("^\\s+[A-Z]\\w* = \\d+ => \"(\\w+)\",", RegexOption.MULTILINE).findAll(body).map { it.groupValues[1] }.toList()
    }

    /** Kotlin 这边的 SystemAction / OsKind / Codec 和 Rust 的枚举一一对应（JSON 里的名字是 camelCase），每个系统操作都有文案 */
    @Test
    fun systemActionsAndPlatformsMatchRust() {
        val proto = "crates/rete-proto/src/session.rs"
        assertEquals(rustOpenEnumNames(proto, "MicState"), MicState.entries.map { it.wire })
        assertEquals(
            "SystemAction 和 Rust 不一致（Rust 新增的操作要在 core/Model.kt 和 actionLabel 里补上）",
            rustOpenEnumNames(proto, "SystemAction"),
            SystemAction.entries.map { it.wire },
        )
        assertEquals(
            "Platform 和 Rust 不一致（core/Model.kt 的 OsKind）",
            rustOpenEnumNames(proto, "Platform"),
            OsKind.entries.filter { it != OsKind.UNKNOWN }.map { it.wire },
        )
        assertEquals(
            "Codec 和 Rust 不一致（core/Model.kt）",
            rustOpenEnumNames(proto, "Codec"),
            Codec.entries.map { it.wire },
        )
        for (a in SystemAction.entries) {
            val name = "action_" + a.name.lowercase()
            assertNotNull("en is missing system action ${a.wire} text $name", en.strings[name])
        }
    }

    @Test
    fun languagePickerMatchesAndroidSettings() {
        val file = File(repo, "android/app/src/main/res/xml/locales_config.xml")
        val locales = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file).getElementsByTagName("locale")
        val tags = (0 until locales.length).map { (locales.item(it) as Element).getAttribute("android:name") }
        assertEquals(tags.toSet(), AppLanguage.entries.filterNot { it == AppLanguage.SYSTEM }.map { it.tag }.toSet())
    }

    @Test
    fun koreanLanguageCanBeSelectedAndRestored() {
        assertEquals("ko", AppLanguage.KOREAN.tag)
        assertEquals(AppLanguage.KOREAN, AppLanguage.of("ko-KR"))
        for (language in AppLanguage.entries) {
            assertEquals(language, AppLanguage.of(language.tag))
        }
        assertEquals(AppLanguage.SYSTEM, AppLanguage.of(null))
        assertEquals(AppLanguage.SYSTEM, AppLanguage.of("fr"))
        assertEquals(AppLanguage.ENGLISH, AppLanguage.of("en-US"))
    }

    @Test
    fun koreanStringsCoverMobileConnectionAndSharing() {
        val englishKeys = en.strings.keys.toList()
        val mobileKeys = englishKeys.subList(
            englishKeys.indexOf("cancel"),
            englishKeys.indexOf("accessibility_label") + 1,
        )
        val required = mobileKeys + listOf(
            "accessibility_summary", "accessibility_description", "language_system",
            "settings_language", "notice_android_no_input",
        ) + englishKeys.filter {
            it.startsWith("safety_") || it.startsWith("problem_") || it.startsWith("notification_")
        }
        assertEquals("Missing Korean strings", emptySet<String>(), required.toSet() - ko.strings.keys)
        for ((name, translation) in ko.strings) {
            assertTrue("ko $name is blank", translation.isNotBlank())
            val original = en.strings[name]
            assertNotNull("ko $name has no translatable English original", original)
            assertEquals("ko $name placeholders", placeholders(original!!), placeholders(translation))
        }
    }

    @Test
    fun koreanPluralsHaveOtherAndPreservePlaceholders() {
        val required = setOf("share_forget_paired", "settings_paired_count", "share_stop_text") +
            en.plurals.keys.filter { it.startsWith("notification_") }
        assertEquals("Missing Korean plurals", emptySet<String>(), required - ko.plurals.keys)
        for ((name, items) in ko.plurals) {
            val originals = en.plurals[name]
            assertNotNull("ko $name has no English plural", originals)
            assertEquals("ko $name must have one other item", 1, items.count { it.quantity == "other" })
            for ((quantity, translation) in items) {
                assertTrue("ko $name/$quantity is blank", translation.isNotBlank())
                val original = originals!!.singleOrNull { it.quantity == quantity }
                assertNotNull("en $name has no unique $quantity item", original)
                assertEquals("ko $name/$quantity placeholders", placeholders(original!!.text), placeholders(translation))
            }
        }
    }

    @Test
    fun englishStringsAreCompleteAndHaveNoHanCharacters() {
        assertTrue("no strings loaded", en.strings.size > 100)
        val han = Regex("[\\u3400-\\u4DBF\\u4E00-\\u9FFF]")
        for ((name, text) in en.strings) {
            assertTrue("en $name is blank", text.isNotBlank())
            assertTrue("en $name contains Han: $text", !han.containsMatchIn(text))
        }
        for ((name, items) in en.plurals) {
            assertTrue("en $name has no items", items.isNotEmpty())
            for (item in items) assertTrue("en $name contains Han: ${item.text}", !han.containsMatchIn(item.text))
        }
    }
}
