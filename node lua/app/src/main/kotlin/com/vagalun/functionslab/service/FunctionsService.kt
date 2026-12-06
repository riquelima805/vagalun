package com.vagalun.functionslab.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.R
import com.vagalun.functionslab.net.SignalingLink
import com.vagalun.functionslab.ui.MainActivity
import java.util.concurrent.atomic.AtomicBoolean

/** Serviço em primeiro plano (tipo specialUse, exigido no Android 14+): mantém o nó online. */
class FunctionsService : Service() {
    private lateinit var app: LabApp
    private var link: SignalingLink? = null
    private var wake: PowerManager.WakeLock? = null

    override fun onCreate() { super.onCreate(); app = application as LabApp }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) { stopNode(); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf(); return START_NOT_STICKY }
        startForeground(NOTIF_ID, notification("Nó de funções ativo"), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        startNode()
        return START_STICKY
    }

    private fun startNode() {
        if (running.getAndSet(true)) return
        app.db.bind()
        val handler = app.newHandler()
        Status.markStarted()
        app.soak = (app.soak ?: com.vagalun.functionslab.lab.SoakMonitor(app)).also { it.start() }
        app.telemetry.linkReconnects = { link?.reconnects?.get() ?: 0 }
        app.telemetry.start()
        if (app.config.keepCpuAwake) {
            wake = (getSystemService(POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "functionslab:node").also { it.acquire() }
        }
        link = SignalingLink(app.keys, { app.config.signalingUrl },
            onRelay = { from, reqId, header, payload ->
                // A thread do WebSocket só enfileira; a execução (Lua, banco) acontece no pool do handler.
                handler.submit(header, payload) { reply ->
                    val ok = link?.sendResponse(from, reqId, reply.header, reply.body) ?: false
                    Status.onServed(reply.header.optBoolean("ok"), ok)
                }
            },
            onState = { Status.setLink(it) })
        link!!.start()
    }

    private fun stopNode() {
        if (!running.getAndSet(false)) return
        link?.stop(); link = null
        app.telemetry.stop()   // antes de desligar o pool: a última amostra ainda mede os processos
        app.soak?.stop()
        app.handler?.shutdown()
        wake?.let { if (it.isHeld) it.release() }; wake = null
        app.pool.shutdown()
        Status.setLink("parado")
    }

    override fun onDestroy() { stopNode(); super.onDestroy() }
    override fun onBind(intent: Intent?): IBinder? = null

    private fun notification(text: String): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Nó de funções", NotificationManager.IMPORTANCE_LOW))
        val pi = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL).setContentTitle(getString(R.string.app_name)).setContentText(text)
            .setSmallIcon(android.R.drawable.stat_notify_sync).setContentIntent(pi).setOngoing(true).build()
    }

    companion object {
        const val ACTION_STOP = "com.vagalun.functionslab.STOP"
        private const val CHANNEL = "node"; private const val NOTIF_ID = 1
        private val running = AtomicBoolean(false)
        fun isRunning() = running.get()
    }
}
