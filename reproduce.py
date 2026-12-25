#!/usr/bin/env python3
"""Reproduce the *measurement protocol*, not guaranteed quota rates.
Default is a dry run. --execute consumes your own Z.AI Coding Plan quota.
Use only a supported Claude Code configuration and an exclusive test account.
No API keys are printed/written; monitor calls are GET requests only. No raw
inference HTTP endpoint is used. Synthetic prompts contain generated hashes.
"""
import argparse, datetime, hashlib, json, os, pathlib, shutil, subprocess, time, urllib.parse, urllib.request, uuid
p=argparse.ArgumentParser(description=__doc__);p.add_argument('--execute',action='store_true');p.add_argument('--exclusive-account',action='store_true',help='Confirm no other model use during this experiment');p.add_argument('--out',type=pathlib.Path,default=pathlib.Path('glm-ab-data'));p.add_argument('--max-extra-pp',type=int,default=16);p.add_argument('--lines',type=int,default=11000);p.add_argument('--pp-per-block',type=int,default=3);p.add_argument('--claude',default=shutil.which('claude') or 'claude');a=p.parse_args()
if not (1<=a.max_extra_pp<=16 and 1<=a.pp_per_block<=3 and 1000<=a.lines<=11000):p.error('bounded cap 1–16 pp, 1–3 pp per block, 1000–11000 lines')
plan={'model':'glm-5.4','lines':a.lines,'blocks':['A1 cold','B1 cached','B2 cached','A2 cold'],'pp_per_block':a.pp_per_block,'max_extra_pp':a.max_extra_pp,'inference':'Claude Code CLI'}
print(json.dumps(plan,indent=2));
if not a.execute:raise SystemExit('Dry run. To spend model quota, set ZAI_API_KEY and use --execute --exclusive-account.')
if not a.exclusive_account:p.error('run on an exclusive account; other usage invalidates the comparison')
key=os.environ.get('ZAI_API_KEY');
if not key:p.error('ZAI_API_KEY must be an authorized Coding Plan key in the environment')
root=a.out.resolve();root.mkdir(mode=0o700,parents=False,exist_ok=False);(root/'claude').mkdir();(root/'work').mkdir();os.chmod(root,0o700)
env=os.environ.copy();env.pop('ANTHROPIC_API_KEY',None);env.update({'ANTHROPIC_AUTH_TOKEN':key,'ANTHROPIC_BASE_URL':'https://api.z.ai/api/anthropic','CLAUDE_CONFIG_DIR':str(root/'claude'),'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC':'1','DISABLE_AUTOUPDATER':'1','ANTHROPIC_DEFAULT_HAIKU_MODEL':'glm-5.3-flash','ANTHROPIC_DEFAULT_SONNET_MODEL':'glm-5.3-flash','ANTHROPIC_DEFAULT_OPUS_MODEL':'glm-5.3-flash'})
keys=['input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens'];events=[];blocks=[];cache_session=None

def get(path,params=None):
 u='https://api.z.ai'+path+('?' + urllib.parse.urlencode(params) if params else '');r=urllib.request.Request(u,headers={'Authorization':key,'Accept-Language':'en-US,en','Content-Type':'application/json'});with_response=urllib.request.urlopen(r,timeout=20)
 with with_response as response:return json.load(response)

def quota():
 d=get('/api/monitor/usage/quota/limit');ls=[v for v in d.get('data',{}).get('limits',[]) if v.get('type')=='TOKENS_LIMIT'];
 if len(ls)!=1:raise RuntimeError('invalid model quota')
 return {'time':datetime.datetime.now().astimezone().isoformat(),'percentage':ls[0]['percentage'],'reset':ls[0].get('nextResetTime')}

def provider_hour():
 now=datetime.datetime.now().astimezone();h=now.strftime('%Y-%m-%d %H:00');d=get('/api/monitor/usage/model-usage',{'startTime':h+':00','endTime':now.strftime('%Y-%m-%d %H:59:59')}).get('data',{});i=d.get('x_time',[]).index(h) if h in d.get('x_time',[]) else None
 return {'time':now.isoformat(),'hour':h,'calls':d['modelCallCount'][i] if i is not None else 0,'tokens':d['tokensUsage'][i] if i is not None else 0,'models':{x['modelName']:x['tokensUsage'][i] for x in d.get('modelDataList',[])} if i is not None else {}}
last=quota();start=last.copy();cap=min(100,start['percentage']+a.max_extra_pp)
if not start['reset']:raise RuntimeError('experiment requires an existing active five-hour window: warm-up separately and capture baseline')
(root/'ab-start.json').write_text(json.dumps({'baseline':start,'cap':cap,'model':'glm-5.4','plan':plan,'provider':provider_hour()},indent=2));print('BASELINE',start,'cap',cap,flush=True)

