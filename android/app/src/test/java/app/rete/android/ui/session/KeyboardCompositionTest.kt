package app.rete.android.ui.session

import org.junit.Assert.assertEquals
import org.junit.Test

class KeyboardCompositionTest {
    // JVM tests supply the edited text and selection that BaseInputConnection produces.
    private fun StringBuilder.commitAt(cursor: Int): String =
        Composition.commit(this, cursor, cursor) { clear() }

    @Test
    fun malformedSelectionNeverInvokesEditorMutation() {
        val buffer = StringBuilder("가😀나")
        for ((start, end) in listOf(2 to 2, 1 to 2, 2 to 3, -1 to 0, 0 to 5)) {
            assertEquals(false, Composition.withSelection(buffer, start, end) {
                error("Invalid selection reached the editor")
            })
        }
        assertEquals(true, Composition.withSelection(buffer, 3, 1) {
            buffer.replace(1, 3, "한")
            true
        })
        assertEquals("가한나", buffer.toString())
    }

    @Test
    fun focusAndNavigationKeysFollowPendingText() {
        for (code in listOf("Tab", "Escape", "Home", "End", "PageUp", "PageDown",
            "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown")) {
            assertForwardOrder(code)
        }
    }

    @Test
    fun ordinaryDownFlushesOnceBeforeForwarding() {
        for (code in listOf("Space", "KeyA", "Digit1", "Period", "F5", "Numpad3", "NumpadEnter")) {
            assertForwardOrder(code)
        }
    }

    private fun assertForwardOrder(code: String) {
        val router = Composition.KeyRouter()
        val buffer = StringBuilder("한뒤")
        val events = mutableListOf<String>()
        assertEquals("", buffer.commitAt(1))
        fun finish() {
            val text = Composition.finish(buffer) { buffer.clear() }
            if (text.isNotEmpty()) events.add(text)
        }
        for (down in listOf(true, false)) {
            assertEquals(true, router.forwardKey(code, down, buffer, { error("Unexpected Enter") }, ::finish) {
                events.add(if (down) "$code↓" else "$code↑")
            })
        }
        finish()
        assertEquals(listOf("한뒤", "$code↓", "$code↑"), events)
    }

    @Test
    fun modifiersAndReleasesForwardWithoutFinishing() {
        val router = Composition.KeyRouter()
        val buffer = StringBuilder("한")
        for (code in listOf("ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight",
            "AltLeft", "AltRight", "MetaLeft", "MetaRight", "KeyA")) {
            val events = mutableListOf<String>()
            val down = code != "KeyA"
            assertEquals(false, router.forwardKey(code, down, buffer, { error("Unexpected Enter") },
                { error("Unexpected finish") }) {
                events.add(code)
                false
            })
            assertEquals(listOf(code), events)
        }
    }

    @Test
    fun narrowedCommitKeepsCursorAndTailThroughNextCommitAndFinish() {
        val buffer = StringBuilder("앞한뒤")
        val mark = Composition.markedRange(buffer, 1, 2)!!
        buffer.replace(mark.first, mark.last + 1, "글")
        assertEquals("", buffer.commitAt(2))
        assertEquals("앞글뒤", buffer.toString())
        buffer.insert(2, "자")
        assertEquals("", buffer.commitAt(3))
        assertEquals("앞글자뒤", Composition.finish(buffer) { buffer.clear() })
        assertEquals("", Composition.finish(buffer) { buffer.clear() })
        buffer.append("새")
        assertEquals("새", buffer.commitAt(1))
        assertEquals("", Composition.finish(buffer) { buffer.clear() })
    }

    @Test
    fun cursorBeforeCommittedTextKeepsItEditableForNextInput() {
        val buffer = StringBuilder("글")
        assertEquals("", buffer.commitAt(0))
        buffer.insert(0, "한")
        assertEquals("", buffer.commitAt(1))
        assertEquals("한글", Composition.finish(buffer) { buffer.clear() })
        assertEquals("", Composition.finish(buffer) { buffer.clear() })
    }

