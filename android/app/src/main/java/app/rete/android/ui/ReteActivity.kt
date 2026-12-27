package app.rete.android.ui

import android.content.Context
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.core.app.ActivityCompat
import androidx.lifecycle.lifecycleScope
import app.rete.android.ReteApp
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** Android 13 起系统负责应用语言和重建界面；旧版在第一次读取资源之前应用语言。 */
abstract class ReteActivity : ComponentActivity() {
    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(newBase)
        ReteApp.instance.languageOverride()?.let(::applyOverrideConfiguration)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            val settings = ReteApp.instance.settings
            val initial = settings.value.language
            lifecycleScope.launch {
                settings.flow.first { it.language != initial }
                ActivityCompat.recreate(this@ReteActivity)
            }
        }
    }
}
