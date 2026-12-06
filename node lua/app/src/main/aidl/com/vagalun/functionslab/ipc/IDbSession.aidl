package com.vagalun.functionslab.ipc;

/** Capability de UMA invocação, presa a UM cliente. É o único caminho do Lua isolado até o banco. */
interface IDbSession {
    /** sql (UTF-8) + params (wire do vwire.h) -> resposta (wire do vwire.h). */
    byte[] exec(in byte[] sql, in byte[] params);
    /** Encerra: rollback de transação aberta; devolve [reads, writes] desta sessão. */
    long[] end();
}
