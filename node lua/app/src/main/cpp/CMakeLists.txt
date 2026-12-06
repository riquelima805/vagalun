cmake_minimum_required(VERSION 3.22.1)
project(functionslab C)
set(CMAKE_C_STANDARD 11)
set(T ${CMAKE_CURRENT_SOURCE_DIR}/third_party)

# ---- Lua 5.4 SEM io/os/debug/loadlib/coroutine/linit (ver PATCHES.md) ----
set(LUA_FILES lapi lcode lctype ldebug ldo ldump lfunc lgc llex lmem lobject lopcodes lparser lstate lstring ltable ltm lundump lvm lzio
        lauxlib lbaselib lstrlib ltablib lmathlib lutf8lib)
set(LUA_SRC "")
foreach(f ${LUA_FILES})
    list(APPEND LUA_SRC ${T}/lua/${f}.c)
endforeach()

# ---- libvlua: carregada no processo ISOLADO (Lua + Host API; sem SQLite) ----
add_library(vlua SHARED jni/jni_lua.c vlua/vlua.c ${LUA_SRC})
target_include_directories(vlua PRIVATE ${T}/lua)
target_compile_options(vlua PRIVATE -O2 -fvisibility=hidden -Wall)
target_link_libraries(vlua m log)

# ---- libvdb: carregada no processo :db (SQLite com authorizer/limits/progress/backup) ----
add_library(vdb SHARED jni/jni_db.c vdb/vdb.c ${T}/sqlite/sqlite3.c)
target_compile_definitions(vdb PRIVATE
        SQLITE_THREADSAFE=2 SQLITE_OMIT_LOAD_EXTENSION SQLITE_OMIT_DEPRECATED SQLITE_OMIT_SHARED_CACHE SQLITE_DQS=0
        SQLITE_ENABLE_FTS5 SQLITE_DEFAULT_FOREIGN_KEYS=1 SQLITE_TRUSTED_SCHEMA=0 SQLITE_TEMP_STORE=3 SQLITE_ENABLE_MATH_FUNCTIONS)
set_source_files_properties(${T}/sqlite/sqlite3.c PROPERTIES COMPILE_FLAGS "-O2 -w")
target_compile_options(vdb PRIVATE -O2 -fvisibility=default)
target_link_libraries(vdb m log)