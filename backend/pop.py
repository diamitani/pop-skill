#!/usr/bin/env python3
"""POP backend: the runnable machinery behind the POP skill.

The skill (../SKILL.md) is the conversational orchestrator. This module is
what it calls so a POP run actually produces files instead of describing
them:

  validate   Check the skill package: templates, personas, referenced
             paths, unresolved placeholders, dangling backend references.
  generate   Turn a filled intake JSON into the full artifact package
             (Intent Brief, JTBD, KPI, Mermaid diagram, 14-section Master
             Doc, Build Guide, Execution Handoff, optional PRD / Overview /
             Asana CSV) plus CONTEXT.md + state.json for resume.
  flash      Print the persisted context for a generated project
             ("context flash" in the skill).
  intake     Print the intake JSON template to fill in.

Stdlib only. No network, no secrets: intake files containing secret-shaped
values are refused, because POP packages get handed to other agents.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import sys
from datetime import date
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
TEMPLATES = [
    "ASANA_EXPORT_TEMPLATE.md", "BUILD_GUIDE_TEMPLATE.md",
    "EXECUTION_HANDOFF_TEMPLATE.md", "JTBD_TEMPLATE.md",
    "KPI_TRACKING_TEMPLATE.md", "PRD_TEMPLATE.md",
    "PROJECT_MASTER_DOC_TEMPLATE.md", "PROJECT_OVERVIEW_TEMPLATE.md",
]
# Backend names the skill used to invoke that do not exist as installed
# skills. If any reappears as a bare invocation, validate fails.
DANGLING_REFS = [
    "jtbd-builder", "context-engine", "gtm-architect", "skill-creator",
    "proposal-builder-v2", "jev-memory", "jev-skill-select",
    "jev-compaction", "jev-model-routing", "jev-setup", "asana_get_task",
]
REQUIRED_INTAKE = ["project_name", "owner", "outcome", "pnl_owner"]
PHASES = ["PreD", "D1", "D2", "D3", "D4"]
PHASE_NAMES = {"PreD": "PreD — Prepare", "D1": "D1 — Design",
               "D2": "D2 — Develop", "D3": "D3 — Deploy", "D4": "D4 — Debug"}
NPAO_ORDER = {"N": 0, "A": 1, "P": 2, "O": 3}
SECRET_PATTERNS = [
    re.compile(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
]


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "project"


def find_secrets(text: str) -> bool:
    return any(p.search(text) for p in SECRET_PATTERNS)


# ---------------------------------------------------------------- validate
def validate(skill_dir: Path = SKILL_DIR) -> list[str]:
    problems: list[str] = []
    for name in TEMPLATES:
        path = skill_dir / "templates" / name
        if not path.is_file() or path.stat().st_size == 0:
            problems.append(f"missing or empty template: templates/{name}")
    if not (skill_dir / "scopes" / "personas.md").is_file():
        problems.append("missing scopes/personas.md")
    if not (skill_dir / "backend" / "pop.py").is_file():
        problems.append("missing backend/pop.py")
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        return problems + ["missing SKILL.md"]
    text = skill_md.read_text(encoding="utf-8")
    for ref in sorted(set(re.findall(r"`((?:templates|scopes|backend)/[^`]+)`", text))):
        ref_path = ref.split()[0].rstrip(".,)")
        if not (skill_dir / ref_path).exists():
            problems.append(f"SKILL.md references missing path: {ref_path}")
    for name in DANGLING_REFS:
        # A mention is fine in a "does not exist / if installed" note; a bare
        # invocation ("invoke `x`", "via `x`", "use `x`") is the defect.
        if re.search(rf"(?:invoke|via|use|run|call)\s+`{re.escape(name)}`", text, re.I):
            problems.append(f"SKILL.md invokes non-existent backend: {name}")
    # {{COMPANY_NAME}} is an intentional installation placeholder in the
    # distributed SKILL.md frontmatter; anywhere else it is unresolved.
    body = re.sub(r"\A---\n.*?\n---\n", "", text, count=1, flags=re.S)
    if "{{COMPANY_NAME}}" in body:
        problems.append("unresolved {{COMPANY_NAME}} placeholder in SKILL.md body")
    yaml_path = skill_dir / "skill.yaml"
    if yaml_path.is_file() and "{{COMPANY_NAME}}" in yaml_path.read_text(encoding="utf-8"):
        problems.append("unresolved {{COMPANY_NAME}} placeholder in skill.yaml")
    return problems


# ---------------------------------------------------------------- intake
INTAKE_TEMPLATE = {
    "project_name": "", "owner": "", "manager": "", "persona": "patrick",
    "outcome": "", "working_model": "",
    "tools": [{"name": "", "purpose": ""}],
    "current_knowledge": [], "knowledge_gaps": [],
    "end_users": [{"type": "", "count": "", "technical_level": ""}],
    "kpis": [{"name": "", "baseline": "", "target": "", "source": "", "cadence": "weekly"}],
    "milestones": [{"name": "", "date": "", "owner": ""}],
    "features": [{"name": "", "npao": "N", "phase": "D2"}],
    "tasks": [{"title": "", "phase": "D2", "npao": "N", "done_when": "", "subtasks": []}],
    "tech_stack": {"production": [], "development": [], "data_resources": []},
    "pnl_owner": "",
    "venture": {"the_100": "", "the_0": "", "the_1": ""},
    "options": {"prd": False, "overview": False, "asana_csv": True},
}


def load_intake(path: Path) -> dict:
    raw = path.read_text(encoding="utf-8")
    if find_secrets(raw):
        raise ValueError("intake contains a secret-shaped value; POP packages "
                         "are handed to other agents — remove it and point to "
                         "the vault location instead")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("intake must be a JSON object")
    missing = [f for f in REQUIRED_INTAKE if not str(data.get(f, "")).strip()]
    if missing:
        raise ValueError("intake missing required field(s): " + ", ".join(missing)
                         + " (pnl_owner is a POP golden rule: never blank)")
    return data


def _list(value) -> list:
    return value if isinstance(value, list) else []


def _clean(items) -> list:
    return [i for i in _list(items) if i not in ("", None, {}, [])]


def derive_tasks(data: dict) -> list[dict]:
    tasks = [t for t in _clean(data.get("tasks")) if str(t.get("title", "")).strip()]
    if tasks:
        return tasks
    derived = [{"title": f"Close knowledge gap: {gap}", "phase": "PreD", "npao": "N",
                "done_when": "Gap answered with a sourced brief filed in the project folder",
                "subtasks": []} for gap in _clean(data.get("knowledge_gaps"))]
    derived += [
        {"title": "Design the working model end to end", "phase": "D1", "npao": "N",
         "done_when": "Working model documented and owner-approved", "subtasks": []},
        {"title": "Build the first working version", "phase": "D2", "npao": "N",
         "done_when": "Outcome demonstrable to the owner: " + str(data["outcome"]),
         "subtasks": []},
        {"title": "Deploy to its real users", "phase": "D3", "npao": "A",
         "done_when": "Live surface verified as a test user, not just a 200", "subtasks": []},
        {"title": "Debug pass and KPI baseline", "phase": "D4", "npao": "A",
         "done_when": "Known defects fixed or logged; KPI baseline recorded", "subtasks": []},
    ]
    return derived


def derive_kpis(data: dict) -> list[dict]:
    kpis = [k for k in _clean(data.get("kpis")) if str(k.get("name", "")).strip()]
    if kpis:
        return kpis
    return [{"name": "Outcome achieved", "baseline": "not yet true",
             "target": str(data["outcome"]), "source": "owner confirmation",
             "cadence": "weekly"}]


def sort_tasks(tasks: list[dict]) -> list[dict]:
    def key(t):
        phase = t.get("phase", "D2")
        return (PHASES.index(phase) if phase in PHASES else 2,
                NPAO_ORDER.get(str(t.get("npao", "N")).upper(), 0))
    return sorted(tasks, key=key)


# ---------------------------------------------------------------- artifacts
def _bullets(items, empty: str) -> str:
    items = _clean(items)
    return "\n".join(f"- {i}" for i in items) if items else f"- {empty}"


def intent_brief(d: dict, today: str) -> str:
    venture = d.get("venture") or {}
    lines = [f"# Intent Brief: {d['project_name']}", "",
             f"**Generated:** {today}  ", f"**Owner:** {d['owner']}  ",
             f"**Persona:** {d.get('persona', 'patrick')}", "",
             "## Outcome", "", str(d["outcome"]), "",
             "## Working model", "",
             str(d.get("working_model") or "To be walked through in the interview."), ""]
    if any(str(venture.get(k, "")).strip() for k in ("the_100", "the_0", "the_1")):
        lines += ["## One-must-act frame", "",
                  f"- **The 100:** {venture.get('the_100') or 'not framed yet'}",
                  f"- **The 0 (measured reality):** {venture.get('the_0') or 'not audited yet'}",
                  f"- **The 1 (working platform):** {venture.get('the_1') or 'not defined yet'}",
                  "", "Multipliers 2-99 stay NPAO-O until the 1 is reached.", ""]
    lines += ["## Already known", "", _bullets(d.get("current_knowledge"), "Nothing on file yet."),
              "", "## Knowledge gaps to research", "",
              _bullets(d.get("knowledge_gaps"), "None named; research step can run fast."), ""]
    return "\n".join(lines)


def jtbd_doc(d: dict, today: str) -> str:
    users = [u for u in _clean(d.get("end_users")) if str(u.get("type", "")).strip()]
    user_lines = "\n".join(
        f"- {u['type']}" + (f" ({u['count']})" if u.get("count") else "")
        + (f", technical level: {u['technical_level']}" if u.get("technical_level") else "")
        for u in users) or "- The owner, until end users are named in the interview."
    jobs = []
    for i, task in enumerate(sort_tasks(derive_tasks(d)), 1):
        jobs.append(f"### Job #{i}: {task['title']} [{str(task.get('npao', 'N')).upper()}]\n\n"
                    f"When this project is running, I want {task['title'][0].lower() + task['title'][1:]}, "
                    f"so I can move toward: {d['outcome']}\n\n"
                    f"**Done when:** {task.get('done_when') or 'owner confirms it works'}\n")
    return (f"# JTBD Document: {d['project_name']}\n\n**Generated:** {today}  \n"
            f"**Framework:** Jobs-to-be-Done (JTBD)\n\n---\n\n## 1. Overview\n\n"
            f"**Primary Job:** When the current state holds, I want {d['project_name']} "
            f"running, so I can say: {d['outcome']}\n\n**Target Users:**\n{user_lines}\n\n"
            f"---\n\n## 2. Jobs Catalog\n\n" + "\n".join(jobs))


def kpi_doc(d: dict, today: str) -> str:
    rows = "\n".join(
        f"| {k['name']} | {k.get('baseline') or 'TBD at baseline'} | {k.get('target') or 'TBD'} "
        f"| {k.get('source') or 'project records'} | {k.get('cadence') or 'weekly'} |"
        for k in derive_kpis(d))
    milestones = [m for m in _clean(d.get("milestones")) if str(m.get("name", "")).strip()]
    mrows = "\n".join(f"| {m['name']} | {m.get('date') or 'TBD'} | {m.get('owner') or d['owner']} "
                      f"| Not Started |" for m in milestones) or \
        f"| First working version | TBD | {d['owner']} | Not Started |"
    return (f"# KPI & Tracking: {d['project_name']}\n\n**Generated:** {today}  \n"
            f"**P&L Owner:** {d['pnl_owner']}\n\n## North-star outcome\n\n{d['outcome']}\n\n"
            f"## KPI tree\n\n| KPI | Baseline | Target | Source | Cadence |\n"
            f"|-----|----------|--------|--------|---------|\n{rows}\n\n"
            f"## Milestones\n\n| Milestone | Target Date | Owner | Status |\n"
            f"|-----------|-------------|-------|--------|\n{mrows}\n\n"
            "## Reporting cadence\n\nDaily during build, weekly once live; "
            "numbers come from the Source column, never from memory.\n")


def diagram(d: dict) -> str:
    tools = [t for t in _clean(d.get("tools")) if str(t.get("name", "")).strip()]
    lines = ["flowchart LR", f'    IN["Raw ask"] --> POP["POP: PAL + interview"]',
             '    POP --> PKG["Artifact package"]', '    PKG --> BUILD["Build Guide execution"]',
             f'    BUILD --> OUT["{str(d["outcome"])[:60]}"]']
    for i, tool in enumerate(tools):
        lines.append(f'    BUILD --> T{i}["{tool["name"]}"]')
    return "\n".join(lines) + "\n"


def master_doc(d: dict, today: str) -> str:
    tools = [t for t in _clean(d.get("tools")) if str(t.get("name", "")).strip()]
    tool_lines = "\n".join(f"- **{t['name']}** — {t.get('purpose') or 'purpose to confirm'}"
                           for t in tools) or "- No tools named yet; confirm in the interview."
    features = [f for f in _clean(d.get("features")) if str(f.get("name", "")).strip()]
    feature_lines = "\n".join(
        f"- {f['name']} [{str(f.get('npao', 'N')).upper()} · {f.get('phase', 'D2')}]"
        for f in features) or "- Feature list comes from the Build Guide tasks."
    stack = d.get("tech_stack") or {}
    first = sort_tasks(derive_tasks(d))[0]
    sections = [
        ("1. Overview", f"**Project Name:** {d['project_name']}\n\n{d.get('working_model') or d['outcome']}"),
        ("2. Project Goals (KPIs & Reporting)",
         f"**North-Star Outcome:** {d['outcome']}\n\nSee `02-kpi-tracking.md` for the KPI tree, "
         "execution metrics, and milestones."),
        ("3. KPI Reporting Framework",
         f"Reporting source per KPI is named in `02-kpi-tracking.md`; cadence daily in build, "
         f"weekly live.\n\n**Profit & Loss Ownership:** {d['pnl_owner']} takes credit and is "
         "accountable for success or failure."),
        ("4. Features", feature_lines),
        ("5. End Users", _bullets([u.get("type") for u in _clean(d.get("end_users"))],
                                  "Owner first; name end users in the interview.")),
        ("6. Tech Stack",
         f"**Production:** {', '.join(_clean(stack.get('production'))) or 'to be decided in D1'}\n\n"
         f"**Development:** {', '.join(_clean(stack.get('development'))) or 'same as production until split'}\n\n"
         "**Key Sheet:** pointer to the vault location only — never secret values in this package.\n\n"
         f"**Data Resources:**\n{_bullets(stack.get('data_resources'), 'None named yet.')}\n\n"
         f"**Tools:**\n{tool_lines}"),
        ("7. Build Plan", "Phase-by-phase detail lives in `05-build-guide.md` "
                           "(PreD → D1 → D2 → D3 → D4, N→A→P→O inside each phase)."),
        ("8. Deployment Plan", "Deploy to the real surface, verify as a test user, keep the "
                                "previous version reachable for rollback, and name who has access "
                                "before anything goes live."),
        ("9. Testing Plan", "Embedded per phase in the Build Guide. For backend projects, run the "
                             "local-jev-backend-qa deterministic scan plus a live smoke test; a BLOCK "
                             "verdict means the definition of done is not met."),
        ("10. Tools & Scripts", tool_lines + "\n\n- **POP backend** — `backend/pop.py generate` "
                                             "regenerates this package from the intake JSON."),
        ("11. Documentation Needed", "- This package (owner: " + str(d["owner"]) + ")\n"
                                      "- CONTEXT.md, regenerated on every POP run for resume."),
        ("12. Next Steps", f"**First Necessity:** {first['title']} — done when: "
                            f"{first.get('done_when') or 'owner confirms'}."),
        ("13. Collaborators", f"- **Owner:** {d['owner']}\n- **Manager:** {d.get('manager') or 'none named'}"
                               f"\n- **P&L Owner:** {d['pnl_owner']}"),
        ("14. PRD", "Problem: " + str(d["outcome"]) + " is not true today. In scope: the Build "
                     "Guide tasks. Out of scope: anything NPAO-O until the Necessities land. "
                     "Success: the north-star outcome, measured by the KPI tree."),
    ]
    body = "\n\n---\n\n".join(f"## {title}\n\n{content}" for title, content in sections)
    return (f"# Project Master Doc: {d['project_name']}\n\n**Generated:** {today}  \n"
            f"**Status:** Draft  \n**Owner:** {d['owner']}\n\n---\n\n{body}\n")


def build_guide(d: dict, today: str) -> str:
    tasks = sort_tasks(derive_tasks(d))
    out = [f"# Build Guide: {d['project_name']}", "", f"**Generated:** {today}", ""]
    for phase in PHASES:
        phase_tasks = [t for t in tasks if t.get("phase", "D2") == phase]
        if not phase_tasks:
            continue
        out += [f"## {PHASE_NAMES[phase]}", ""]
        for task in phase_tasks:
            out.append(f"- [ ] **{task['title']}** [{str(task.get('npao', 'N')).upper()}]")
            out.append(f"  - Done when: {task.get('done_when') or 'owner confirms it works'}")
            for sub in _clean(task.get("subtasks")):
                out.append(f"  - [ ] {sub}")
            out.append(f"  - [ ] Test: verify \"{task['title']}\" on the real surface")
        out.append("")
    return "\n".join(out)


def handoff(d: dict, today: str) -> str:
    first_tasks = [t for t in sort_tasks(derive_tasks(d))
                   if str(t.get("npao", "N")).upper() in ("N", "A")][:5]
    task_lines = "\n".join(f"{i}. {t['title']} — done when: {t.get('done_when') or 'owner confirms'}"
                           for i, t in enumerate(first_tasks, 1))
    return f"""# Execution Handoff: {d['project_name']}