    @Test
    fun enterCommitsPendingTextBeforeForwardingUnlessActivelyMarked() {
        for (start in listOf(0, 1)) {
            val router = Composition.KeyRouter()
            val buffer = StringBuilder("한")
            val events = mutableListOf<String>()
            fun accept(): Boolean {
                val mark = Composition.markedRange(buffer, start, buffer.length)
                Composition.enter(buffer, mark, {
                    events.add(Composition.finish(buffer) { buffer.clear() })
                }) { events.add("Enter") }
                return true
            }
            fun send(down: Boolean, repeatCount: Int = 0) {
                assertEquals(true, router.forwardKey("Enter", down, buffer, ::accept,
                    { error("Premature finish") },
                    marked = Composition.markedRange(buffer, start, buffer.length) != null,
                    repeatCount = repeatCount,
                ) { error("Duplicate Enter") })
            }

            send(true)
            send(true, 1)
            send(true, 2)
            send(false)
            val expected = if (start == 0) listOf("한") else listOf("한", "Enter", "Enter", "Enter")
            assertEquals(expected, events)
            send(true)
            send(false)
            assertEquals(expected + "Enter", events)
        }
    }

    @Test
    fun releasingOneEnterDoesNotEndTheOtherAcceptedPress() {
        for (first in listOf("Enter", "NumpadEnter")) {
            val second = if (first == "Enter") "NumpadEnter" else "Enter"
            val router = Composition.KeyRouter()
            val events = mutableListOf<String>()
            fun send(code: String, down: Boolean, marked: Boolean = false, repeatCount: Int = 0) {
                assertEquals(true, router.forwardKey(code, down, if (marked) "한" else "",
                    { events.add("Enter") }, { events.add("NumpadEnter") }, marked, repeatCount,
                ) { error("Accepted press leaked") })
            }
            send(first, true, marked = true)
            send(second, true, marked = true)
            send(first, false)
            send(second, true, repeatCount = 1)
            send(second, false)
            assertEquals(listOf(first, second), events)
        }
    }

    @Test
    fun numpadEnterConsumesMarkedPressThenForwardsUnmarkedPress() {
        val router = Composition.KeyRouter()
        val buffer = StringBuilder("한")
        val events = mutableListOf<String>()
        fun send(down: Boolean, repeatCount: Int = 0) {
            assertEquals(true, router.forwardKey(
                "NumpadEnter", down, buffer, { error("Unexpected Enter") },
                { events.add(Composition.finish(buffer) { buffer.clear() }) },
                marked = Composition.markedRange(buffer, 0, buffer.length) != null,
                repeatCount = repeatCount,
            ) {
                events.add(if (down) "forwarded down" else "forwarded up")
            })
        }

        send(true)
        send(true, repeatCount = 1)
        send(false)
        assertEquals(listOf("한"), events)
        send(true)
        send(false)
        assertEquals(listOf("한", "forwarded down", "forwarded up"), events)
    }

    @Test
    fun splitSurrogateRegionPreservesPreviousMarkForCommit() {
        val buffer = StringBuilder("😀")
        var mark = Composition.markedRange(buffer, 0, buffer.length)
        val handled = Composition.setRegion(buffer, 0, 1) {
            mark = Composition.markedRange(buffer, 0, 1)
            true
        }
        assertEquals(false, handled)
        assertEquals(0 until 2, mark)
        val preserved = requireNotNull(mark)
        buffer.replace(preserved.first, preserved.last + 1, "한")
        assertEquals("한", buffer.commitAt(1))
    }

    @Test
    fun deleteEmojiThenCancelRemainingCompositionSendsNothing() {
        val buffer = StringBuilder("가😀")
        val range = Composition.keyDeletionRange(buffer, 3, 3, forward = false)!!
        buffer.delete(range.first, range.last + 1)
        assertEquals("가", buffer.toString())
        val remaining = Composition.markedRange(buffer, 0, buffer.length)
        requireNotNull(remaining)
        buffer.delete(remaining.first, remaining.last + 1)
        assertEquals("", buffer.commitAt(0))
        assertEquals("", Composition.finish(buffer) { buffer.clear() })
    }

    @Test
    fun surroundingDeletionProtectsMarkSelectionAndGap() {
        val text = "앞😀가한글나😃뒤"
        for (codePoints in listOf(false, true)) {
            fun delete(start: Int, end: Int, markStart: Int, markEnd: Int): String =
                Composition.surroundingRanges(text, start, end, 1, 1, codePoints, markStart, markEnd)
                    .fold(text) { result, range -> result.removeRange(range) }

            assertEquals("앞가한글나뒤", delete(7, 7, 3, 4))
            assertEquals("앞가한글나뒤", delete(4, 3, 7, 6))
            assertEquals("앞가한글나뒤", delete(5, 5, 3, 7))
            assertEquals(text, delete(5, 5, 0, text.length))
            assertEquals(text, delete(5, 5, 2, 7))
        }
    }

