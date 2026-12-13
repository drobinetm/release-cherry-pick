# Merge requests and generated docs

# Merge requests

Every MR description is a professional summary: a title, the branch facts (task, source branch, release branch, target), a bullet list of **what it resolves**, the scope of the release (owned and shared files, migrations and seeders taken along), the dependencies and, when conflicts were settled automatically, the files and decisions a person must review. **It never names the model, the agent or the provider.**

- **Language:** `release.mrLanguage` (`"en"` by default, `"es"`), asked by `config --init`. It applies to every section and to the generated summary.
- **Title:** `--title PB-123="Centralize reminders"` (repeatable) gives the task's title; without it the title comes from the branch name. Write it in the MR's language.
- **Stacked MRs:** when a task needs code another task of the run adds, the base is released first and the dependent MR targets the base's release branch ("Depends on" lists the MRs to merge first). GitLab retargets it to the base branch when the MR below is merged.

## AGENTS.md and RPD.md

At the end of `release` you're asked once about the two documents, looking at the current directory (each file is checked on its own; the tool's file is `RPD.md`, the *Release Process Document*):

| AGENTS.md / RPD.md | Question | Result |
|---|---|---|
| neither exists | `Generate AGENTS.md and RPD.md?` | both are created |
| both exist | `Modify AGENTS.md and RPD.md?` (default no) | both are updated with this run's data |
| only one exists | e.g. `Modify AGENTS.md and generate RPD.md?` | the missing one is created, the existing one updated |

Existing files are never overwritten. The tool only owns the part between `<!-- release-cherry-pick:start -->` and `<!-- release-cherry-pick:end -->`: it's replaced in place on every run (running twice doesn't duplicate anything) and, in a file that doesn't have the markers yet, appended at the end — everything you wrote stays as it is. If the markers are unbalanced the file is left untouched and a warning explains why.

[← Back to the documentation index](README.md)
