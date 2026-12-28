# Builds web/dist. Run from the repo root: python3 web/build.py
import json, pathlib, shutil
skill = pathlib.Path('plugins/pop-project-planner/skills/pop')
dist = pathlib.Path('web/dist'); shutil.rmtree(dist, ignore_errors=True)
shutil.copytree('web/public', dist); (dist/'downloads').mkdir()
shutil.copy('plugins/pop-project-planner/.claude-plugin/icon.png', dist/'icon.png')
shutil.make_archive(str(dist/'downloads/pop-skill'), 'zip', skill.parent, 'pop')
shutil.make_archive(str(dist/'downloads/pop-plugin'), 'zip', skill.parent.parent)
templates = {f.name.replace('_TEMPLATE.md', '').lower(): f.read_text() for f in (skill/'templates').glob('*.md')}
(dist/'_worker.js').write_text(f"const PLAYBOOK = {json.dumps((skill/'SKILL.md').read_text())};\nconst TEMPLATES = {json.dumps(templates)};\n" + pathlib.Path('web/src/accounts.js').read_text().replace('export function', 'function').replace('export async function', 'async function') + pathlib.Path('web/src/worker.js').read_text().replace('export const ARTIFACTS', 'const ARTIFACTS').replace('export function buildMessages', 'function buildMessages'))
