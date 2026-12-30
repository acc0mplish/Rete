package app.rete.android.host

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.projection.IMediaProjection
import android.media.projection.IMediaProjectionCallback
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Binder
import java.lang.reflect.Proxy
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

@Implements(MediaProjectionManager::class)
class ProjectionManagerShadow {
    @Implementation
    fun getMediaProjection(resultCode: Int, data: Intent): MediaProjection? {
        requests++
        return if (resultCode == Activity.RESULT_OK && data === consentData) endpoint?.projection else null
    }

    companion object {
        var requests = 0
        var consentData: Intent? = null
        var endpoint: ProjectionEndpoint? = null
    }
}

// Real framework MediaProjection with an in-memory endpoint in place of system_server.
class ProjectionEndpoint(context: Context) {
    private lateinit var callback: IMediaProjectionCallback
    var releases = 0
        private set

    private val binder = Binder()
    private val remote = Proxy.newProxyInstance(
        IMediaProjection::class.java.classLoader,
        arrayOf(IMediaProjection::class.java),
    ) { _, method, args ->
        when (method.name) {
            "start" -> {
                callback = args!![0] as IMediaProjectionCallback
                null
            }
            "stop" -> {
                releases++
                null
            }
            "getDisplayId" -> 0
            "asBinder" -> binder
            else -> error("Unexpected projection endpoint call: ${method.name}")
        }
    } as IMediaProjection

    val projection: MediaProjection = ReflectionHelpers.callConstructor(
        MediaProjection::class.java,
        ClassParameter.from(Context::class.java, context),
        ClassParameter.from(IMediaProjection::class.java, remote),
    )

    fun deliverSystemStop() = callback.onStop()
}

internal fun projectionResult(): Intent = Intent().also {
    ProjectionManagerShadow.consentData = it
    ProjectionManagerShadow.endpoint = ProjectionEndpoint(RuntimeEnvironment.getApplication())
}

internal fun start(token: String? = null, data: Intent? = null, resultCode: Int? = Activity.RESULT_OK) =
    Intent(hostAction("ACTION_START")).apply {
        token?.let { putExtra("shareToken", it) }
        data?.let { putExtra("data", it) }
        resultCode?.let { putExtra("resultCode", it) }
    }

internal fun hostAction(name: String): String =
    HostService::class.java.getDeclaredField(name).apply { isAccessible = true }.get(null) as String
