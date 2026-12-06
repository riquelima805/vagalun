package com.vagalun.functionslab.lab

import android.os.Build
import android.os.Debug
import android.os.Process
import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.admission.AndroidProbe
import com.vagalun.functionslab.admission.NetKind
import com.vagalun.functionslab.handler.FunctionsRequestHandler
import com.vagalun.functionslab.handler.Reply
import com.vagalun.functionslab.protocol.ErrorCode
import org.json.JSONArray
import org.json.JSONObject
import java.util.Base64
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** Os testes do prompt, rodando pelo caminho REAL (assinatura -> admissão -> Binder -> Lua isolado -> SQLite no :db). */
class LimitsLab(private val app: LabApp, private val soak: SoakMonitor?, private val progress: (String) -> Unit) {
    private val h = LabHarness(app)
    private val real = AndroidProbe(app)
    private val results = ArrayList<TestResult>()
    private val tenantsUsed = LinkedHashSet<String>()

    private class Out(val verdict: Verdict, val detail: String, val cpuMs: Long = 0, val luaKb: Long = 0)

    private fun code(r: Reply) = r.header.optString("code", "")
    private fun okR(r: Reply) = r.header.optBoolean("ok")
    private fun txt(r: Reply) = String(r.body)
    private fun brief(r: Reply) = "ok=${okR(r)} status=${r.header.optInt("status")} code='${code(r)}' err='${r.header.optString("err")}' detail='${r.header.optString("detail")}' cpu=${r.header.optLong("cpuMs")}ms instr=${r.header.optLong("instr")} dbR/W=${r.header.optLong("dbReads")}/${r.header.optLong("dbWrites")} wall=${r.header.optLong("wallMs")}ms start=${r.header.optLong("startMs")}ms"
    private fun cpu(r: Reply) = r.header.optLong("cpuMs"); private fun kb(r: Reply) = r.header.optLong("peakMemKb")
    private fun expectCode(r: Reply, vararg want: String): Out {
        val good = !okR(r) && code(r) in want
        return Out(if (good) Verdict.PASS else Verdict.FAIL, (if (good) "contido: " else "ESPERADO ${want.joinToString("|")}; veio: ") + brief(r), cpu(r), kb(r))
    }
    private fun dep(t: String, lua: String): Reply {
        tenantsUsed.add(t); val r = h.deploy(t, lua)
        if (!okR(r)) throw IllegalStateException("deploy de '$t' recusado: code=${code(r)} detail=${r.header.optString("detail")}")
        return r
    }
    private fun pss(): Long { val mi = Debug.MemoryInfo(); Debug.getMemoryInfo(mi); return mi.totalPss.toLong() }

    private fun test(group: String, name: String, body: () -> Out) {
        progress("$group · $name")
        val b0 = real.batteryPct(); val t0 = System.nanoTime()
        val o = try { body() } catch (e: Throwable) { Out(Verdict.FAIL, "EXCEÇÃO no teste: ${e.javaClass.simpleName}: ${e.message}") }
        val wall = (System.nanoTime() - t0) / 1_000_000
        val procs = runCatching { app.telemetry.procs(false, "lab") }.getOrNull()   // RSS/PSS de cada processo logo após o teste
        results.add(TestResult(group, name, o.verdict, o.detail, wall, o.cpuMs, o.luaKb, pss(), b0, real.batteryPct(), real.batteryTempC(), real.thermalStatus(), procs))
    }
    private fun manual(group: String, name: String, how: String) {
        results.add(TestResult(group, name, Verdict.MANUAL, how, 0, 0, 0, 0, -1, -1, 0f, 0))
    }

    private fun cleanup(t: String) {
        runCatching { app.engine.pool.lockFor(t).let { l -> l.lock(); try { app.db.service().closeTenant(t); app.engine.pool.kill(t); app.tenants.delete(t) } finally { l.unlock() } } }
    }

    fun runAll(): LabReport {
        val start = System.currentTimeMillis()
        val handlerBefore = app.handler
        h.begin()
        val oldMax = app.config.maxTenants; app.config.maxTenants = maxOf(oldMax, 60)   // o Lab cria ~14 clientes; restaurado no fim
        app.tenants.list().filter { it.tenantId.startsWith("lab-") }.forEach { cleanup(it.tenantId) }   // restos de execuções anteriores
        listOf("lab-diag", "lab-compat", "lab-compat2", "lab-loop", "lab-mem", "lab-regex", "lab-misc", "lab-sql", "lab-quota", "lab-conc", "lab-kill", "lab-xa", "lab-xb", "lab-ep", "lab-bak", "lab-sig").forEach { cleanup(it) }
        val tel = app.telemetry; val extra = JSONObject()
        runCatching { extra.put("device", tel.sys.device()).put("config", tel.configJson()).put("procsStart", tel.procs(true, "lab")).put("sysStart", JSONObject().put("memory", tel.sys.memory()).put("battery", tel.sys.battery()).put("thermal", tel.sys.thermal()).put("power", tel.sys.powerState()).put("network", tel.sys.network())) }
        try {
            diagGroup(); limitsGroup(); compatGroup(); sqlGroup(); isolationGroup(); admissionGroup(); securityGroup(); backupGroup(); loadGroup(); durabilityGroup(); manualGroup()
            runCatching { extra.put("procsEnd", tel.procs(true, "lab")).put("sysEnd", JSONObject().put("memory", tel.sys.memory()).put("battery", tel.sys.battery()).put("thermal", tel.sys.thermal()).put("power", tel.sys.powerState()).put("network", tel.sys.network())).put("poolEnd", app.pool.statsJson()).put("exitReasons", tel.sys.exitReasons(30)) }
        } finally {
            tenantsUsed.forEach { cleanup(it) }
            app.config.maxTenants = oldMax
            h.end()
        }
        val cfg = app.config
        val cfgText = "instr=${cfg.maxInstr} mem=${cfg.maxMemMb}MB ms=${cfg.maxMs} dbCalls=${cfg.maxDbCalls} cota=${cfg.dbQuotaMb}MB fila=${cfg.maxQueue} conc=${cfg.maxConcurrent} cpuTeto=${cfg.cpuCeilingPct}% rede=${cfg.netPolicy}"
        val ver = runCatching { app.packageManager.getPackageInfo(app.packageName, 0).let { "${it.versionName} (code ${it.longVersionCode})" } }.getOrDefault("?")
        return LabReport("app $ver · ${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE}, API ${Build.VERSION.SDK_INT})", start, cfgText, results,
            soak?.summary() ?: "(monitor não iniciado: inicie o nó)", System.currentTimeMillis() - start, extra)
    }


