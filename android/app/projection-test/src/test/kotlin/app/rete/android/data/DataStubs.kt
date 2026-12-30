package app.rete.android.data

import app.rete.android.Settings
import org.json.JSONObject

data class HostCode(val code: Int, val secret: String)

val Settings.primaryRelay get() = Relay

object Relay {
    fun trustJson() = JSONObject()
}

class Pairing {
    fun toJson() = JSONObject()

    companion object {
        fun parse(state: JSONObject): Pairing = error("Pairing events are disabled")
    }
}
