package app.rete.android.core

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

object Native {
    fun hostStart(config: String): Long = throw IllegalArgumentException("Native host disabled in projection test")
    fun hostPollEvent(handle: Long, timeout: Int): String? = error("Native event polling is disabled")
    fun hostCall(handle: Long, request: String): Unit = error("Native host calls are disabled")
    fun hostStop(handle: Long): Unit = error("Native host handles are disabled")
}

object ClipFiles {
    fun apply(context: Context, key: Long, items: JSONArray) = Unit
    fun closeFds(files: JSONArray) = Unit
}

object Code {
    fun format(code: String) = code
}

data class Problem(val code: String, val message: String?)

sealed interface ServerState {
    data object Connecting : ServerState
    data class Disconnected(val problem: Problem) : ServerState

    companion object {
        fun parse(state: JSONObject): ServerState = error("Server events are disabled")
    }
}
