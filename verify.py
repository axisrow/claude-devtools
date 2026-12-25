#!/usr/bin/env python3
"""Recompute published quota A/B measurements using only the Python stdlib.
Run from the downloaded data directory or pass its path. No API/network calls.
"""
import json, pathlib, sys
base = pathlib.Path(sys.argv[1]) if len(sys.argv)>1 else pathlib.Path(__file__).parent
rows=[json.loads(line) for line in (base/'ab-events.jsonl').read_text(encoding='utf-8').splitlines() if line.strip()]
blocks=json.loads((base/'ab-blocks.json').read_text(encoding='utf-8'))
start=json.loads((base/'ab-start.json').read_text(encoding='utf-8'))
keys=('input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens')
by_n={r['n']:r for r in rows}
assert len(by_n)==len(rows), 'duplicate calls'
assert all(r['model']=='glm-5.4' and r['turns']==1 for r in rows)
assert all(r['before']['reset']==start['baseline']['reset']==r['after']['reset'] for r in rows)
assert all(r['total']==sum(r['usage'][k] for k in keys) for r in rows)
assert all(0<=r['after']['percentage']-r['before']['percentage']<=1 for r in rows)
assert all(r['after']['percentage']<=start['cap'] for r in rows)
assert all(rows[i-1]['after']['percentage']==rows[i]['before']['percentage'] for i in range(1,len(rows)))
print('Verified',len(rows),'calls; start/end:',start['baseline']['percentage'],rows[-1]['after']['percentage'])
pilot_file=base/'pilot-events.jsonl'
if pilot_file.exists():
    pilot=[json.loads(line) for line in pilot_file.read_text().splitlines() if line.strip()]
    assert len(pilot)==start['prior_calls']
    assert all(r['total']==sum(r['usage'][k] for k in keys) for r in pilot)
    assert sum(r['total'] for r in pilot)==start['prior_tokens']
    assert start['provider']['calls']==len(pilot) and start['provider']['tokens']==sum(r['total'] for r in pilot)
    print('Pilot verified against provider:',len(pilot),'calls',sum(r['total'] for r in pilot),'tokens')
prov_file=base/'provider-reconciliation.json'
if prov_file.exists():
    prov=json.loads(prov_file.read_text())
    expected_calls=start['prior_calls']+len(rows);expected_tokens=start['prior_tokens']+sum(r['total'] for r in rows)
    assert prov['expected_calls']==expected_calls and prov['expected_tokens']==expected_tokens
    if prov.get('exact'):
        assert prov['provider_calls']==expected_calls and prov['provider_tokens']==expected_tokens
    print('Provider final:',prov['provider_calls'],'/',prov['provider_tokens'],'exact:',prov.get('exact',False))
print('block  kind   calls   delta pp    tokens(pp)    interval low/high   purity')
by_kind={}
for b in blocks:
    group=[r for r in rows if r['block']==b['block'] and r['phase']=='measure']
    first,last=group[0],group[-1];delta=last['after']['percentage']-first['before']['percentage'];total=sum(r['total'] for r in group)
    boundary=by_n[b['start_boundary_n']]; lo=(total-last['total'])/delta;hi=(total+boundary['total'])/delta
    counts={k:sum(r['usage'][k] for r in group) for k in keys}
    purity=counts['input_tokens' if b['kind']=='cold' else 'cache_read_input_tokens']/sum(counts[k] for k in keys[:3])
    assert delta==b['delta_pp'] and total==b['sum_tokens'] and counts==b['usage']
    assert abs(lo-b['lower_tokens_per_pp'])<1e-6 and abs(hi-b['upper_tokens_per_pp'])<1e-6
    assert purity>=.98
    print(f"{b['block']:5} {b['kind']:6} {len(group):5} {delta:10} {total/delta:13,.0f} {lo:12,.0f} / {hi:,.0f} {purity:8.2%}")
    k=by_kind.setdefault(b['kind'],[0,0,0,0]);k[0]+=total;k[1]+=delta;k[2]+=lo*delta;k[3]+=hi*delta
for k,(total,delta,lo,hi) in by_kind.items():print(k,'pooled:',f'{total/delta:,.0f}','range',f'{lo/delta:,.0f}–{hi/delta:,.0f}','tokens per pp')
if all(k in by_kind for k in ('cold','cache')):
    c,b=by_kind['cold'],by_kind['cache']; A=c[0]/c[1];B=b[0]/b[1];Alo,Ahi=c[2]/c[1],c[3]/c[1];Blo,Bhi=b[2]/b[1],b[3]/b[1]
    print('Cache quota savings point estimate:',f'{1-A/B:.2%}')
    print('Boundary uncertainty (not statistical CI):',f'{1-Ahi/Blo:.2%} to {1-Alo/Bhi:.2%}')
else:print('Incomplete A/B; no comparative estimate.')
print('All checks passed. Formula assumes monotonic whole-percent reporting and threshold crossing observed before next request.')
