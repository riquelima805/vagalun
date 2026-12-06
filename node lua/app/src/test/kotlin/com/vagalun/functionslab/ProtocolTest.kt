package com.vagalun.functionslab

import com.vagalun.functionslab.crypto.Ed25519
import com.vagalun.functionslab.protocol.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.Base64

class ProtocolTest {
    // Vetores gerados pela CLI em Node (tools/invoke-cli.js) com a chave do RFC 8032: provam que gateway e nó concordam no formato.
    private val PUB = "FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z"
    private val BODY = "{\"n\":1}".toByteArray()
    private val header = InvokeHeader("meu-site", "site-meu-site", 3, "req-abc", "POST", "/api/x", "a=1&b=2", emptyMap(), 0, 1700000000000, PUB, "")

    @Test fun body_sha_matches_node() { assertEquals("2bfd14f43d17fc7cea24e0917a8879b4b2f880b8baeec1b9d90fbaad655e71bd", Sig.sha(BODY)) }

    @Test fun canonical_invoke_text_is_stable() {
        assertEquals("vagalun-invoke-v1\nmeu-site\nsite-meu-site\n3\nreq-abc\nPOST\n/api/x\na=1&b=2\n0\n1700000000000\n" + Sig.sha(BODY), Canon.invoke(header, Sig.sha(BODY)))
    }
    @Test fun verifies_signature_made_by_node_cli() {
        val sig = "7rrrH3WbgGZcLpo0+iO/KsBCv7+8hEQOO6khE7Cqa3hEGjHcEpya+f6JiP1WZOMvIAQSa+eFRVlmwYRJFrJaDQ=="
        assertTrue(Sig.verifyB58(PUB, Canon.invoke(header, Sig.sha(BODY)), sig))
        assertFalse("método alterado deve falhar", Sig.verifyB58(PUB, Canon.invoke(header.copy(method = "GET"), Sig.sha(BODY)), sig))
        assertFalse("época alterada deve falhar", Sig.verifyB58(PUB, Canon.invoke(header.copy(epoch = 2), Sig.sha(BODY)), sig))
        assertFalse("corpo alterado deve falhar", Sig.verifyB58(PUB, Canon.invoke(header, Sig.sha("{\"n\":2}".toByteArray())), sig))
    }
    @Test fun verifies_manifest_and_op_signatures_made_by_node_cli() {
        assertTrue(Sig.verifyB58(PUB, Canon.fnManifest("meu-site", "site-meu-site", 42, "abc123", PUB),
            "3VejIlJ2BZ6uvAZH4RImD1GXfT/yeE2fqQNdF9KKyvHscCGCyMqNpYFQxyzTdNPw1YEwr3R+5MGka9tAcsXJCA=="))
        assertTrue(Sig.verifyB58(PUB, Canon.op("backup_get", "meu-site", 1700000000000, "0", "524288"),
            "ESS2OAI17JYWFYrllsw497LweHv0I6QyUkJ0GZ6W2tk3z5tYR+/nZ69fo8o35het9eJhzSOVqGxJJXllbbyODQ=="))
    }
    @Test fun sig_rejects_garbage_inputs() {
        assertFalse(Sig.verifyB58("0OIl", "x", "AAAA")); assertFalse(Sig.verifyB58(PUB, "x", "%%%not-base64%%%")); assertFalse(Sig.verifyB58(PUB, "x", ""))
    }
    @Test fun roundtrip_with_generated_keys() {
        val kp = Ed25519.generate(); val txt = Canon.invoke(header.copy(gw = kp.pubB58), Sig.sha(BODY))
        assertTrue(Sig.verifyB58(kp.pubB58, txt, Base64.getEncoder().encodeToString(Ed25519.sign(kp.seed, txt.toByteArray()))))
    }

