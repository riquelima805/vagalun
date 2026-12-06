# make -C native   -> gera native/vl-host (SQLite leva ~1-2 min na primeira vez; precisa de gcc e make)
CC ?= gcc
T := third_party
LUASRC := $(addprefix $(T)/lua/,lapi lcode lctype ldebug ldo ldump lfunc lgc llex lmem lobject lopcodes lparser lstate lstring ltable ltm lundump lvm lzio lauxlib lbaselib lstrlib ltablib lmathlib lutf8lib)
SQLDEF := -DSQLITE_THREADSAFE=2 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_OMIT_DEPRECATED -DSQLITE_OMIT_SHARED_CACHE -DSQLITE_DQS=0 \
          -DSQLITE_ENABLE_FTS5 -DSQLITE_DEFAULT_FOREIGN_KEYS=1 -DSQLITE_TRUSTED_SCHEMA=0 -DSQLITE_TEMP_STORE=3 -DSQLITE_ENABLE_MATH_FUNCTIONS
all: vl-host
sqlite3.o: $(T)/sqlite/sqlite3.c
	$(CC) -O2 -w $(SQLDEF) -c $< -o $@
vl-host: vlhost.c vlua/vlua.c vlua/prelude.inc vdb/vdb.c sqlite3.o $(addsuffix .c,$(LUASRC))
	$(CC) -O2 -Wall -Wno-unused-result -I$(T)/lua -I. -o $@ vlhost.c vlua/vlua.c vdb/vdb.c $(addsuffix .c,$(LUASRC)) sqlite3.o -lm
	strip $@ || true
clean:
	rm -f vl-host sqlite3.o
