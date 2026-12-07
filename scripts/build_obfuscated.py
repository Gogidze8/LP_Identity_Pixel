#!/usr/bin/env python3
"""Generate this project's browser assets; provider behavior is unchanged."""
import base64,json,os
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SALT=167
MAIN_STRINGS = [
    (0,  "fetch"),
    (1,  "/id"),
    (2,  "POST"),
    (3,  "tag"),
    (4,  "data"),
    (5,  "i"),
    (6,  "url"),
    (7,  "ts"),
    (8,  "body"),
    (9,  "keepalive"),
    (10, "method"),
    (11, "credentials"),
    (12, "include"),
    (13, "headers"),
    (14, "Accept"),
    (15, "application/json"),
    (16, "script"),
    (17, "createElement"),
    (18, "appendChild"),
    (19, "src"),
    (20, "head"),
    (21, "onload"),
    (22, "resolve"),
    (23, "config"),
    (24, "sync"),
    (25, "identityResolutionConfig"),
    (26, "publisherId"),
    (27, "72731"),
    (28, "qf"),
    (29, "md5"),
    (30, "sha2"),
    (31, "sha256"),
    (32, "li"),
    (33, "fxf"),
    (34, "td"),
    (35, "md5_lower_case"),
    (36, "md5_email"),
    (37, "tuid"),
    (38, "currentScript"),
    (39, "origin"),
    (40, "location"),
    (41, "href"),
    (42, "console"),
    (43, "log"),
    (44, "info"),
    (45, "debug"),
    (46, "warn"),
    (47, "json"),
    (48, "then"),
    (49, "catch"),
    (50, "stringify"),
    (51, "https://cdn.rktad.com"),
    (52, ["https://b-code.", "liadm.com", "/lc2.js"]),
    (53, ["https://a.usbrowser", "speed.com/cs?pid=3f6274bd", "78546e52bd181ff7e115b9515c29", "59f882a0f0fc2c1603e3fc9a0c9d"]),
    (54, ["https://alocdn.com/", "c/vn3d8u2u/a/xtarget/", "p.json"]),
    (55, "input"),
    (56, "email"),
    (57, "context"),
    (58, "submitted"),
    (59, "field"),

    (60, "h"),
    (61, "leg"),
    (62, "st"),
    (63, "run"),
    (64, "detail"),
    (65, "start"),
    (66, "ok"),
    (67, "empty"),
    (68, "err"),
    (69, "px"),
    (70, "timeout"),
    (71, "get"),
    (72, "content-type"),
    (73, "sendBeacon"),
    (74, "AbortController"),
    (75, "signal"),
    (76, "randomUUID"),
    (77, "substr"),
    (78, "text/plain"),
    (79, "status"),
    (80, "ct"),
    (81, "onerror"),
    (82, "pathname"),
    (83, "b"),
    (84, "dsb"),
    (85, "cookie"),
    (86, "path=/;max-age=31536000;samesite=lax;secure"),
    (87, "localStorage"),
    (88, "getItem"),
    (89, "setItem"),
    (90, "u"),
    (91, "https://assets.rktad.com"),
]

def xor_enc(plain, index):
    key = (index * 29 + SALT) & 0xFF
    data = bytes((b ^ key) for b in plain.encode())
    return base64.b64encode(data).decode()

def table(strings):
    """Flatten (fragmenting list entries), shuffle deterministically, emit
    XOR-encrypted base64 array."""
    flat = []
    for ident, val in strings:
        parts = val if isinstance(val, list) else [val]
        for part in parts:
            flat.append((ident, part))
    order = sorted(flat, key=lambda x: (x[0] * 7919) % 15485863)
    arr = [xor_enc(part, i) for i, (_, part) in enumerate(order)]
    groups = {}
    for ident, part in flat:
        groups.setdefault(ident, []).append(part)
    idx_of = {}
    for ident, parts in groups.items():
        idx_of[ident] = [order.index((ident, p)) for p in parts]
    name_map = {}
    for ident, val in strings:
        name_map[val if isinstance(val, str) else "".join(val)] = ident
    return arr, idx_of, name_map

