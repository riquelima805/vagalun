package com.vagalun.functionslab.ipc;
import com.vagalun.functionslab.ipc.IDbSession;
import android.os.ParcelFileDescriptor;

interface IRunner {
    int ping();

    /** Medição do PRÓPRIO processo (RSS, PSS, pico, threads, CPU) em JSON. O principal não consegue ler /proc de processo isolado. */
    String procInfo();

    /** Corpo da resposta vai pelo pipe 'out' (evita o teto de ~1 MB do Binder); o retorno é só metadados. */
    byte[] run(in byte[] code, String method, String path, String query, String headers, in byte[] body,
               in long[] limits, long nowMs, IDbSession session, in ParcelFileDescriptor outputFd);
}