    @Test
    fun utf16DeletionExpandsOuterEdgesAndRejectsBrokenSelections() {
        val text = "가😀"
        fun ranges(start: Int, end: Int, before: Int, after: Int) =
            Composition.surroundingRanges(text, start, end, before, after, false)

        assertEquals("가", text.removeRange(ranges(3, 3, 1, 0).single()))
        assertEquals("가", text.removeRange(ranges(1, 1, 0, 1).single()))
        for ((start, end) in listOf(2 to 2, 2 to 3, 3 to 2, -1 to 3, 4 to 4)) {
            assertEquals(emptyList<IntRange>(), ranges(start, end, 1, 1))
        }
    }

    @Test
    fun physicalDeleteKeysRemoveOnlySelectionInEitherDirection() {
        for (forward in listOf(false, true)) {
            for (selected in listOf("나", "😀", "나😀")) {
                val text = "가${selected} 다"
                val end = 1 + selected.length
                for ((start, stop) in listOf(1 to end, end to 1)) {
                    val range = Composition.keyDeletionRange(text, start, stop, forward)!!
                    assertEquals("가 다", text.removeRange(range))
                }
            }
        }
    }

    @Test
    fun physicalDeleteKeysRespectCodePointBoundaries() {
        val text = "가😀다"
        assertEquals("가다", text.removeRange(Composition.keyDeletionRange(text, 3, 3, false)!!))
        assertEquals("가다", text.removeRange(Composition.keyDeletionRange(text, 1, 1, true)!!))
        assertEquals("", text.removeRange(Composition.keyDeletionRange(text, 4, 0, false)!!))
        for ((start, end) in listOf(2 to 3, 1 to 2, -1 to 3, 5 to 5)) {
            assertEquals(null, Composition.keyDeletionRange(text, start, end, false))
        }
        assertEquals(null, Composition.keyDeletionRange(text, 0, 0, false))
        assertEquals(null, Composition.keyDeletionRange(text, 4, 4, true))
    }

    @Test
    fun narrowedCommitDrainsOnceAndAllowsIdenticalNewInput() {
        val buffer = StringBuilder("기한")
        val mark = Composition.markedRange(buffer, 1, 2)!!
        buffer.replace(mark.first, mark.last + 1, "한")
        assertEquals("기한", buffer.commitAt(2))
        assertEquals("", buffer.toString())
        assertEquals("", Composition.finish(buffer) { buffer.clear() })
        buffer.append("기한")
        assertEquals("기한", buffer.commitAt(2))
    }

    @Test
    fun replacementPreservesBothSidesOfMark() {
        val buffer = StringBuilder("앞기한뒤")
        val mark = Composition.markedRange(buffer, 2, 3)!!
        buffer.replace(mark.first, mark.last + 1, "간내")
        assertEquals("", buffer.commitAt(4))
        assertEquals("앞기간내뒤", Composition.finish(buffer) { buffer.clear() })
        assertEquals("", buffer.toString())
    }

    @Test
    fun emptyReplacementDrainsOnlyUnmarkedTextOnce() {
        for ((input, expected) in listOf("기한" to "기", "한뒤" to "뒤", "앞한뒤" to "앞뒤", "한" to "")) {
            val buffer = StringBuilder(input)
            val start = input.indexOf('한')
            buffer.delete(start, start + 1)
            val sent = buffer.commitAt(start)
            assertEquals(if (start == expected.length) expected else "", sent)
            assertEquals(expected, sent + Composition.finish(buffer) { buffer.clear() })
            assertEquals("", Composition.finish(buffer) { buffer.clear() })
            assertEquals("", buffer.commitAt(0))
            buffer.append("새")
            assertEquals("새", buffer.commitAt(1))
        }
    }