    // ---- ids e parsing: tenantId vira nome de diretório, então nada de ../ ----
    @Test fun ids_are_directory_safe() {
        assertTrue(Ids.valid("meu-site")); assertTrue(Ids.valid("a1b2c3"))
        listOf("../etc", "a/b", "Ab-cd", "ab", "-abc", "a b c", "a.b.c", "", "x".repeat(41), "abc\n").forEach { assertFalse("'$it'", Ids.valid(it)) }
        assertFalse(Ids.valid(null))
    }
    private fun j(f: JSONObject.() -> Unit = {}) = JSONObject().put("tenantId", "meu-site").put("siteId", "site-meu-site").put("epoch", 1).put("reqId", "r1")
        .put("method", "get").put("path", "/x").put("query", "a=1").put("ts", 1700000000000).put("gw", PUB).put("sig", "AAAA").apply(f)
    private fun code(f: JSONObject.() -> Unit): ErrorCode? = try { Parse.invoke(j(f)); null } catch (e: ProtocolException) { e.code }

    @Test fun parse_accepts_valid_and_normalizes() {
        val h = Parse.invoke(j { put("headers", JSONObject().put("Content-Type", "application/json").put("Connection", "close").put("Host", "x")) })
        assertEquals("GET", h.method); assertEquals(mapOf("content-type" to "application/json"), h.headers)
    }
    @Test fun parse_accepts_leaseEpoch_alias() { assertEquals(7L, Parse.invoke(j { remove("epoch"); put("leaseEpoch", 7) }).epoch) }
    @Test fun parse_rejects_bad_input() {
        assertEquals(ErrorCode.BAD_REQUEST, code { put("tenantId", "../x") })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("method", "TRACE") })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("path", "x") })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("path", "/a\nb") })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("path", "/" + "a".repeat(3000)) })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("query", "a\nb") })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("reqId", "") })
        assertEquals(ErrorCode.BAD_REQUEST, code { remove("epoch") })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("ts", 0) })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("headers", JSONObject().put("x-a", "v\r\nInjected: 1")) })
        assertEquals(ErrorCode.BAD_REQUEST, code { put("headers", JSONObject().apply { repeat(40) { put("h$it", "v") } }) })
        assertEquals(ErrorCode.BAD_SIGNATURE, code { remove("sig") })
        assertEquals(ErrorCode.BAD_SIGNATURE, code { remove("gw") })
    }
    @Test fun error_codes_cover_the_prompt_list() {
        val wire = ErrorCode.values().map { it.wire }.toSet()
        listOf("busy", "low_battery", "thermal", "timeout", "oom", "quota", "sandbox_violation", "bad_signature", "stale_epoch").forEach { assertTrue(it, it in wire) }
    }

    // ---- compatibilidade com o backend (sever/gateway/functions.js) ----
    @Test fun siteId_may_be_a_domain_but_tenantId_may_not() {
        assertTrue(Ids.validSite("vagalun-market.localhost")); assertTrue(Ids.validSite("a1b2")); assertTrue(Ids.validSite("Site_Id-1"))
        listOf("", ".x", "a b", "a\nb", "x".repeat(300)).forEach { assertFalse("'$it'", Ids.validSite(it)) }
        assertEquals(ErrorCode.BAD_REQUEST, code { put("tenantId", "vagalun-market.localhost") })
        assertEquals("vagalun-market.localhost", Parse.invoke(j { put("siteId", "vagalun-market.localhost") }).siteId)
        assertTrue(Ids.valid("3f9a1c0d7b2e4a11"))   // tenantId do backend: sha256(domínio) em hex, 16 caracteres
    }
    @Test fun backend_sends_query_as_object_plus_qs() {
        val h = Parse.invoke(j { put("query", JSONObject().put("a", "1")); put("qs", "a=1%202&b=x") })
        assertEquals("a=1%202&b=x", h.query)                       // o que é assinado é a string crua
        assertEquals("", Parse.invoke(j { put("query", JSONObject().put("a", "1")); remove("qs") }).query)   // objeto sem qs: ignorado
        assertEquals("a=1", Parse.invoke(j { put("query", "a=1") }).query)                                 // CLI de teste: string
    }
    @Test fun backend_fields_bundleHash_and_version_are_parsed() {
        val h = Parse.invoke(j { put("bundleHash", "abc123"); put("version", 4) }); assertEquals("abc123", h.bundleHash); assertEquals(4L, h.version)
        assertEquals("", Parse.invoke(j()).bundleHash)
    }
    @Test fun unknown_bundle_is_a_wire_code_and_deploy_canonical_is_stable() {
        assertEquals("unknown_bundle", ErrorCode.UNKNOWN_BUNDLE.wire)
        assertEquals("vagalun-fn-deploy-v2\nt1\nvagalun-market.localhost\n2\nh\nbodysha\n1700000000000", Canon.deployBundle("t1", "vagalun-market.localhost", 2, "h", "bodysha", 1700000000000))
    }

    // Vetores gerados pelo MÓDULO DO GATEWAY (sever/gateway/functionsSign.js, Node) com a chave do RFC 8032: se um byte do texto canônico
    // divergir entre gateway e nó, estes testes falham.
    @Test fun node_verifies_what_the_gateway_signs_invoke() {
        val body = "{\"n\":1}".toByteArray()
        val h = InvokeHeader("3f9a1c0d7b2e4a11", "vagalun-market.localhost", 0, "abcd1234abcd1234", "POST", "/api/register", "a=1%202&b=x", emptyMap(), 500, 1700000000000, PUB, "")
        val sig = "hWOwONjB/5SAsqv+4FTB92WTPk5mUmJ7DMzQcwlKGoYTtAjY1Pi4ZYv0fIhg4ivF72do8tuOe7f+mdtIvZlTDg=="
        assertTrue(Sig.verifyB58(PUB, Canon.invoke(h, Sig.sha(body)), sig))
        assertFalse("qs diferente", Sig.verifyB58(PUB, Canon.invoke(h.copy(query = "a=1"), Sig.sha(body)), sig))
        assertFalse("maxMs diferente", Sig.verifyB58(PUB, Canon.invoke(h.copy(maxMs = 5000), Sig.sha(body)), sig))
    }
    @Test fun node_verifies_what_the_gateway_signs_deploy() {
        val body = "{\"files\":{\"fn/main.lua\":\"eA==\"}}".toByteArray()
        assertEquals("a1bf3e1167db55d731fff4182edda9e392f2c0270a06cd36d9026ef05668845e", Sig.sha(body))
        val sig = "OBa/Sm+iVm97rm8JRA5YRQMs7i/S2U2HmPlZC9bJ6UVr4tGE6UbsSduqI5yunEk7vGVFmFZAkZpeMsCwerZhCA=="
        assertTrue(Sig.verifyB58(PUB, Canon.deployBundle("3f9a1c0d7b2e4a11", "vagalun-market.localhost", 2, "h-abc", Sig.sha(body), 1700000000000), sig))
        assertFalse("hash do pacote trocado", Sig.verifyB58(PUB, Canon.deployBundle("3f9a1c0d7b2e4a11", "vagalun-market.localhost", 2, "h-evil", Sig.sha(body), 1700000000000), sig))
    }

    // ---- FX: caminhos reservados /_fx/... ----
    @Test fun fx_legs_are_exact_paths() {
        assertTrue(Fx.isLeg("/_fx/resume")); assertTrue(Fx.isLeg("/_fx/hook")); assertTrue(Fx.isLeg("/_fx/done"))
        assertFalse(Fx.isLeg("/_fx/other")); assertFalse(Fx.isLeg("/api/_fx/resume")); assertFalse(Fx.isLeg("/_fx/resume/"))
    }
    @Test fun fx_guard_allows_normal_paths_and_valid_legs() {
        Fx.guard("GET", "/api/x"); Fx.guard("POST", "/api/checkout"); Fx.guard("POST", "/_fx/resume"); Fx.guard("POST", "/_fx/hook"); Fx.guard("POST", "/_fx/done")
    }
    @Test fun fx_guard_refuses_misuse() {
        for ((m, p) in listOf("GET" to "/_fx/resume", "POST" to "/_fx/unknown", "POST" to "/api/_fx/resume", "POST" to "/x/_fx", "POST" to "/_fx/resume/x")) {
            try { Fx.guard(m, p); fail("deveria recusar $m $p") } catch (e: ProtocolException) { assertEquals(ErrorCode.BAD_REQUEST, e.code) }
        }
    }
}
