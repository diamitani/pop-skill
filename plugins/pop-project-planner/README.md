# POP: Project Output Planner

POP turns a rough ask into a complete project plan.

Say "POP" or "start a project". It asks a few questions, researches the gaps, then writes an intent brief, a jobs-to-be-done document, a KPI framework, an architecture diagram, a project master doc, a build guide and an execution handoff with guardrails. A PRD, overview doc and task export are optional.

POP is instructions and templates. It collects no data and runs no code on your machine. The ChatGPT version also connects to a read-only server that returns the same text. If you connect Asana yourself, it can read a task (including any names or emails in it) as input, post a summary comment back on that task, and, only if you ask, create tasks. That is the only case where the skill sends anything to another service. It can also save the drafted documents and a short project record in your own project folder.

## Install

Claude Code:

```
/plugin marketplace add diamitani/pop-skill
/plugin install pop-project-planner@diamitani-pop
```
