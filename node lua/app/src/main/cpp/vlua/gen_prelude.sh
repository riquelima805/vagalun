#!/bin/sh
# Regera prelude.inc a partir de prelude.lua (rode após editar o .lua; o .inc é commitado).
cd "$(dirname "$0")"
python3 - <<'PY'
d = open('prelude.lua','rb').read()
out = ['/* GERADO por gen_prelude.sh — não edite */', 'static const unsigned char VL_PRELUDE[] = {']
for i in range(0, len(d), 16):
    out.append('  ' + ','.join('0x%02x' % b for b in d[i:i+16]) + ',')
out.append('  0x00\n};')
out.append('static const size_t VL_PRELUDE_LEN = %d;' % len(d))
open('prelude.inc','w').write('\n'.join(out) + '\n')
PY
