package app.rete.android.host

import android.content.Context
import android.media.projection.MediaProjection
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject

internal class ManagedShareObservation {
    fun attach() = Unit
    fun detach() = Unit
    fun record(phase: SharePhase?, newRequest: Boolean) = Unit
}

class ScreenCapture(context: Context, projection: MediaProjection, handle: () -> Long) {
    init {
        starts++
    }

    fun setActive(active: Boolean) = Unit
    fun release() {
        releases++
    }

    companion object {
        var starts = 0
        var releases = 0
        val encodable = emptyList<Codec>()
        fun screen(context: Context) = Unit
        fun displayInfo(screen: Unit) = DisplayInfo
    }

    data class Codec(val wire: String)

    object DisplayInfo {
        fun toJson() = JSONObject()
    }
}

class AudioCapture(
    context: Context,
    projection: MediaProjection,
    handle: () -> Long,
    failure: (String?) -> Unit,
) {
    fun release() = Unit
}

object InputService {
    val connected = MutableStateFlow(false)
    fun isEnabled(context: Context) = false
    fun inject(events: JSONArray) = Unit
}

object Injector {
    const val touchSupported = false
    fun supportedActions() = emptyList<String>()
}
