package com.vagalun.functionslab.handler

import com.vagalun.functionslab.config.LabConfig
import java.util.concurrent.CopyOnWriteArraySet

/** Quem pode o quê. Config do dono + chaves efêmeras (o Limits Lab injeta as suas e remove no fim). */
class TrustStore(private val cfg: LabConfig) {
    private val extraGateways = CopyOnWriteArraySet<String>()
    private val extraOwners = CopyOnWriteArraySet<String>()
    fun isGateway(pub: String) = pub in cfg.gatewayPubkeys || pub in extraGateways
    fun isOwner(pub: String) = pub in cfg.allowedOwners || pub in extraOwners
    fun addEphemeralGateway(p: String) { extraGateways.add(p) }
    fun addEphemeralOwner(p: String) { extraOwners.add(p) }
    fun clearEphemeral() { extraGateways.clear(); extraOwners.clear() }
}
