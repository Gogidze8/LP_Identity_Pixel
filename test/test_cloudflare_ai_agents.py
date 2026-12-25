import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import cloudflare_ai_agents as rules


class CloudflareAgentRules(unittest.TestCase):
    def test_only_agent_terms_leave_the_recorded_rules(self):
        tokens = rules.agents()
        names = lambda text: set(re.findall(r'contains "([^"]+)"', text))
        for rule in json.loads((ROOT / 'deploy/bot-policy-cloudflare.json').read_text()):
            old = rule['expression']
            new = rules.transform(old, tokens)
            outside = re.sub(r'\(cf\.client\.bot and not \([^()]*(?:\([^()]*\)[^()]*)*\)\)', 'cf.client.bot', new)
            self.assertEqual(names(old) - names(outside), names(old) & set(tokens))
            self.assertFalse(names(outside) & set(tokens))
            self.assertEqual(old.count('cf.client.bot'), new.count('cf.client.bot and not ('))
            self.assertEqual(rules.transform(new, tokens), new)
            self.assertLessEqual(len(new), 4096)

    def test_a_rule_that_only_names_an_agent_is_refused(self):
        with self.assertRaises(ValueError):
            rules.transform('(lower(http.user_agent) contains "gptbot")', rules.agents())


if __name__ == '__main__':
    unittest.main()