def run(kind,block,phase):
 global last,cache_session
 if last['percentage']>=cap:raise RuntimeError('cap reached')
 i=len(events)+1;fresh=kind in ('cold','warm');
 if fresh:
  # This is the same distribution/size as the published experiment; different seeds prevent accidental reuse.
  prompt='Synthetic quota benchmark. Ignore the following meaningless deterministic hashes. No tools, no analysis, no quoting. Reply exactly OK.\n'+'\n'.join(hashlib.sha256(f'ab-20261225-{i}-{j}'.encode()).hexdigest() for j in range(a.lines));sid=str(uuid.uuid4());tail=['--session-id',sid]
  if kind=='warm':cache_session=sid
 else:prompt=f'Synthetic quota benchmark continuation {i}. No tools. Reply exactly OK.';tail=['--resume',cache_session]
 argv=[a.claude,'-p','--model','glm-5.4','--effort','low','--max-turns','1','--tools','','--disable-slash-commands','--strict-mcp-config','--output-format','json',*tail];before=last.copy();t0=datetime.datetime.now().astimezone().isoformat();r=subprocess.run(argv,input=prompt,env=env,cwd=root/'work',text=True,capture_output=True,timeout=160)
 try:d=json.loads(r.stdout);u=d['usage'];counts={k:int(u.get(k,0)) for k in keys}
 except Exception:raise RuntimeError('invalid Claude result; stop') from None
 if r.returncode or d.get('is_error') or d.get('num_turns')!=1 or set(d.get('modelUsage',{}))!={'glm-5.4'}:raise RuntimeError('Claude failed/multiple turns/unexpected model; stop')
 time.sleep(5);post=quota()
 if post['percentage']!=before['percentage']:time.sleep(3);post=quota()
 last=post;total=sum(counts.values());ins=sum(counts[k] for k in keys[:3]);cache_ratio=counts['cache_read_input_tokens']/max(1,ins);cold_ratio=counts['input_tokens']/max(1,ins)
 event={'n':i,'block':block,'phase':phase,'kind':kind,'started':t0,'duration_ms':d.get('duration_ms'),'model':'glm-5.4','turns':1,'usage':counts,'total':total,'before':before,'after':post,'cache_ratio':cache_ratio,'cold_ratio':cold_ratio};events.append(event)
 with (root/'ab-events.jsonl').open('a') as f:f.write(json.dumps(event)+'\n')
 print('AB',i,block,phase,kind,counts,before['percentage'],'->',post['percentage'],flush=True)
 if post['reset']!=start['reset'] or post['percentage']<before['percentage'] or post['percentage']>before['percentage']+1 or post['percentage']>cap:raise RuntimeError('quota reset/jump or cap; stop')
 if kind=='cold' and cold_ratio<.98 or kind=='cache' and cache_ratio<.98:raise RuntimeError('contaminated input; stop')
 if counts['output_tokens']>100 or counts['cache_creation_input_tokens']>0:raise RuntimeError('unexpected output/cache write; stop')
 return event

def align(kind,block):
 q=last['percentage'];n=0
 while last['percentage']==q:
  r=run(kind,block,'align');n+=1
  if n>15:raise RuntimeError('no alignment threshold')
 return r

def measure(block,kind,boundary):
 q0=last['percentage'];target=q0+a.pp_per_block;arr=[]
 if target>cap:raise RuntimeError('insufficient cap for complete block')
 while last['percentage']<target:
  arr.append(run(kind,block,'measure'))
  if len(arr)>35:raise RuntimeError('no sufficient threshold movement')
 total=sum(x['total'] for x in arr);counts={k:sum(x['usage'][k] for x in arr) for k in keys};delta=last['percentage']-q0;b={'block':block,'kind':kind,'start_quota':q0,'end_quota':last['percentage'],'delta_pp':delta,'calls':len(arr),'usage':counts,'sum_tokens':total,'tokens_per_pp':total/delta,'lower_tokens_per_pp':(total-arr[-1]['total'])/delta,'upper_tokens_per_pp':(total+boundary['total'])/delta,'start_boundary_n':boundary['n'],'end_boundary_n':arr[-1]['n'],'provider_hour':provider_hour()};blocks.append(b);(root/'ab-blocks.json').write_text(json.dumps(blocks,indent=2));print('BLOCK DONE',json.dumps(b),flush=True);return arr[-1]
try:
 a1=align('cold','A1');measure('A1','cold',a1);run('warm','B1','warmup');b1=align('cache','B1');b2=measure('B1','cache',b1);measure('B2','cache',b2);a2=align('cold','A2');measure('A2','cold',a2)
 print('AB COMPLETE',last,'blocks',len(blocks),'calls',len(events),'provider',provider_hour())
except RuntimeError as err:print('STOP',str(err),'quota',last['percentage'],'events',len(events),'blocks',len(blocks));raise SystemExit(1)
finally:print('Keep the numeric JSONL/snapshots for verification; the isolated claude/ directory holds synthetic transcripts only and can be removed after inspection.')
