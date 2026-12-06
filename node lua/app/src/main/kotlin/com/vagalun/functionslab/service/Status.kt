package com.vagalun.functionslab.service

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

data class NodeStatus(val link: String = "parado", val startedAt: Long = 0, val served: Long = 0, val failed: Long = 0, val sendFailed: Long = 0, val lastLine: String = "")

/** Estado observável pela UI (processo principal). */
object Status {
    private val _s = MutableStateFlow(NodeStatus())
    val flow: StateFlow<NodeStatus> get() = _s
    @Synchronized fun setLink(t: String) { _s.value = _s.value.copy(link = t) }
    @Synchronized fun markStarted() { _s.value = _s.value.copy(startedAt = System.currentTimeMillis()) }
    @Synchronized fun onServed(ok: Boolean, sent: Boolean) {
        val s = _s.value
        _s.value = s.copy(served = s.served + (if (ok) 1 else 0), failed = s.failed + (if (ok) 0 else 1), sendFailed = s.sendFailed + (if (sent) 0 else 1))
    }
}
