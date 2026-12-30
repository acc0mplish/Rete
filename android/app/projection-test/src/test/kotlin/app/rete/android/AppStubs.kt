package app.rete.android

import android.app.Application
import app.rete.android.data.HostCode
import app.rete.android.data.Pairing

class ReteApp : Application() {
    val settings = Settings()
    val hostCodes = HostCodes()
    val pairing = PairingStore()
    val clipboard = Clipboard()
}

class Settings {
    val value get() = this
    val server = ""
    val fingerprint = ""
    val hostViewOnly = true
    fun deviceName() = "projection-test"
    fun identity() = ""
    fun learnTrust(server: String, fingerprint: String) = Unit
    fun learnIdentity(key: String) = Unit
}

class HostCodes {
    fun load(): HostCode? = null
    fun save(code: HostCode?) = Unit
}

class PairingStore {
    val value: Pairing? = null
    fun save(pairing: Pairing) = Unit
}

class Clipboard {
    fun write(text: String) = Unit
}

object BuildConfig {
    const val VERSION_NAME = "projection-test"
}

object R {
    object drawable {
        const val ic_stat_rete = android.R.drawable.ic_menu_camera
    }

    object string {
        const val connections_channel = android.R.string.dialog_alert_title
        const val unknown_device = android.R.string.ok
        const val connected_can_control = android.R.string.ok
        const val connected_can_view = android.R.string.ok
        const val connected_text = android.R.string.ok
        const val connected_paired_title = android.R.string.ok
        const val connected_title = android.R.string.ok
        const val share_kick_all = android.R.string.cancel
        const val share_stopped_by_system = android.R.string.cancel
        const val share_stopped_no_permission = android.R.string.no
        const val notification_channel = android.R.string.dialog_alert_title
        const val notification_sharing = android.R.string.ok
        const val notification_code = android.R.string.ok
        const val notification_connecting = android.R.string.ok
        const val share_stop = android.R.string.cancel
    }

    object plurals {
        // Placeholder for the viewer-count path, which this fixture never enters.
        const val notification_viewers = android.R.string.ok
    }
}
