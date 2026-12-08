package io.github.kaan88.selfpush

import android.app.Application
import io.github.kaan88.selfpush.data.History
import io.github.kaan88.selfpush.data.Store
import io.github.kaan88.selfpush.net.Api
import io.github.kaan88.selfpush.push.Notifications
import io.github.kaan88.selfpush.push.PairingRequests
import io.github.kaan88.selfpush.push.PushHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.Dispatchers

class App : Application() {
    lateinit var store: Store; private set
    lateinit var api: Api; private set
    lateinit var history: History; private set
    lateinit var handler: PushHandler; private set
    lateinit var pairingRequests: PairingRequests; private set
    /** Process-wide scope for work that must outlive a screen (push handling). */
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        instance = this
        store = Store(this)
        api = Api(store)
        history = History(this)
        handler = PushHandler(this)
        Notifications.createChannels(this)
        pairingRequests = PairingRequests(this)
    }

    companion object {
        lateinit var instance: App; private set
    }
}
