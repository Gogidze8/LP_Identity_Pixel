"""Stop the identity hosts' Cloudflare custom rules from blocking admitted AI agents.

Shows the planned changes by default; --apply writes them. Only block rules that name an
identity host are edited. Other rules that could match are listed for manual review.
Needs CLOUDFLARE_API_TOKEN=... in secrets/cloudflare.env (Zone > WAF > Edit on both zones).
Each original rule is saved under migration/ before it is changed.
"""
import json
import re
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOSTS = ('cdn.rktad.com', 'fortnum.leadpipe.com')
TERM = 'lower(http.user_agent) contains "%s"'
VERIFIED = 'cf.client.bot'
# Vendors Cloudflare may verify. Exempting every agent would exceed the 4096-character limit.
VERIFIED_AGENTS = ('gptbot', 'chatgpt-user', 'oai-searchbot', 'oai-adsbot', 'claudebot', 'claude-user',
                   'claude-agent', 'perplexitybot', 'perplexity-user', 'googleagent-chrome',
                   'google-notebooklm', 'amazon-qbusiness')


def agents():
    source = (ROOT / 'src/bot-policy.mjs').read_text()
    block = re.search(r'AI_AGENT_SIGNATURES = Object\.freeze\(\[(.*?)\]\)', source, re.S).group(1)
    return [token.lower() for token in re.findall(r"'([^']+)'", block)]


def transform(expression, tokens):
    if not set(VERIFIED_AGENTS) <= set(tokens):
        raise ValueError('Only admitted agents may be exempted')
    exemption = f"({VERIFIED} and not ({' or '.join(TERM % t for t in VERIFIED_AGENTS)}))"
    expression = expression.replace(exemption, VERIFIED)
    for token in tokens:
        term = re.escape(TERM % token)
        expression = re.sub(term + ' or ', '', expression)
        expression = re.sub(' or ' + term, '', expression)
    if any(token in expression.lower() for token in tokens):
        raise ValueError('An agent term could not be removed safely')
    expression = expression.replace(VERIFIED, exemption)
    if expression.count('(') != expression.count(')') or len(expression) > 4096:
        raise ValueError('Unsafe expression: unbalanced or over 4096 characters')
    return expression


def call(token, method, path, body=None):
    request = urllib.request.Request('https://api.cloudflare.com/client/v4' + path, method=method,
        data=json.dumps(body).encode() if body else None,
        headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)['result']


def main(apply):
    text = (ROOT / 'secrets/cloudflare.env').read_text()
    token = re.search(r'^CLOUDFLARE_API_TOKEN=["\']?([^"\'\s]+)', text, re.M).group(1)
    tokens = agents()
    zones = {r['zone'] for r in json.loads((ROOT / 'deploy/bot-policy-cloudflare.json').read_text())}
    for zone in sorted(zones):
        base = f'/zones/{zone}/rulesets'
        ruleset = call(token, 'GET', f'{base}/phases/http_request_firewall_custom/entrypoint')
        for rule in ruleset.get('rules', []):
            old = rule['expression']
            if not rule.get('enabled', True) or rule['action'] in ('skip', 'log'):
                continue
            if not (VERIFIED in old or any(t in old.lower() for t in tokens)):
                continue
            name = f"{rule['id']} {rule.get('description', '')[:80]}"
            if not any(host in old for host in HOSTS):
                print('REVIEW (not an identity-host rule, left alone):', name)
                continue
            new = transform(old, tokens)
            if new == old:
                print('already open:', name)
                continue
            print('CHANGE' if apply else 'WOULD CHANGE', name, f'{len(old)} -> {len(new)} chars')
            if apply:
                backup = ROOT / 'migration' / f"cloudflare-{rule['id']}-{int(time.time())}.json"
                backup.write_text(json.dumps(rule, indent=1))
                keep = {k: rule[k] for k in ('action', 'action_parameters', 'description', 'enabled', 'ref') if k in rule}
                call(token, 'PATCH', f"{base}/{ruleset['id']}/rules/{rule['id']}", {**keep, 'expression': new})


if __name__ == '__main__':
    main('--apply' in sys.argv[1:])