def main():
    arr, ix, nm = table(MAIN_STRINGS)
    for ident, val in MAIN_STRINGS:
        parts = val if isinstance(val, list) else [val]
        joined = "".join(parts)
        decoded = "".join(
            bytes(b ^ ((i * 29 + SALT) & 0xFF) for b in base64.b64decode(arr[i])).decode()
            for i in ix[ident]
        )
        assert decoded == joined, (ident, decoded, joined)

    def D(key):
        ids = ix[nm[key]]
        return "+".join(f"d({i})" for i in ids)

    tpl = f"""/* ds-px-v8-obf14 */
(function(){{
var A={json.dumps(arr)};
function d(i){{var b=atob(A[i]),o='',k=(i*29+{SALT})&255;for(var j=0;j<b.length;j++)o+=String.fromCharCode(b.charCodeAt(j)^k);return o;}}
var _={D('https://cdn.rktad.com')};
try{{var q=document[{D('currentScript')}]&&document[{D('currentScript')}][{D('src')}];if(q)_=new URL(q)[{D('origin')}];}}catch(e){{}}
var __i=__INSTALL__;
var __u=__CUSTOM_U__;
// Only a valid correlated page event can suppress a repeated invocation.
// The registry belongs to this document, so reloads and other page IDs run normally.
try{{
  if(/^[0-9a-f]{{8}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{12}}$/i.test(__i)&&/^[A-Za-z0-9_-]+$/.test(__u)){{
    var ub=atob(__u.replace(/-/g,'+').replace(/_/g,'/')),ue='';
    for(var ui=0;ui<ub.length;ui++)ue+='%'+('0'+ub.charCodeAt(ui).toString(16)).slice(-2);
    var uv=JSON.parse(decodeURIComponent(ue));
    if(uv&&typeof uv==='object'&&!Array.isArray(uv)&&typeof uv.pppid==='string'&&uv.pppid!==''&&Object.keys(uv).every(function(k){{return typeof uv[k]==='string';}})){{
      var gk=JSON.stringify([__i.toLowerCase(),uv.pppid]);
      var gr=document.__rktadIdentityRuns;
      if(!gr)gr=document.__rktadIdentityRuns=Object.create(null);
      if(gr[gk])return;
      gr[gk]=true;
    }}
  }}
}}catch(e){{}}
var $=window[{D('location')}][{D('href')}];
var J=JSON[{D('stringify')}];
var R=(window.crypto&&window.crypto[{D('randomUUID')}])?window.crypto[{D('randomUUID')}]():('r'+Date.now()+((Math.random()*1e6)|0));
var B='';
try{{var m=new RegExp({D('dsb')}+'=([^;]+)').exec(document[{D('cookie')}]||'');if(m)B=m[1];}}catch(e){{}}
try{{if(!B)B=window[{D('localStorage')}][{D('getItem')}]({D('dsb')});}}catch(e){{}}
try{{
  if(!B){{B=(window.crypto&&window.crypto[{D('randomUUID')}])?window.crypto[{D('randomUUID')}]():('b'+Date.now()+'x'+((Math.random()*1e9)|0));}}
  document[{D('cookie')}]={D('dsb')}+'='+B+';'+{D('path=/;max-age=31536000;samesite=lax;secure')};
  try{{window[{D('localStorage')}][{D('setItem')}]({D('dsb')},B);}}catch(e){{}}
}}catch(e){{}}
{open(os.path.join(ROOT,'src/pixel/delivery.js')).read()}
var receiptArm=/^[89a-f][0-9a-f]{{7}}-/i.test(R)&&typeof document.addEventListener==='function'&&typeof window.fetch==='function';
function P(t,x){{
  var b=null,deliveryId=receiptArm&&t!=='h'?R+'.'+t:undefined;
  try{{b=J({{[{D('tag')}]:t,[{D('data')}]:x,[{D('i')}]:__i,[{D('u')}]:__u,[{D('url')}]:$,[{D('ts')}]:Date.now(),[{D('run')}]:R,[{D('b')}]:B,pxv:'1.0.7',delivery_version:1,delivery_arm:receiptArm?'receipt':'beacon',delivery_id:deliveryId}});}}catch(e){{}}
  if(deliveryId&&b){{try{{sendIdentityWithReceipt(_+{D('/id')},b,deliveryId);return;}}catch(e){{}}}}
  try{{if(navigator[{D('sendBeacon')}]){{if(navigator[{D('sendBeacon')}](_+{D('/id')},new Blob([b],{{type:{D('text/plain')}}})))return;}}}}catch(e){{}}
  try{{window[{D('fetch')}](_+{D('/id')},{{[{D('method')}]:{D('POST')},[{D('body')}]:b,[{D('keepalive')}]:true}})[{D('catch')}](function(){{}});}}catch(e){{}}
}}
function H(l,s,de){{P({D('h')},{{[{D('leg')}]:l,[{D('st')}]:s,[{D('run')}]:R,[{D('b')}]:B,[{D('detail')}]:de||''}});}}
// Each provider has one terminal outcome; setup errors cannot stop another leg.
H({D('px')},{D('start')});
(function(){{
  var done=false,t=null;
  function finish(st,de){{if(done)return false;done=true;if(t!==null)clearTimeout(t);H({D('li')},st,de);return true;}}
  H({D('li')},{D('start')});
  try{{
    window.liQ=window.liQ||[];
    window.liQ.push({{[{D('config')}]:{{[{D('sync')}]:false,[{D('identityResolutionConfig')}]:{{[{D('publisherId')}]:parseInt(d({ix[nm['72731']][0]}),10)}}}}}});
    var s0=document[{D('createElement')}]({D('script')});
    t=setTimeout(function(){{finish({D('err')},{D('timeout')});}},8000);
    s0[{D('onerror')}]=function(){{finish({D('err')},{D('script')});}};
    s0[{D('src')}]={D('https://b-code.liadm.com/lc2.js')};
    s0[{D('onload')}]=function(){{
      if(done)return;
      try{{
        window.liQ[{D('resolve')}](
          function(r){{
            if(done)return;
            try{{
              if(r&&(r[{D('md5')}]||r[{D('sha2')}])){{P({D('li')},{{[{D('md5')}]:r[{D('md5')}]||null,[{D('sha256')}]:r[{D('sha2')}]||null}});finish({D('ok')});}}
              else finish({D('empty')});
            }}catch(e){{finish({D('err')},String(e)[{D('substr')}](0,80));}}
          }},
          function(){{finish({D('err')},{D('resolve')});}},
          {{[{D('qf')}]:0.3,[{D('resolve')}]:[{D('md5')},{D('sha2')}]}}
        );
      }}catch(e){{finish({D('err')},{D('resolve')});}}
    }};
    document[{D('head')}][{D('appendChild')}](s0);
  }}catch(e){{finish({D('err')},String(e)[{D('substr')}](0,80));}}
}})();
function Q(leg,url,key,accept){{
  var done=false,t=null,ac=null;
  function finish(st,de){{if(done)return false;done=true;if(t!==null)clearTimeout(t);H(leg,st,de);return true;}}
  H(leg,{D('start')});
  try{{
    ac=window[{D('AbortController')}]?new window[{D('AbortController')}]():null;
    var o={{[{D('credentials')}]:{D('include')}}};
    if(accept)o[{D('headers')}]={{[{D('Accept')}]:{D('application/json')}}};
    if(ac)o[{D('signal')}]=ac[{D('signal')}];
    // The deadline covers headers AND body parsing, even without AbortController.
    t=setTimeout(function(){{if(finish({D('err')},{D('timeout')})&&ac){{try{{ac.abort();}}catch(e){{}}}}}},6000);
    window[{D('fetch')}](url,o)
      [{D('then')}](function(r){{
        if(done)return;
        if(!r[{D('ok')}]){{var pn='';try{{pn=new URL(r[{D('url')}]||'')[{D('pathname')}];}}catch(e){{}}finish({D('err')},{D('status')}+':'+r.status+'@'+pn);return;}}
        if(accept){{var ct=r[{D('headers')}][{D('get')}]({D('content-type')})||'';if(ct.indexOf({D('json')})<0){{finish({D('err')},{D('ct')});return;}}}}
        return r[{D('json')}]();
      }})
      [{D('then')}](function(j){{
        if(done)return;
        if(j&&j[key]){{var data={{[{D('md5')}]:j[key]}};if(accept)data[{D('tuid')}]=j[{D('tuid')}]||null;P(leg,data);finish({D('ok')});}}
        else finish({D('empty')});
      }})
      [{D('catch')}](function(e){{finish({D('err')},String(e)[{D('substr')}](0,80));}});
  }}catch(e){{finish({D('err')},String(e)[{D('substr')}](0,80));}}
}}
Q({D('fxf')},{D('https://a.usbrowserspeed.com/cs?pid=3f6274bd78546e52bd181ff7e115b9515c2959f882a0f0fc2c1603e3fc9a0c9d')},{D('md5_lower_case')},true);
Q({D('td')},{D('https://alocdn.com/c/vn3d8u2u/a/xtarget/p.json')},{D('md5_email')},false);
}})();
"""

    open(os.path.join(ROOT, 'src', 'pixel', 'obf-template.js'), 'w').write(tpl)

if __name__ == "__main__": main()
