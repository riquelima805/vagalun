# make -C test  : compila e roda o teste de host (gcc). O SQLite leva ~1 min na primeira vez.
CC ?= gcc
T := ../third_party
LUASRC := $(addprefix $(T)/lua/,lapi lcode lctype ldebug ldo ldump lfunc lgc llex lmem lobject lopcodes lparser lstate lstring ltable ltm lundump lvm lzio lauxlib lbaselib lstrlib ltablib lmathlib lutf8lib)
SQLDEF := -DSQLITE_THREADSAFE=2 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_OMIT_DEPRECATED -DSQLITE_OMIT_SHARED_CACHE -DSQLITE_DQS=0 \
          -DSQLITE_ENABLE_FTS5 -DSQLITE_DEFAULT_FOREIGN_KEYS=1 -DSQLITE_TRUSTED_SCHEMA=0 -DSQLITE_TEMP_STORE=3 -DSQLITE_ENABLE_MATH_FUNCTIONS
all: host_test
	./host_test
sqlite3.o: $(T)/sqlite/sqlite3.c
	$(CC) -O1 -w $(SQLDEF) -c $< -o $@
host_test: host_test.c ../vlua/vlua.c ../vlua/prelude.inc ../vdb/vdb.c ../vdb/vdb.h ../vdb/vwire.h ../vlua/vlua.h sqlite3.o $(addsuffix .c,$(LUASRC))
	$(CC) -O1 -g -Wall -I$(T)/lua -o $@ host_test.c ../vlua/vlua.c ../vdb/vdb.c $(addsuffix .c,$(LUASRC)) sqlite3.o -lm
clean:
	rm -f host_test sqlite3.o
fx_test: fx_test.c ../vlua/vlua.c ../vlua/prelude.inc ../vdb/vdb.c ../vdb/vdb.h ../vdb/vwire.h ../vlua/vlua.h sqlite3.o $(addsuffix .c,$(LUASRC))
	$(CC) -O1 -g -Wall -I$(T)/lua -o $@ fx_test.c ../vlua/vlua.c ../vdb/vdb.c $(addsuffix .c,$(LUASRC)) sqlite3.o -lm
	./fx_test