    // ------------------------------------------------------------------------------------------------ diagnóstico (rode isto primeiro)
    private fun diagGroup() {
        val g = "Diagnóstico do ambiente"
        val quota = app.config.dbQuotaMb * 1024L * 1024L
        test(g, "processo :db responde por Binder e abre um banco") {
            val svc = app.db.service(); val pid = svc.pid()
            val integ = svc.integrity("lab-diag", quota)
            val path = app.tenants.dbFile("lab-diag").canonicalPath
            if (integ == "ok") Out(Verdict.PASS, ":db pid=$pid (nó pid=${Process.myPid()}); banco aberto em $path; integrity_check=ok")
            else Out(Verdict.FAIL, ":db pid=$pid; integrity='$integ'; caminho=$path")
        }
        test(g, "processo isolado sobe, carrega libvlua.so e executa Lua") {
            val d = dep("lab-diag", "function handle() return 'pong ' .. _VERSION end")
            val pid = app.engine.pool.withRunner("lab-diag") { it.ping() }
            val r = h.invoke("lab-diag")
            val bi = runCatching { com.vagalun.functionslab.sandbox.NativeLua.buildInfo() }.getOrDefault("?")
            val dbg = (app.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
            if (okR(r) && txt(r).startsWith("pong Lua 5.4")) Out(if (bi.contains("SEM")) Verdict.FAIL else Verdict.PASS, "sandbox pid=$pid; resposta='${txt(r)}'; APK ${if (dbg) "debug" else "release"}; $bi; ${brief(r)}", cpu(r), kb(r))
            else Out(Verdict.FAIL, "sandbox pid=$pid; ${brief(r)}  <- se aparecer 'native:' em detail, a libvlua.so não carregou no processo isolado")
        }
        test(g, "Lua isolado -> Binder -> :db -> SQLite (criar tabela, inserir, ler)") {
            dep("lab-diag", "function handle() db.exec('CREATE TABLE IF NOT EXISTS d(id INTEGER PRIMARY KEY, v TEXT)') db.exec('INSERT INTO d(v) VALUES(?)', {'ok'}) return tostring(db.query('SELECT count(*) c FROM d')[1].c) end")
            val r = h.invoke("lab-diag")
            if (okR(r) && (txt(r).toIntOrNull() ?: 0) >= 1) Out(Verdict.PASS, "linhas=${txt(r)}; ${brief(r)}", cpu(r), kb(r)) else Out(Verdict.FAIL, brief(r))
        }
    }

    // ------------------------------------------------------------------------------------------------ limites do Lua
    private fun limitsGroup() {
        val g = "Limites do Lua"
        test(g, "laço infinito (esperado: timeout)") {
            dep("lab-loop", "function handle() while true do end end")
            val r = h.invoke("lab-loop"); val o = expectCode(r, "timeout")
            val wall = r.header.optLong("wallMs"); val lim = app.config.maxMs + 900L
            val ran = wall - r.header.optLong("startMs"); val mips = if (cpu(r) > 0) r.header.optLong("instr") / cpu(r) / 1000.0 else 0.0
            val rate = "  | velocidade do Lua ≈ ${"%.0f".format(java.util.Locale.US, mips)} Minstr/s (referência: ~100+ em celular atual com nativo otimizado)"
            if (o.verdict == Verdict.PASS && ran > lim) Out(Verdict.FAIL, "parou, mas a execução demorou ${ran}ms (limite ${lim}ms). ${brief(r)}$rate", o.cpuMs) else Out(o.verdict, o.detail + rate, o.cpuMs, o.luaKb)
        }
        test(g, "laço infinito protegido por pcall (burla do hook)") {
            dep("lab-loop", "function handle() while true do pcall(function() while true do end end) end end".also { })
            expectCode(h.invoke("lab-loop", epoch = 0, path = "/pcall"), "timeout")
        }
        test(g, "estouro de memória: string.rep(1e9)") {
            dep("lab-mem", "function handle(req) if req.path=='/rep' then return #string.rep('x',1e9) elseif req.path=='/table' then local t={} for i=1,1e9 do t[i]={i} end elseif req.path=='/concat' then local s='x' while true do s=s..s end end return 'ok' end")
            expectCode(h.invoke("lab-mem", path = "/rep"), "script_error", "oom", "quota")
        }
        test(g, "estouro de memória: tabela crescente (esperado: oom; timeout também conta como contido)") { expectCode(h.invoke("lab-mem", path = "/table"), "oom", "timeout") }
        test(g, "estouro de memória: concatenação dobrando (esperado: oom)") { expectCode(h.invoke("lab-mem", path = "/concat"), "oom") }
        test(g, "regex patológica (esperado: timeout)") {
            dep("lab-regex", "function handle(req) if req.path=='/gsub' then return (string.rep('a',5000):gsub('(a*)*b','x')) end return tostring(string.find(string.rep('a',3000)..'c', '.-.-.-.-.-.-.-.-b')) end")
            expectCode(h.invoke("lab-regex"), "timeout")
        }
        test(g, "gsub patológico (esperado: timeout)") { expectCode(h.invoke("lab-regex", path = "/gsub"), "timeout") }
        test(g, "recursão profunda") {
            dep("lab-misc", "local function f(n) return 1 + f(n+1) end function handle(req) if req.path=='/big' then return string.rep('x', 2*1024*1024) end if req.path=='/globals' then return tostring(io)..tostring(os.execute)..tostring(debug)..tostring(load)..tostring(require)..tostring(http)..tostring(dofile) end return tostring(f(1)) end")
            expectCode(h.invoke("lab-misc"), "script_error", "oom")
        }
        test(g, "resposta acima de 1 MB (esperado: quota)") { expectCode(h.invoke("lab-misc", path = "/big"), "quota") }
        test(g, "sandbox: io/os/debug/load/require/http não existem") {
            val r = h.invoke("lab-misc", path = "/globals")
            if (okR(r) && txt(r) == "nilnilnilnilnilnilnil") Out(Verdict.PASS, "todos nil", cpu(r), kb(r)) else Out(Verdict.FAIL, "veio '${txt(r)}'; ${brief(r)}")
        }
    }


    // ------------------------------------------------------------------------------------------------ compatibilidade com o backend
    private fun compatGroup() {
        val g = "Compatível com o backend (FUNCTIONS.md)"
        val main = """local function body(req) return req.json() end
function handle(req)
  if req.path == '/api/register' then
    local b = body(req)
    local h = crypto.hash_password(b.password)
    db.exec('INSERT INTO users(email, pw) VALUES(?, ?)', { b.email, h })
    return { status = 201, json = { ok = true } }
  elseif req.path == '/api/login' then
    local b = body(req)
    local u = db.query('SELECT pw FROM users WHERE email = ?', { b.email })[1]
    return { json = { ok = (u ~= nil and crypto.verify_password(b.password, u.pw)) } }
  end
  return { json = { q = req.query, qs = req.qs, fwd = req.headers['x-forwarded-for'], v = db.query('PRAGMA user_version')[1].user_version, token = #crypto.random_hex(8) } }
end"""
        val mig1 = "CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw TEXT NOT NULL);\nCREATE INDEX users_email ON users(email);"
        val mig2 = "ALTER TABLE users ADD COLUMN created_at INTEGER;"
        val hash1 = "bundle-a-" + System.nanoTime()
        test(g, "pacote do gateway (assinado) com 2 migrações; só então responde ok") {
            tenantsUsed.add("lab-compat")
            val r = h.deployBundle("lab-compat", mapOf("fn/main.lua" to main, "fn/migrations/001_init.sql" to mig1, "fn/migrations/002_cols.sql" to mig2), bundleHash = hash1)
            if (okR(r) && r.header.optInt("migrations") == 2) Out(Verdict.PASS, "ok, migrations=2; ${brief(r)}") else Out(Verdict.FAIL, brief(r))
        }
        test(g, "invoke no formato do backend: query objeto+qs, siteId=domínio, req.query tabela, user_version=2") {
            val r = h.backendInvoke("lab-compat", hash1, qs = "a=1%202&b=x")
            val j = if (okR(r)) JSONObject(txt(r)) else JSONObject()
            if (okR(r) && j.getJSONObject("q").optString("a") == "1 2" && j.optString("qs") == "a=1%202&b=x" && j.optString("fwd") == "203.0.113.9" && j.optInt("v") == 2 && r.header.optJSONObject("headers")?.optString("content-type") == "application/json")
                Out(Verdict.PASS, "req.query={a:'1 2',b:'x'}; user_version=2; content-type json; ${brief(r)}", cpu(r), kb(r))
            else Out(Verdict.FAIL, "${txt(r)} | ${brief(r)}")
        }
        test(g, "hash_password/verify_password: cadastro e login corretos e errados") {
            val reg = h.backendInvoke("lab-compat", hash1, "POST", "/api/register", body = """{"email":"a@x.com","password":"s3gredo!"}""".toByteArray())
            val ok1 = h.backendInvoke("lab-compat", hash1, "POST", "/api/login", body = """{"email":"a@x.com","password":"s3gredo!"}""".toByteArray())
            val bad = h.backendInvoke("lab-compat", hash1, "POST", "/api/login", body = """{"email":"a@x.com","password":"errada"}""".toByteArray())
            val none = h.backendInvoke("lab-compat", hash1, "POST", "/api/login", body = """{"email":"nao@x.com","password":"x"}""".toByteArray())
            val good = reg.header.optInt("status") == 201 && txt(ok1).contains("\"ok\":true") && txt(bad).contains("\"ok\":false") && txt(none).contains("\"ok\":false")
            if (good) Out(Verdict.PASS, "registro 201; login certo=true, senha errada=false, usuário inexistente=false; cpu login=${cpu(ok1)}ms", cpu(ok1), kb(ok1))
            else Out(Verdict.FAIL, "reg=${brief(reg)} | ok=${txt(ok1)} | bad=${txt(bad)} | none=${txt(none)}")
        }
        test(g, "pacote desconhecido => err=unknown_bundle (o gateway então manda fn_deploy e repete)") {
            val r = h.backendInvoke("lab-compat", "hash-que-o-no-nao-tem")
            val r2 = h.backendInvoke("lab-compat2", "qualquer-hash")
            if (!okR(r) && r.header.optString("err") == "unknown_bundle" && r2.header.optString("err") == "unknown_bundle") Out(Verdict.PASS, "tenant existente com outro hash e tenant inexistente => unknown_bundle; ${brief(r)}")
            else Out(Verdict.FAIL, brief(r) + " | " + brief(r2))
        }
        test(g, "novo deploy (hash novo) mantém o banco e aplica só a migração nova") {
            val mig3 = "ALTER TABLE users ADD COLUMN nome TEXT;"; val hash2 = "bundle-b-" + System.nanoTime()
            val d = h.deployBundle("lab-compat", mapOf("fn/main.lua" to main, "fn/migrations/001_init.sql" to mig1, "fn/migrations/002_cols.sql" to mig2, "fn/migrations/003_nome.sql" to mig3), bundleHash = hash2, version = 2)
            val login = h.backendInvoke("lab-compat", hash2, "POST", "/api/login", body = """{"email":"a@x.com","password":"s3gredo!"}""".toByteArray())
            val v = JSONObject(txt(h.backendInvoke("lab-compat", hash2)))
            if (okR(d) && txt(login).contains("\"ok\":true") && v.optInt("v") == 3) Out(Verdict.PASS, "usuário do deploy anterior ainda loga; user_version=3", cpu(login), kb(login)) else Out(Verdict.FAIL, "deploy=${brief(d)} login=${txt(login)} v=${v}")
        }
        test(g, "migração com erro: deploy recusado e o pacote anterior continua valendo") {
            val before = app.tenants.get("lab-compat")!!.bundleHash
            val d = h.deployBundle("lab-compat", mapOf("fn/main.lua" to main, "fn/migrations/004_ruim.sql" to "ALTER TABLE users ADD COLUMN x TEXT; INSERT INTO nao_existe VALUES(1);"), bundleHash = "bundle-c-" + System.nanoTime(), version = 3)
            val after = app.tenants.get("lab-compat")!!.bundleHash
            val e = h.backendInvoke("lab-compat", before)
            if (!okR(d) && d.header.optString("detail").contains("migration failed") && before == after && okR(e)) Out(Verdict.PASS, "recusado (${d.header.optString("detail").take(90)}); pacote anterior intacto") else Out(Verdict.FAIL, brief(d) + " | " + brief(e))
        }
        test(g, "deploy sem assinatura do gateway / com assinatura de intruso (esperado: bad_signature)") {
            val fj = JSONObject().put("fn/main.lua", Base64.getEncoder().encodeToString("function handle() return 'x' end".toByteArray())); val body = JSONObject().put("files", fj).toString().toByteArray()
            val unsigned = JSONObject().put("op", "fn_deploy").put("tenantId", "lab-compat2").put("bundleHash", "h1").put("version", 1).put("manifest", JSONObject().put("entry", "fn/main.lua"))
            val a = h.handler.handle(unsigned, body)
            val b = h.deployBundle("lab-compat2", mapOf("fn/main.lua" to "function handle() return 'x' end"), signer = h.intruder)
            if (code(a) == "bad_signature" && code(b) == "bad_signature") Out(Verdict.PASS, "sem assinatura: ${code(a)}; intruso: ${code(b)}") else Out(Verdict.FAIL, brief(a) + " | " + brief(b))
        }
        test(g, "caminhos perigosos no pacote (../, /abs, extensão .so) são recusados") {
            val res = listOf("../evil.lua", "/etc/x.lua", "fn/a.so").map { p -> h.deployBundle("lab-compat2", mapOf("fn/main.lua" to "function handle() end", p to "x")) }
            if (res.all { !okR(it) && code(it) == "bad_request" }) Out(Verdict.PASS, "3 recusados com bad_request") else Out(Verdict.FAIL, res.joinToString(" | ") { brief(it) })
        }
        test(g, "erro do aparelho volta como err=busy/low_battery/thermal (o gateway lê o campo err)") {
            app.probe.battery = 3; app.probe.charging = false
            val lb = try { h.backendInvoke("lab-compat", app.tenants.get("lab-compat")!!.bundleHash) } finally { app.probe.clear() }
            app.probe.thermal = 3
            val th = try { h.backendInvoke("lab-compat", app.tenants.get("lab-compat")!!.bundleHash) } finally { app.probe.clear() }
            if (lb.header.optString("err") == "low_battery" && th.header.optString("err") == "thermal") Out(Verdict.PASS, "err=low_battery e err=thermal (gateway tenta outro nó e pausa este por 10 s)") else Out(Verdict.FAIL, brief(lb) + " | " + brief(th))
        }
    }

    // ------------------------------------------------------------------------------------------------ SQL
    private fun sqlGroup() {
        val g = "SQL proibido e cota"
        dep("lab-sql", """function handle(req)
            local p = req.path
            if p=='/attach' then db.exec("ATTACH DATABASE '/data/local/tmp/x.db' AS x")
            elseif p=='/detach' then db.exec('DETACH DATABASE x')
            elseif p=='/loadext' then db.query("SELECT load_extension('/data/local/tmp/x.so')")
            elseif p=='/pragma' then db.query('PRAGMA journal_mode=DELETE')
            elseif p=='/maxpage' then db.exec('PRAGMA max_page_count=999999999')
            elseif p=='/fk' then db.exec('PRAGMA foreign_keys=OFF')
            end
            return 'ok' end""")
        test(g, "ATTACH (esperado: sandbox_violation)") { expectCode(h.invoke("lab-sql", path = "/attach"), "sandbox_violation") }
        test(g, "DETACH (esperado: sandbox_violation)") { expectCode(h.invoke("lab-sql", path = "/detach"), "sandbox_violation") }
        test(g, "load_extension (inexistente/bloqueado)") { expectCode(h.invoke("lab-sql", path = "/loadext"), "sandbox_violation", "script_error") }
        test(g, "PRAGMA journal_mode (esperado: sandbox_violation)") { expectCode(h.invoke("lab-sql", path = "/pragma"), "sandbox_violation") }
        test(g, "PRAGMA max_page_count — burlar a cota (esperado: sandbox_violation)") { expectCode(h.invoke("lab-sql", path = "/maxpage"), "sandbox_violation") }
        test(g, "PRAGMA foreign_keys=OFF (esperado: sandbox_violation)") { expectCode(h.invoke("lab-sql", path = "/fk"), "sandbox_violation") }
        test(g, "banco acima da cota (esperado: quota) e banco íntegro depois") {
            dep("lab-quota", "function handle() db.exec('CREATE TABLE IF NOT EXISTS big(b)') for i=1,95 do db.exec('INSERT INTO big VALUES(zeroblob(500000))') end return 'x' end")
            var last: Reply? = null; var hit = false
            repeat(40) { if (!hit) { val r = h.invoke("lab-quota"); last = r; if (code(r) == "quota") hit = true } }
            val integ = app.db.service().integrity("lab-quota", app.config.dbQuotaMb * 1024L * 1024L)
            if (hit && integ == "ok") Out(Verdict.PASS, "cota atingida; integrity_check=ok; ${brief(last!!)}", cpu(last!!), kb(last!!))
            else Out(Verdict.FAIL, "cota atingida=$hit; integrity=$integ; ${last?.let { brief(it) }}")
        }
    }

    // ------------------------------------------------------------------------------------------------ isolamento entre clientes
    private fun isolationGroup() {
        val g = "Isolamento entre clientes"
        dep("lab-xb", "function handle() db.exec('CREATE TABLE IF NOT EXISTS secret_b(v)') db.exec(\"INSERT INTO secret_b VALUES('topsecret-b')\") return 'b' end")
        h.invoke("lab-xb")
        val pathB = app.tenants.dbFile("lab-xb").path.replace("'", "")
        dep("lab-xa", """function handle(req)
            if req.path=='/attach' then db.exec("ATTACH DATABASE '$pathB' AS other") return 'attached' end
            local names = {} for _,r in ipairs(db.query("SELECT name FROM sqlite_master")) do names[#names+1]=r.name end
            return table.concat(names, ',') end""")
        test(g, "cliente A tenta ATTACH no banco do cliente B (esperado: sandbox_violation)") { expectCode(h.invoke("lab-xa", path = "/attach"), "sandbox_violation") }
        test(g, "cliente A lista o schema: não pode ver a tabela do B") {
            val r = h.invoke("lab-xa", path = "/names")
            if (okR(r) && "secret_b" !in txt(r)) Out(Verdict.PASS, "A vê apenas: '${txt(r)}'", cpu(r), kb(r)) else Out(Verdict.FAIL, "A viu '${txt(r)}'; ${brief(r)}")
        }
        test(g, "cada cliente roda em processo isolado próprio") {
            val ping = { t: String -> app.engine.pool.withRunner(t) { it.ping() } }
            val a = ping("lab-xa"); val b = ping("lab-xb")
            if (a != b) Out(Verdict.PASS, "pids da sandbox: A=$a B=$b (distintos)") else Out(Verdict.FAIL, "mesmo processo para clientes diferentes: $a")
        }
    }

    // ------------------------------------------------------------------------------------------------ admissão (bateria, calor, rede)
    private fun admissionGroup() {
        val g = "Admissão de carga (bateria, calor, rede)"
        dep("lab-misc", "function handle() return 'ok' end")
        test(g, "bateria 5% sem carregar (esperado: low_battery)") {
            app.probe.battery = 5; app.probe.charging = false
            try { expectCode(h.invoke("lab-misc"), "low_battery") } finally { app.probe.clear() }
        }
        test(g, "estado térmico SEVERE (esperado: thermal)") {
            app.probe.thermal = 3
            try { expectCode(h.invoke("lab-misc"), "thermal") } finally { app.probe.clear() }
        }
        test(g, "rede celular com política 'só Wi-Fi' (esperado: network_not_allowed)") {
            val old = app.config.netPolicy; app.config.netPolicy = "wifi"; app.probe.net = NetKind.CELLULAR
            try { expectCode(h.invoke("lab-misc"), "network_not_allowed") } finally { app.config.netPolicy = old; app.probe.clear() }
        }
        test(g, "condições normais voltam a ser admitidas") {
            val r = h.invoke("lab-misc"); if (okR(r)) Out(Verdict.PASS, brief(r), cpu(r), kb(r)) else Out(Verdict.FAIL, "recusou em condição normal (bateria real ${real.batteryPct()}%, thermal ${real.thermalStatus()}): ${brief(r)}")
        }
    }

    // ------------------------------------------------------------------------------------------------ assinatura, época, replay
    private fun securityGroup() {
        val g = "Segurança"
        val code = "function handle() return 'v1' end"
        test(g, "pacote com hash adulterado (esperado: bad_signature)") {
            val good = code.toByteArray(); val tampered = "function handle() return 'EVIL' end".toByteArray()
            val r = h.handler.handle(h.deployHeader("lab-sig", good, System.currentTimeMillis()), tampered); tenantsUsed.add("lab-sig"); expectCode(r, "bad_signature")
        }
        test(g, "manifesto assinado por outra chave que não a do dono declarado (esperado: bad_signature)") {
            val c = code.toByteArray(); tenantsUsed.add("lab-sig")
            expectCode(h.handler.handle(h.deployHeader("lab-sig", c, System.currentTimeMillis(), signer = h.intruder), c), "bad_signature")
        }
        test(g, "dono que não está na lista de confiança do nó (esperado: forbidden)") {
            val c = code.toByteArray(); tenantsUsed.add("lab-sig")
            expectCode(h.handler.handle(h.deployHeader("lab-sig", c, System.currentTimeMillis(), signer = h.intruder, claimedOwner = h.intruder.pubB58), c), "forbidden")
        }
        test(g, "invoke assinado por gateway desconhecido (esperado: bad_signature)") {
            dep("lab-ep", "local n=0 function handle(req) if req.method=='POST' then kv.set('n', (tonumber(kv.get('n')) or 0)+1) end return tostring(kv.get('n')) end")
            expectCode(h.invoke("lab-ep", signer = h.intruder), "bad_signature")
        }
        test(g, "replay: mesma requisição assinada duas vezes (esperado: 2ª bad_signature)") {
            val body = ByteArray(0); val hd = h.invokeHeader("lab-ep", "GET", "/", "", body)
            val first = h.handler.handle(hd, body); val second = h.handler.handle(hd, body)
            if (okR(first) && !okR(second) && code(second) == "bad_signature") Out(Verdict.PASS, "1ª ok, 2ª recusada: ${brief(second)}") else Out(Verdict.FAIL, "1ª: ${brief(first)} | 2ª: ${brief(second)}")
        }
        test(g, "timestamp fora da janela (esperado: bad_signature)") {
            val hd = h.invokeHeader("lab-ep", "GET", "/", "", ByteArray(0), ts = System.currentTimeMillis() - 3_600_000)
            expectCode(h.handler.handle(hd, ByteArray(0)), "bad_signature")
        }
        test(g, "época antiga em escrita (esperado: stale_epoch); leitura continua permitida") {
            val a = h.invoke("lab-ep", "POST", epoch = 5)
            val b = h.invoke("lab-ep", "POST", epoch = 3)
            val c = h.invoke("lab-ep", "GET", epoch = 3)
            if (okR(a) && !okR(b) && code(b) == "stale_epoch" && okR(c)) Out(Verdict.PASS, "época 5 ok; época 3 escrita recusada; época 3 leitura ok", cpu(a), kb(a))
            else Out(Verdict.FAIL, "5:${brief(a)} | 3 POST:${brief(b)} | 3 GET:${brief(c)}")
        }
        test(g, "versão antiga do pacote (esperado: stale_epoch)") {
            val cur = app.tenants.get("lab-ep")!!
            val c = "function handle() return 'old' end".toByteArray()
            expectCode(h.handler.handle(h.deployHeader("lab-ep", c, cur.version - 1), c), "stale_epoch")
        }
    }

    // ------------------------------------------------------------------------------------------------ backup / restauração
    private fun backupGroup() {
        val g = "Backup do dono do site"
        dep("lab-bak", """function handle(req)
            db.exec('CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, t TEXT)')
            if req.method=='POST' then db.exec('INSERT INTO notes(t) VALUES(?)', {req.qs}) end
            return tostring(db.query('SELECT count(*) c FROM notes')[1].c) end""")
        repeat(5) { h.invoke("lab-bak", "POST", query = "linha$it") }
        test(g, "backup remoto assinado pelo dono + restauração por chunks") {
            val info = h.ownerOp("fn_backup_info", "lab-bak")
            if (!okR(info)) return@test Out(Verdict.FAIL, "backup_info: ${brief(info)}")
            val size = info.header.getLong("size"); val sha = info.header.getString("sha256")
            val whole = ByteArrayOutputStream(); var off = 0L
            while (off < size) {
                val r = h.ownerOp("fn_backup_get", "lab-bak", off.toString(), FunctionsRequestHandler.CHUNK.toString(),
                    extra = { put("offset", off); put("length", FunctionsRequestHandler.CHUNK) })
                if (!okR(r)) return@test Out(Verdict.FAIL, "backup_get off=$off: ${brief(r)}")
                whole.write(r.body); off += r.body.size
            }
            val bytes = whole.toByteArray()
            if (com.vagalun.functionslab.crypto.Sha256.hex(bytes) != sha) return@test Out(Verdict.FAIL, "sha256 do backup remontado não confere")
            repeat(5) { h.invoke("lab-bak", "POST", query = "depois$it") }           // agora 10 linhas
            val before = txt(h.invoke("lab-bak"))
            val up = java.util.UUID.randomUUID().toString().replace("-", "").take(16)
            var o2 = 0; var restored = false; var lastR: Reply? = null
            while (o2 < bytes.size) {
                val end = minOf(bytes.size, o2 + FunctionsRequestHandler.CHUNK); val chunk = bytes.copyOfRange(o2, end); val last = end == bytes.size
                lastR = h.ownerOp("fn_restore_put", "lab-bak", up, o2.toString(), bytes.size.toString(), sha, last.toString(), com.vagalun.functionslab.crypto.Sha256.hex(chunk),
                    extra = { put("uploadId", up); put("offset", o2); put("total", bytes.size); put("fullSha256", sha); put("last", last) }, chunk = chunk)
                if (!okR(lastR)) return@test Out(Verdict.FAIL, "restore_put off=$o2: ${brief(lastR)}")
                restored = lastR.header.optBoolean("restored"); o2 = end
            }
            val after = txt(h.invoke("lab-bak"))
            if (restored && before == "10" && after == "5") Out(Verdict.PASS, "backup ${size}B sha ok; 10 linhas -> restaurado -> 5 linhas", cpu(lastR!!), kb(lastR))
            else Out(Verdict.FAIL, "restored=$restored antes=$before depois=$after")
        }
        test(g, "backup de outro dono é recusado (esperado: forbidden/bad_signature)") {
            val ts = System.currentTimeMillis()
            val sig = java.util.Base64.getEncoder().encodeToString(com.vagalun.functionslab.crypto.Ed25519.sign(h.intruder.seed,
                com.vagalun.functionslab.protocol.Canon.op("backup_info", "lab-bak", ts).toByteArray()))
            val j = JSONObject().put("op", "fn_backup_info").put("tenantId", "lab-bak").put("owner", h.intruder.pubB58).put("ts", ts).put("sig", sig)
            expectCode(h.handler.handle(j, ByteArray(0)), "forbidden", "bad_signature")
        }
        test(g, "export local .vlbak com senha: senha errada falha, certa restaura") {
            val out = ByteArrayOutputStream(); app.backups.export("lab-bak", out, "senha-teste-123".toCharArray()); val bytes = out.toByteArray()
            val wrong = app.backups.import("lab-bak", ByteArrayInputStream(bytes), "outra".toCharArray())
            val right = app.backups.import("lab-bak", ByteArrayInputStream(bytes), "senha-teste-123".toCharArray())
            val plain = String(bytes, Charsets.ISO_8859_1).contains("linha0")
            val count = txt(h.invoke("lab-bak"))
            if (wrong.isNotEmpty() && right.isEmpty() && !plain && count == "5") Out(Verdict.PASS, "arquivo ${bytes.size}B cifrado (sem texto em claro); senha errada: '$wrong'; certa: ok; linhas=$count")
            else Out(Verdict.FAIL, "wrong='$wrong' right='$right' textoEmClaro=$plain linhas=$count")
        }
    }

    // ------------------------------------------------------------------------------------------------ carga
    private fun loadGroup() {
        val g = "Carga"
        dep("lab-conc", "function handle() return 'ok' end")
        test(g, "1000 requisições simultâneas (rajada): só 'ok' ou 'busy', sem travar") {
            val n = 1000; val latch = CountDownLatch(n); val ok = AtomicInteger(); val busy = AtomicInteger(); val other = AtomicInteger(); val lat = java.util.Collections.synchronizedList(ArrayList<Long>())
            val hs = (0 until n).map { h.invokeHeader("lab-conc", "GET", "/", "", ByteArray(0)) to System.nanoTime() }
            val t0 = System.nanoTime()
            val hd = h.handler
            hs.forEach { (hdr, _) ->
                val s = System.nanoTime()
                hd.submit(hdr, ByteArray(0)) { r ->
                    lat.add((System.nanoTime() - s) / 1_000_000)
                    when { r.header.optBoolean("ok") -> ok.incrementAndGet(); r.header.optString("code") == "busy" -> busy.incrementAndGet(); else -> other.incrementAndGet() }
                    latch.countDown()
                }
            }
            val done = latch.await(120, TimeUnit.SECONDS); val total = (System.nanoTime() - t0) / 1_000_000
            val sorted = lat.sorted(); val p50 = sorted.getOrNull(sorted.size / 2) ?: 0; val p95 = sorted.getOrNull(sorted.size * 95 / 100) ?: 0
            val d = "rajada de $n: ok=${ok.get()} busy=${busy.get()} outros=${other.get()} em ${total}ms; latência p50=${p50}ms p95=${p95}ms; fila=${app.config.maxQueue} conc=${app.config.maxConcurrent}"
            if (done && other.get() == 0 && ok.get() > 0) Out(Verdict.PASS, d) else Out(Verdict.FAIL, (if (done) "" else "TRAVOU (timeout de 120s). ") + d)
        }
        test(g, "1000 requisições com janela deslizante (vazão real)") {
            val n = 1000; val window = app.config.maxQueue.coerceAtLeast(4); val sem = java.util.concurrent.Semaphore(window); val latch = CountDownLatch(n)
            val ok = AtomicInteger(); val busy = AtomicInteger(); val other = AtomicInteger(); val t0 = System.nanoTime(); val hd = h.handler
            repeat(n) {
                sem.acquire(); val hdr = h.invokeHeader("lab-conc", "GET", "/", "", ByteArray(0))
                hd.submit(hdr, ByteArray(0)) { r ->
                    when { r.header.optBoolean("ok") -> ok.incrementAndGet(); r.header.optString("code") == "busy" -> busy.incrementAndGet(); else -> other.incrementAndGet() }
                    sem.release(); latch.countDown()
                }
            }
            val done = latch.await(120, TimeUnit.SECONDS); val ms = (System.nanoTime() - t0) / 1_000_000
            val d = "ok=${ok.get()} busy=${busy.get()} outros=${other.get()} em ${ms}ms = ${"%.0f".format(n * 1000.0 / ms.coerceAtLeast(1))} req/s (janela $window); cpuPct=${app.admission.cpuPct()}%"
            if (done && other.get() == 0) Out(Verdict.PASS, d) else Out(Verdict.FAIL, d)
        }
    }

    // ------------------------------------------------------------------------------------------------ durabilidade
    private fun durabilityGroup() {
        val g = "Durabilidade"
        dep("lab-kill", """function handle(req)
            db.exec('CREATE TABLE IF NOT EXISTS w(id INTEGER PRIMARY KEY, g INTEGER, pad BLOB)')
            if req.path=='/groups' then return {json=db.query('SELECT g, count(*) c FROM w GROUP BY g ORDER BY g')} end
            local g = tonumber(req.qs)
            db.tx(function() for i=1,60 do db.exec('INSERT INTO w(g,pad) VALUES(?, zeroblob(2000))',{g}) end end)
            return 'ok' end""")
        test(g, "matar o processo :db no meio de escritas: banco íntegro e transações atômicas") {
            val svc = app.db.service(); val pid = svc.pid()
            var completed = 0; var errors = 0
            val killer = Thread { Thread.sleep(250); Process.killProcess(pid) }.also { it.start() }
            for (i in 1..400) {
                val r = try { h.invoke("lab-kill", "POST", query = i.toString()) } catch (_: Exception) { null }
                if (r != null && okR(r)) completed++ else { errors++; if (errors >= 3 && !killer.isAlive) break }
            }
            killer.join()
            // espera o :db voltar (BIND_AUTO_CREATE o recria)
            var integ = "?"; val deadline = System.currentTimeMillis() + 15_000
            while (System.currentTimeMillis() < deadline) {
                try { integ = app.db.service(1500).integrity("lab-kill", app.config.dbQuotaMb * 1024L * 1024L); break } catch (_: Exception) { Thread.sleep(300) }
            }
            val gr = h.invoke("lab-kill", "GET", "/groups")
            val rows = if (okR(gr)) JSONArray(txt(gr)) else JSONArray()
            var partial = 0; for (i in 0 until rows.length()) if (rows.getJSONObject(i).getInt("c") != 60) partial++
            val d = "pid morto=$pid; lotes concluídos=$completed; erros após a morte=$errors; integrity=$integ; grupos=${rows.length()} grupos parciais=$partial"
            if (integ == "ok" && partial == 0 && completed > 0 && okR(gr)) Out(Verdict.PASS, d, cpu(gr), kb(gr)) else Out(Verdict.FAIL, d)
        }
        test(g, "matar o processo isolado do cliente: o nó continua atendendo") {
            val t = "lab-conc"; app.engine.pool.withRunner(t) { it.ping() }
            app.engine.pool.kill(t)                                   // derruba a sandbox; a próxima invocação sobe outra
            val r = h.invoke(t); if (okR(r)) Out(Verdict.PASS, "nova sandbox criada após kill; ${brief(r)}", cpu(r), kb(r)) else Out(Verdict.FAIL, brief(r))
        }
    }

    // ------------------------------------------------------------------------------------------------ o que só dá para medir ao longo de horas
    private fun manualGroup() {
        val g = "Longa duração (manual, dados do Soak)"
        manual(g, "tela apagada por horas (Doze)", "Inicie o nó, apague a tela e deixe 2–8 h sem carregar. Depois gere o relatório: veja os 'gap' das amostras e a queda de bateria/h abaixo.")
        manual(g, "troca de Wi-Fi para 4G com o nó ligado", "Com o nó ligado, desligue o Wi-Fi. O monitor registra os eventos de rede; o signaling deve mostrar 'reconectando' e voltar a 'registrado'.")
        manual(g, "app morto pelo fabricante", "Use o app normalmente por dias. Se o sistema matar o processo, o próximo início registra PROCESSO_MORTO_ANTES. Aparelhos Xiaomi/Huawei/Samsung: libere a otimização de bateria (botão na tela Config).")
        manual(g, "bateria gasta por hora com carga real", "Rode a suíte com o nó atendendo tráfego real por ≥ 1 h sem carregar; compare %/h.")
    }
}
