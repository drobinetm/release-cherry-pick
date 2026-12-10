#!/usr/bin/env bash
# Creates a disposable local sandbox to exercise release-cherry-pick without touching any real repo:
#   origin.git  bare repo that stands in for GitLab
#   work/       clone where the tool is run (config has autoCreateMR: false, so no push or GitLab API calls)
#   config/     the tool's config for the sandbox project (instead of ~/.release-cherry-pick)
# Usage: bash scripts/sandbox/make-sandbox.sh [sandbox-dir]   (default: $TMPDIR/release-cherry-pick-sandbox)
set -e
TOOL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
ROOT="${1:-${TMPDIR:-/tmp}/release-cherry-pick-sandbox}"
rm -rf "$ROOT" && mkdir -p "$ROOT" && ROOT="$(cd "$ROOT" && pwd)" && cd "$ROOT"

git init -q --bare -b main origin.git
git clone -q origin.git work 2>/dev/null
cd work
git config user.name "Sandbox"
git config user.email "sandbox@example.com"
git config core.autocrlf false

commit() { git add . && git commit -qm "$1"; }

echo "base" > app.txt && echo "a" > shared.txt
commit "init" && git branch -M staging && git push -q -u origin staging

# PB-100: normal case (2 tagged commits + 1 untagged one that must NOT be picked)
git checkout -qb feature/PB-100-list-user staging
echo "list user" > pb100.txt && commit "[PB-100] add list user"
echo "wip" > noise.txt && commit "untagged commit"
echo "list user v2" > pb100.txt && commit "[PB-100] fix list user"
git push -q -u origin feature/PB-100-list-user

# PB-I200: normal hotfix
git checkout -qb hotfix/PB-I200-favicon staging
echo "favicon" > favicon.txt && commit "[PB-I200] fix favicon"
git push -q -u origin hotfix/PB-I200-favicon

# PB-300: real conflict (touches shared.txt, which staging later changes differently)
git checkout -qb feature/PB-300-conflict staging
echo "b-from-feature" > shared.txt && commit "[PB-300] change shared"
git push -q -u origin feature/PB-300-conflict

# PB-400: already applied to staging another way (empty cherry-pick -> SKIPPED)
git checkout -qb feature/PB-400-already staging
echo "same fix" > pb400.txt && commit "[PB-400] same fix"
git push -q -u origin feature/PB-400-already

# PB-500: two branches with the same task ID (tool must ask which one)
git checkout -qb feature/PB-500-one staging
echo 1 > pb500.txt && commit "[PB-500] one" && git push -q -u origin feature/PB-500-one
git checkout -qb feature/PB-500-two staging
echo 2 > pb500.txt && commit "[PB-500] two" && git push -q -u origin feature/PB-500-two

# feature/refactor: no task ID in the name (tool must warn and skip it)
git checkout -qb feature/refactor staging
echo "refactor" > refactor.txt && commit "refactor something"
git push -q -u origin feature/refactor

# staging moves on: conflicts with PB-300 and already contains PB-400's change
git checkout -q staging
echo "b-from-staging" > shared.txt && echo "same fix" > pb400.txt
commit "staging moves on" && git push -q origin staging

# PB-600: local-only source branch (deliberately not pushed to origin)
git checkout -qb feature/PB-600-local-only staging
echo "local source" > pb600.txt && commit "[PB-600] local-only fix"

# PB-610: local copy is behind origin (a teammate pushed a second commit); the tool must ask which
# version to release (default: origin's, which has both commits)
git checkout -qb feature/PB-610-stale-local staging
echo "first" > pb610.txt && commit "[PB-610] first part"
echo "second" > pb610b.txt && commit "[PB-610] second part"
git push -q -u origin feature/PB-610-stale-local && git reset -q --hard HEAD~1

# PB-700: the fix was committed without the "[PB-700]" tag (nothing is found by message); it can
# only be released by giving its hash (--commits, "[+hash]" in the task file, or the prompt)
git checkout -qb feature/PB-700-untagged staging
echo "redirect fixed" > pb700.txt && commit "fix login redirect"
git push -q -u origin feature/PB-700-untagged

# PB-800 / PB-810: PB-810 builds on PB-800 (not on staging) and on an untagged helper commit, so it
# conflicts alone; releasing it asks about the dependencies (try --with-dependencies / --no-dependencies)
git checkout -qb feature/PB-800-base staging
echo "base module" > module.txt && commit "[PB-800] add module"
git push -q -u origin feature/PB-800-base
git checkout -qb feature/PB-810-child staging
echo "base module" > module.txt && commit "[PB-800] add module"
echo "helper" >> module.txt && commit "tweak module helper"
echo "child" >> module.txt && commit "[PB-810] use module"
git push -q -u origin feature/PB-810-child

# PB-820 / PB-830: each needs the other (a dependency cycle) -> both end BLOCKED
git checkout -qb feature/PB-820-cycle-a staging
echo "f" > cyc-f.txt && commit "[PB-820] add f"
echo "g" > cyc-g.txt && echo "f2" >> cyc-f.txt && commit "[PB-830] add g, extend f"
echo "g2" >> cyc-g.txt && commit "[PB-820] extend g"
git push -q -u origin feature/PB-820-cycle-a
git checkout -qb feature/PB-830-cycle-b staging
echo "f" > cyc-f.txt && commit "[PB-820] add f"
echo "g" > cyc-g.txt && echo "f2" >> cyc-f.txt && commit "[PB-830] add g, extend f"
git push -q -u origin feature/PB-830-cycle-b
git checkout -q staging

# The tool keeps its config outside the project (see src/config/loader.js); the sandbox's copy goes
# in $ROOT/config instead of the real ~/.release-cherry-pick. Written through saveConfig so the file
# gets the same per-project name the tool computes.
CONFIG_JSON='{
  "git": { "stagingBranch": "staging", "branchPrefix": { "feature": "feature/", "hotfix": "hotfix/", "release": "release/" } },
  "gitlab": { "host": "" },
  "ai": { "enabled": false, "provider": "", "apiKey": "", "model": "", "baseURL": "" },
  "release": { "autoCreateMR": false, "mrTitleFormat": "[{taskId}] {description}", "defaultReviewers": [], "defaultAssignees": [], "mrSquash": true, "mrRemoveSourceBranch": true }
}'
node -e "
process.env.RELEASE_CHERRY_PICK_CONFIG_DIR = process.argv[2];
const loader = require(process.argv[1] + '/src/config/loader');
loader.saveConfig(JSON.parse(process.argv[3]));
console.log('Sandbox config: ' + loader.getConfigPath());
" "$TOOL_DIR" "$ROOT/config" "$CONFIG_JSON"

# Branch list file for the -f/--file input path
cat > tasks.txt <<'EOF'
*PB-100*: Listar usuarios
*PB-I200*: Favicon incorrecto
*PB-300*: Cambio con conflicto
*PB-400*: Fix ya aplicado
*PB-500*: Dos ramas con el mismo ID
EOF

# Keep the untracked sandbox files out of git status
printf 'tasks.txt\nrelease-summary.md\nAGENTS.md\nRPD.md\n' >> .git/info/exclude

echo "Sandbox ready: $(pwd)"
