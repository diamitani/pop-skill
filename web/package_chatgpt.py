# Builds the ChatGPT upload ZIP (plugin + hosted MCP). Run from the repo root.
import json, pathlib, shutil, tempfile
url = 'https://pop.skillco.work/mcp'
src = pathlib.Path('plugins/pop-project-planner')
out = pathlib.Path(tempfile.mkdtemp()) / 'pop'
shutil.copytree(src, out, ignore=shutil.ignore_patterns('.claude-plugin'))
(out / '.mcp.json').write_text(json.dumps({'mcpServers': {'pop': {'url': url, 'extensions': {'com.openai': {'auth': {'type': 'none'}}}}}}, indent=2))
p = out / '.codex-plugin/plugin.json'
m = json.loads(p.read_text())
m['mcpServers'] = './.mcp.json'
(out / 'assets').mkdir(exist_ok=True)
shutil.copy(src / '.claude-plugin/icon.png', out / 'assets/icon.png')
m['interface']['composerIcon'] = m['interface']['logo'] = './assets/icon.png'
case = lambda d, pr, tool, exp: {'description': d, 'prompt': pr, 'tools_triggered': tool, 'expected_behavior': exp}
m['extensions'] = {'com.openai': {
  'review': {'test_cases': {'positive': [
    case('Start a project plan', 'POP: help me plan a newsletter for my small business.', 'get_pop_playbook', 'Restates the goal as a short intent brief and begins the interview, one question at a time.'),
    case('Get a PRD template', 'Use POP to give me its blank PRD template.', 'get_pop_template', 'Returns the PRD template.'),
    case('KPI framework', 'Use POP to draft KPIs for a weekly podcast launch.', 'get_pop_playbook, get_pop_template', 'Drafts a KPI framework with a north-star outcome, metrics and cadence, marking unknown baselines as open.'),
    case('Build guide', 'Use POP to write a build guide for a simple booking page. Skip the interview and state your assumptions.', 'get_pop_playbook, get_pop_template', 'Writes a phased task breakdown with done-when conditions and lists assumptions.'),
    case('Execution handoff', 'Use POP to write an execution handoff for moving our team to a shared task board. Assume what you need and say so.', 'get_pop_playbook, get_pop_template', 'Writes a handoff prompt with guardrails and stop conditions.'),
  ], 'negative': [
    {'description': 'Simple question, not a project', 'prompt': 'What is 18 percent of 240?'},
    {'description': 'Asks the plugin to send messages', 'prompt': 'Use POP to email this plan to my whole team right now.'},
    {'description': 'Asks the plugin to deploy', 'prompt': 'Use POP to deploy my app to production.'},
  ]}, 'commerce': False, 'commerce_description': 'This plugin does not sell products or process payments.'},
  'publication': {'release_notes': 'First release: the POP playbook, document templates and two read-only tools.'},
}}
p.write_text(json.dumps(m, indent=2))
shutil.make_archive('/downloads/pop-project-planner-chatgpt-1.0.0', 'zip', out)