**Generated:** {today}
**Owner:** {d['owner']} · **P&L Owner:** {d['pnl_owner']}

## Execution context

POP produced this package from the intake. Outcome: {d['outcome']}
Full detail: `04-project-master-doc.md`, tasks: `05-build-guide.md`.

## The execution prompt

Build {d['project_name']} starting with these Necessity/Accelerator tasks,
in order, checking each off in the Build Guide as it completes:

{task_lines}

## Guardrails

- **Hard stops:** delete files · expose secrets · push to production
  without instruction · write to Asana (v1) · send external messages ·
  destructive DB commands.
- **Confirm first:** batch ops over 10 records · writes to production
  systems · anything outside the Build Guide task list · sub-skill builds.
- **Autonomous:** read files/APIs · write new files to the project folder ·
  run tests · fill templates · generate artifacts.

## Abort conditions

Stop and escalate to {d['owner']} when a task needs a secret, a spend, a
legal/external send, or a decision the intake does not answer.

## Handoff chain

POP (this package) → executing agent → owner review. Say "context flash"
in a future session to resume from CONTEXT.md.
"""


def prd_doc(d: dict, today: str) -> str:
    return (f"# PRD: {d['project_name']}\n\n**Generated:** {today}\n\n"
            f"## Problem\n\n{d['outcome']} — not true today.\n\n"
            f"## Solution\n\n{d.get('working_model') or 'See the Master Doc working model.'}\n\n"
            "## In scope\n\nThe Build Guide Necessity and Accelerator tasks.\n\n"
            "## Out of scope\n\nNPAO-O multipliers until the core works.\n\n"
            "## Success criteria\n\nThe KPI tree in `02-kpi-tracking.md` hitting target.\n\n"
            "## Risks\n\n" + _bullets(d.get("knowledge_gaps"), "No named risks; revisit after D1.") + "\n")


def overview_doc(d: dict, today: str) -> str:
    return (f"# Project Overview: {d['project_name']}\n\n**Generated:** {today} · "
            f"**Owner:** {d['owner']}\n\n## What and why\n\n{d['outcome']}\n\n"
            f"## How it runs\n\n{d.get('working_model') or 'See the Master Doc.'}\n\n"
            f"## Accountability\n\nP&L owner: {d['pnl_owner']}.\n")


def asana_csv(d: dict) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["Task Name", "Section", "Description", "Assignee"])
    for task in sort_tasks(derive_tasks(d)):
        writer.writerow([task["title"], PHASE_NAMES.get(task.get("phase", "D2"), "D2"),
                         f"[{str(task.get('npao', 'N')).upper()}] Done when: "
                         f"{task.get('done_when') or 'owner confirms'}", d["owner"]])
    return buf.getvalue()


def context_md(d: dict, today: str, artifacts: list[str]) -> str:
    first = sort_tasks(derive_tasks(d))[0]
    return (f"# CONTEXT: {d['project_name']}\n\n**Last POP run:** {today}  \n"
            f"**Owner:** {d['owner']} · **P&L Owner:** {d['pnl_owner']}\n\n"
            f"## Outcome\n\n{d['outcome']}\n\n## Artifacts\n\n"
            + "\n".join(f"- {a}" for a in artifacts)
            + f"\n\n## First Necessity\n\n{first['title']} — done when: "
              f"{first.get('done_when') or 'owner confirms'}\n\n"
              "Resume: read this file plus state.json, then continue the Build Guide "
              "from the first unchecked task.\n")


# ---------------------------------------------------------------- generate
def generate(data: dict, out_dir: Path, force: bool = False,
             today: str | None = None) -> list[str]:
    today = today or date.today().isoformat()
    if out_dir.resolve() == SKILL_DIR.resolve() or SKILL_DIR in out_dir.resolve().parents:
        raise ValueError("refusing to generate inside the skill directory")
    if out_dir.exists() and any(out_dir.iterdir()) and not force:
        raise ValueError(f"{out_dir} exists and is not empty; pass --force to overwrite")
    out_dir.mkdir(parents=True, exist_ok=True)
    options = data.get("options") or {}
    files = {
        "00-intent-brief.md": intent_brief(data, today),
        "01-jtbd.md": jtbd_doc(data, today),
        "02-kpi-tracking.md": kpi_doc(data, today),
        "03-architecture.mmd": diagram(data),
        "04-project-master-doc.md": master_doc(data, today),
        "05-build-guide.md": build_guide(data, today),
        "06-execution-handoff.md": handoff(data, today),
    }
    if options.get("prd"):
        files["07-prd.md"] = prd_doc(data, today)
    if options.get("overview"):
        files["08-project-overview.md"] = overview_doc(data, today)
    if options.get("asana_csv", True):
        files["asana-tasks.csv"] = asana_csv(data)
    artifacts = sorted(files)
    files["CONTEXT.md"] = context_md(data, today, artifacts)
    state = {"project_name": data["project_name"], "slug": slugify(data["project_name"]),
             "owner": data["owner"], "pnl_owner": data["pnl_owner"],
             "outcome": data["outcome"], "generated": today, "artifacts": artifacts,
             "intake": data}
    files["state.json"] = json.dumps(state, indent=2) + "\n"
    manifest = {name: hashlib.sha256(content.encode()).hexdigest()
                for name, content in sorted(files.items())}
    files["manifest.json"] = json.dumps(manifest, indent=2) + "\n"
    for name, content in files.items():
        if find_secrets(content):
            raise ValueError(f"generated {name} would contain a secret-shaped value; aborting")
    for name, content in files.items():
        (out_dir / name).write_text(content, encoding="utf-8")
    return sorted(files)


def flash(project_dir: Path) -> str:
    context = project_dir / "CONTEXT.md"
    if not context.is_file():
        raise ValueError(f"no CONTEXT.md in {project_dir}; run generate first")
    return context.read_text(encoding="utf-8")


# ---------------------------------------------------------------- cli
def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="pop", description="POP skill backend")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("validate", help="check the skill package")
    gen = sub.add_parser("generate", help="intake JSON -> artifact package")
    gen.add_argument("--intake", required=True)
    gen.add_argument("--out", required=True)
    gen.add_argument("--force", action="store_true")
    fl = sub.add_parser("flash", help="print persisted project context")
    fl.add_argument("--project", required=True)
    sub.add_parser("intake", help="print the intake JSON template")
    args = parser.parse_args(argv)
    try:
        if args.command == "validate":
            problems = validate()
            if problems:
                print("POP validate: FAIL")
                for problem in problems:
                    print(f"  - {problem}")
                return 1
            print("POP validate: PASS (templates, personas, references, placeholders)")
            return 0
        if args.command == "generate":
            data = load_intake(Path(args.intake))
            written = generate(data, Path(args.out), force=args.force)
            print(f"POP generate: {len(written)} files -> {args.out}")
            for name in written:
                print(f"  - {name}")
            return 0
        if args.command == "flash":
            print(flash(Path(args.project)))
            return 0
        if args.command == "intake":
            print(json.dumps(INTAKE_TEMPLATE, indent=2))
            return 0
    except (ValueError, json.JSONDecodeError, OSError) as exc:
        print(f"POP error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
