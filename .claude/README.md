# .claude/ — vendored ECC toolkit (project-scoped)

Installed from [affaan-m/ECC](https://github.com/affaan-m/ECC) with
`install.sh --target claude-project --no-hooks`, then pruned to Ascend's stack
(TypeScript · Node/Express · Next.js/React · Postgres · Redis). `AGENTS.md` at the
repo root stays the ONE instruction file; where ECC guidance conflicts with it,
`AGENTS.md` wins.

| Folder | What's here |
|---|---|
| `skills/` | 47 skills: tdd-workflow, verification-loop, e2e-testing, security-review, security-scan, postgres-patterns, database-migrations, backend-patterns, frontend-patterns, react-*, api-design, contract-first, deployment-patterns, docker-patterns, inventory-demand-planning, returns-reverse-logistics, production-audit, … |
| `agents/` | 25 subagents: planner, architect, tdd-guide, code-reviewer, typescript-reviewer, react-reviewer, security-reviewer, database-reviewer, e2e-runner, build-error-resolver, performance-optimizer, silent-failure-hunter, … |
| `commands/` | 22 slash commands: /plan, /feature-dev, /code-review, /review-pr, /quality-gate, /security-scan, /test-coverage, /build-fix, /prp-*, /orch-* |
| `rules/ecc/` | common + typescript + react + web rule packs |
| `ecc/install-state.json` | installer receipt (lists the full install before pruning) |

Deliberately **not** installed: ECC hooks (they auto-run scripts on every tool
call — opt in later with `--enable-hooks` if wanted), ECC's `settings.json`
(it disables commit co-author attribution), and skills/agents for other
languages and unrelated domains (Django, Kotlin, Laravel, homelab, crypto, …).

Re-sync: `git clone https://github.com/affaan-m/ECC /tmp/ecc && cd <repo> &&
/tmp/ecc/install.sh --target claude-project --no-hooks --modules
rules-core,agents-core,commands-core,workflow-quality,framework-language,database,security`,
then re-apply the prune above.
