package com.vagalun.functionslab.ipc;
import com.vagalun.functionslab.ipc.IDbSession;

interface IDbService {
    int pid();
    /** Medição do PRÓPRIO processo :db (RSS, PSS, pico, threads, CPU) em JSON. */
    String procInfo();
    IDbSession openSession(String tenantId, long quotaBytes, int maxMs, int maxCalls, int maxRows, int maxResultBytes);
    /** "" = ok; senão a mensagem de erro. Snapshot consistente (API de backup online do SQLite). */
    String backup(String tenantId, String destPath, long quotaBytes);
    String integrity(String tenantId, long quotaBytes);
    String verifyFile(String path);
    void closeTenant(String tenantId);
    long sizeBytes(String tenantId, long quotaBytes);
    /** Aplica migrações em ordem de versão (tudo-ou-nada por arquivo). "" = ok; senão "<arquivo>: <erro>". */
    String migrate(String tenantId, long quotaBytes, in String[] names, in String[] sqls);
}