    @Test
    fun physicalBackspaceLeavesPrefixPendingForCommitOrFinish() {
        for (replacement in listOf(null, "", "글")) {
            val buffer = StringBuilder("기한")
            val range = Composition.keyDeletionRange(buffer, 2, 2, forward = false)!!
            buffer.delete(range.first, range.last + 1)
            assertEquals("기", buffer.toString())
            if (replacement == null) {
                assertEquals("기", Composition.finish(buffer) { buffer.clear() })
            } else {
                buffer.append(replacement)
                assertEquals("기$replacement", buffer.commitAt(buffer.length))
            }
            assertEquals("", Composition.finish(buffer) { buffer.clear() })
        }
    }

    @Test
    fun backspaceCanRemoveOneJamoOrEntirePrefix() {
        val buffer = "기\u1100\u1161\u11A8존"
        val range = Composition.surroundingRanges(buffer, 4, 4, 1, 0, codePoints = true).single()
        assertEquals("기\u1100\u1161존", buffer.removeRange(range))

        val prefix = Composition.surroundingRanges(buffer, 4, 4, 99, 0, codePoints = false).single()
        assertEquals("존", buffer.removeRange(prefix))
    }

    @Test
    fun forwardDeletionRespectsCodePointBounds() {
        val buffer = "가😀나"
        val range = Composition.surroundingRanges(buffer, 1, 1, 0, 1, codePoints = true).single()
        assertEquals("가나", buffer.removeRange(range))
    }

    @Test
    fun surroundingDeletionPreservesOnlyReversedKoreanSelection() {
        val text = "앞가한글나뒤"
        val ranges = Composition.surroundingRanges(text, 4, 2, 99, 99, codePoints = false)
        assertEquals("한글", ranges.fold(text) { result, range -> result.removeRange(range) })
    }

    @Test
    fun surroundingDeletionKeepsSelectionAndRemovesOneEmojiOnEachSide() {
        val text = "가😀한😃나"
        for (codePoints in listOf(false, true)) {
            val ranges = Composition.surroundingRanges(text, 3, 4, 1, 1, codePoints)
            assertEquals("가한나", ranges.fold(text) { result, range -> result.removeRange(range) })
            assertEquals(emptyList<IntRange>(), Composition.surroundingRanges(text, 2, 2, 1, 1, codePoints))
        }
    }

    @Test
    fun finishDrainsEntirePendingBufferOnce() {
        val buffer = StringBuilder("기한")
        fun finish(): String = Composition.finish(buffer) { buffer.clear() }

        assertEquals("기한", finish())
        assertEquals("", finish())
        buffer.append("한")
        assertEquals("한", finish())
    }

    @Test
    fun collapsedRegionKeepsUnsentSyllableUntilFinish() {
        val buffer = StringBuilder("한")
        val mark = Composition.markedRange(buffer, 1, 1)
        assertEquals(null, mark)
        assertEquals("한", Composition.finish(buffer) { buffer.clear() })
        assertEquals("", Composition.finish(buffer) { buffer.clear() })
        assertEquals("", buffer.toString())
    }

    @Test
    fun collapsedRegionUsesCursorOrSelectionAndDrainsOnce() {
        for ((start, end, expected) in listOf(
            Triple(0, 0, "새한뒤"), Triple(1, 1, "한새뒤"),
            Triple(2, 2, "한뒤새"), Triple(2, 1, "한새"),
        )) {
            val buffer = StringBuilder("한뒤")
            val mark = Composition.markedRange(buffer, 1, 1)
            assertEquals(null, mark)
            val left = minOf(start, end)
            buffer.replace(left, maxOf(start, end), "새")
            val sent = buffer.commitAt(left + 1)
            assertEquals(expected, sent + Composition.finish(buffer) { buffer.clear() })
            assertEquals("", Composition.finish(buffer) { buffer.clear() })
        }
    }

    @Test
    fun emptyReplacementCancelsOnlyLiveMark() {
        for (replacement in listOf("", null)) {
            for (end in listOf(0, 1)) {
                val buffer = StringBuilder("한")
                val mark = Composition.markedRange(buffer, 0, end)
                val expected = if (end == 0) "한" else ""
                if (mark != null) buffer.replace(mark.first, mark.last + 1, replacement.orEmpty())
                assertEquals(expected, buffer.commitAt(buffer.length))
                assertEquals("", Composition.finish(buffer) { buffer.clear() })
            }
        }
    }
}
