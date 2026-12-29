package app.rete.android.controller

import org.json.JSONObject

internal fun isPointerRelease(event: JSONObject): Boolean = when (event.optString("type")) {
    "mouseButton" -> event.opt("down") == false
    "touch" -> event.optString("phase") in listOf(Input.UP, Input.CANCEL)
    else -> false
}

// Pointer motion coalesces only inside a contiguous run for one physical
// display. A keyboard-only invalidation must not discard pointer cleanup.
internal class PendingDisplay private constructor(val target: Any) {
    val events = mutableListOf<Any>()

    companion object {
        fun append(queue: MutableList<Any>, event: JSONObject, target: Any) {
            val last = queue.lastOrNull() as? PendingDisplay
            val run = if (last != null && last.target === target) last
                else PendingDisplay(target).also { queue.add(it) }
            Input.append(run.events, event)
        }
    }
}

internal class HeldInput {
    private val held = mutableSetOf<String>()

    fun clear() = held.clear()

    fun track(event: Any): Boolean {
        if (event !is JSONObject) return true
        when (event.optString("type")) {
            "releaseAll" -> clear()
            "key" -> return press("key:" + event.optString("code"), !isKeyRelease(event))
            "mouseButton" -> return press("button:" + event.optString("button"), event.optBoolean("down"))
            "touch" -> {
                val id = "touch:" + event.optInt("id")
                return when (event.optString("phase")) {
                    Input.DOWN -> press(id, true)
                    Input.MOVE -> held.contains(id)
                    Input.UP, Input.CANCEL -> held.remove(id)
                    else -> false
                }
            }
        }
        return true
    }

    private fun press(id: String, down: Boolean): Boolean {
        if (!down) return held.remove(id)
        held.add(id)
        return true
    }
}
