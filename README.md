# PrairieLearn Navigator

A prototype VS Code extension that provides definitions and inlay hints for PrairieLearn assessments and questions.

This extension is still experimental and may change or break.

## Features

- Diagnostics for course files: PrairieLearn schema validation for a chosen
  PrairieLearn version; missing, incomplete, duplicate, and unused questions;
  question directories PrairieLearn can't load for lack of an `info.json`;
  unused tags and assessment sets; tags a question uses, and assessment sets
  an assessment uses, that `infoCourse.json` doesn't define; and every file a
  course names that doesn't
  exist (see the
  [rules](packages/cli/README.md#rules)).
- For every one of those file references:
  - **jump to the file**: go-to-definition and Ctrl/Cmd-click;
  - **find its uses**: Find All References on a reference or inside the
    referenced file, a "N uses" CodeLens at the top of referenced files, and
    **PrairieLearn: Find Uses of File** in the explorer's context menu (works
    for images too).
- Tags in a question's `info.json` show their color, as PrairieLearn draws the
  badge, and description on hover, and go-to-definition jumps to the tag in
  `infoCourse.json`. An undefined tag has a quick fix that adds it there.
  Rename Symbol (F2) on a defined tag renames it in `infoCourse.json`, every
  question, and `.pl-navigator.jsonc` suppressions; the CLI's `tag rename`
  does the same.
  Find All References on a defined tag, from its definition or a question,
  lists its definition and every question that uses it.
- Assessment sets get the same: hovering an assessment's `set` shows the
  badge PrairieLearn draws for the assessment (the set's abbreviation and the
  assessment's number, in the set's color) and the set's heading, and
  go-to-definition jumps to the set in `infoCourse.json`. An undefined set has
  a quick fix that adds it there. Rename Symbol (F2) and Find All References
  on a defined set, from its definition or an assessment, cover its
  definition and every assessment; renaming also updates suppressions, and
  the CLI's `assessment-set rename` does the same.
  An assessment's `set` completes the course's sets and PrairieLearn's
  defaults.
- Add a question, tag, assessment set, or assessment with the **PrairieLearn:
  Add** commands, from the Command Palette or the Explorer's context menu, or
  with `prairielearn-navigator <noun> add`.
- When a question directory, or an ancestor containing questions, is moved
  within `questions/` in VS Code, offer to update all affected assessment IDs,
  alternative IDs, and question templates as part of the same operation.
  Directories under `questions/` that the move leaves empty are removed.
- Questions, tags, assessment sets, and assessments can be removed from the
  CLI or the Explorer's **PrairieLearn: Remove** menu. Semantic references and
  diagnostic suppressions are updated unless that is disabled; native
  question-folder deletion offers the same reference workflow as a move.
- Preview or apply the same semantic QID reference updates from the CLI with
  `prairielearn-navigator qid rename`.
- Completions, code lenses, and quick fixes that create missing files, ignore
  one diagnostic occurrence in a file, or open that rule's severity setting.
- UUID completions in PrairieLearn info files, generated with `uuidgen` by
  default, plus quick fixes for a missing or invalid root `uuid` field.
- Editor-title buttons for switching between a question's `question.html`,
  `info.json`, and `server.py`. The current or missing source file remains
  visible but is disabled.

Assessment question and alternative IDs beginning with `@`, such as
`@lv-calc1/ch3-derivatives/3.16`, are recognized as shared PrairieLearn
questions. They are excluded from local missing-file checks, file navigation,
and local question usage counts. Duplicate-ID checks still apply. Shared
questions' existence and accessibility are not checked, and browser previews
are not yet supported.

### Settings

Set these in `.vscode/settings.json`. They take precedence over the course's
[`.pl-navigator.jsonc`](packages/cli/README.md#configuration), which the CLI
also reads. User-level settings rank below that file.

| Setting | |
| --- | --- |
| `prairielearn-navigator.plVersion` | `latest` (default), a date (`YYYY-MM-DD`), or a commit sha |
| `prairielearn-navigator.schemaCacheDir` | Schema cache, relative to the workspace folder. Default: the extension's storage |
| `prairielearn-navigator.uuidCommand` | Shell command for UUID completions. It must print one UUID. Default: `uuidgen` |
| `prairielearn-navigator.updateReferencesOnRename` | `prompt` (default), `always`, or `never` for automatic reference updates after question-folder renames |
| `prairielearn-navigator.updateReferencesOnRemove` | `prompt` (default), `always`, or `never` for reference and suppression cleanup during removal |
| `prairielearn-navigator.rules` | Rule id → `off` / `info` / `warning` / `error` |
| `prairielearn-navigator.diagnostics.<rule-id>` | Dedicated severity dropdown for every [built-in rule](packages/cli/README.md#rules): `default` / `off` / `info` / `warning` / `error`. A non-default named setting overrides the `rules` object. |
| `prairielearn-navigator.excludes` | Glob patterns of files never to check, relative to the workspace folder. Adds to the course file's `excludes` rather than replacing them. |

The older `unusedQuestions`, `unusedTags`, `unusedAssessmentSets`, and
`missingQuestionInfo` setting names remain supported as aliases. The uniform
`diagnostics.*` setting takes precedence when both specify a severity in the
same scope.

Every PrairieLearn Navigator diagnostic offers **Ignore this violation in this
file**, which adds a suppression to `.pl-navigator.jsonc`, and **Configure
severity for …**, which opens that rule's dropdown in VS Code Settings.
Suppressions use semantic identifiers when available—question ids, tag names,
and assessment-set names—and fall back to exact message/occurrence matching.
Unused questions, tags, and assessment sets offer the same shared removal
commands; undefined tags and assessment sets can be added to `infoCourse.json`.

Run **PrairieLearn: Reload Schemas and Config** to retry downloads after going
back online. Run **PrairieLearn: Clear Schema Cache** to remove downloaded
schemas and fetch fresh copies as diagnostics need them.

## CLI

The extension's diagnostics are also published as a CLI,
[`@sybelblue/prairielearn-navigator`](packages/cli/README.md), so a course
repo can fail CI on them:

```sh
npx -y @sybelblue/prairielearn-navigator check --format github
```

To update references after explicitly renaming one or more QIDs, preview the
changes first and then apply them with `--write`:

```sh
npx -y @sybelblue/prairielearn-navigator qid rename old new topic/one unit/one
npx -y @sybelblue/prairielearn-navigator qid rename --write old new topic/one unit/one
```

This command changes semantic QID references only; it never moves question
directories or infers moves made by Git or shell tools.

See [packages/cli/README.md](packages/cli/README.md) for options and a GitHub
Actions example.

The npm package also has a typed, headless
[`createQuestionFileResolver`](packages/cli/README.md#library-api) API for
applications that need normalized question-local, inherited-template, and
course-level file usage without invoking the CLI.

## Elements and automatic analysis

Custom element tags in `question.html` support F12 and Ctrl/Cmd-click to the
controller declared in `elements/<name>/info.json`, falling back to that metadata
file. Built-in tags link to documentation. Element metadata and controllers show
direct opening-tag usage counts and Find References; extension counts describe
uses of their host element. Inherited question templates are tracked by the
headless dependency resolver rather than added to direct source counts.

Course elements that shadow a built-in name or alias produce an error by default.
Configure `rules.element-shadows-builtin` in `.pl-navigator.jsonc`, or the
corresponding diagnostic severity setting, to change this policy. Built-in names
and documentation are cached for the configured PrairieLearn version alongside
schemas. If that catalog is unavailable, collision checks and built-in docs links
are skipped with one warning; custom element features continue working.
Failed or partial catalog loads retry after five minutes. **Reload Schemas**
clears the in-memory caches to retry sooner.

These VS Code settings have user, workspace, and folder scope:

| Setting (`prairielearn-navigator.` prefix) | Default |
| --- | --- |
| `elementAnalysis.enabled` | `true` |
| `analysis.maxFileLines` | `10000` |
| `analysis.maxFileSizeKB` | `1024` (UTF-8 KiB) |

The element switch covers element navigation, documentation, usage analysis,
shadowing checks, and existing element-specific file checks. General JSON syntax
and schema validation remain available. The limits protect all automatic
Navigator content analysis. Exceeding either limit pauses analysis for that file;
`0` disables an individual limit. Equality is allowed.

Opening a skipped file shows a nonmodal warning with **Analyse Anyway** and
**Open Settings**. The override lasts through edits and saves until the last tab
for that file closes or VS Code reloads. It does not alter settings, enable
diagnostics for excluded files, or bypass the element switch. **PrairieLearn: Analyse File Anyway** also
restores analysis after dismissing a warning. The status bar lists background
skips; usage counts are marked incomplete and unsupported cross-file diagnostics
are suppressed while inputs are missing. `excludes` suppresses diagnostics;
navigation and semantic reference counts still work with excluded files.

Excluded files still contribute references used to check other files and remain
subject to the automatic-analysis limits. If an excluded archive assessment is
too large to read, the index stays incomplete: ignoring its unknown references
could falsely report questions as unused. Select it from the status bar to open
it and choose **Analyse Anyway**, or raise the folder/workspace limits (use `0`
to disable a limit) for a persistent configuration change.

These controls apply only to the editor. Explicit CLI and library calls perform
full analysis, and editor rename/removal commands build complete reference data
before planning edits.

## Development

Common commands are in the [Makefile](Makefile). Run `make help` to list them:

```sh
make install     # npm ci
make test-all    # lint, CLI tests (Vitest), extension tests (VS Code)
make package     # build a .vsix
make check ARGS="path/to/course"   # run the CLI against a course
```

`PL_NAVIGATOR_PERF_BASE_REF=<pre-change-revision> npm run test:perf` compares
cold reference indexing, retained heap, and warm edits against the specified
Git revision using an isolated 10,000-question fixture. The baseline is required;
choose the commit before the feature or regression being measured. It enforces 20%
additional cold-index time, 64 MiB additional heap, and a 16 ms warm-edit p95.

To try every feature, run the **Run Extension (Demo Course)** launch
configuration (F5 in the Run and Debug view). It opens
[demo/course](demo/course), a small course with deliberate problems, and its
[TOUR.md](demo/course/TOUR.md). This repo's own
[.vscode/settings.json](.vscode/settings.json) excludes `demo/` and the
broken test fixtures, so they don't fill the Problems panel while you work on
the extension itself.

### Adding a rule

Other rules live in [src/core/rules/registry.ts](src/core/rules/registry.ts). Each
rule id maps to an ordered list of `[plVersionRange, courseRelativeGlob, impl]`
entries, and for each file the first entry that matches both runs.
Version ranges compare dates, e.g. `">=2025-04-17"`. When PrairieLearn changes,
add a newer entry above the old one instead of editing it. Also add a new rule
id to [schemas/pl-navigator.schema.json](schemas/pl-navigator.schema.json); a
test checks the two agree.

Every JSON field and element attribute that names a file is one entry in
[src/core/references/specs.ts](src/core/references/specs.ts). Each entry gets
its existence rule, jump-to-file, and uses from that table, so adding a
reference is one entry there plus its rule id in the config schema. Tests
check every entry has a registered rule, a schema entry, and a fixture.

## Releasing

The extension and the npm CLI (`@sybelblue/prairielearn-navigator`) share one
version. To release, put your notes under `## [Unreleased]` in
[CHANGELOG.md](CHANGELOG.md), then run:

```sh
make publish patch   # or: minor / major
```

This:

1. Checks you're on a clean `main` that matches `origin/main`, and runs lint
   and all tests.
2. Bumps both `package.json` files, dates the CHANGELOG entry, commits, tags
   `vX.Y.Z`, and pushes.
3. Creates the GitHub release, which runs
   [publish-npm.yml](.github/workflows/publish-npm.yml) to stage the CLI on
   npm (with provenance), and waits for that run.
4. Opens your npmjs.com Staged Packages page so you can review and approve the
   version with 2FA. The script then waits for `quit` or `check published`;
   the latter verifies the version is public before continuing.
5. Dispatches [publish-vscode.yml](.github/workflows/publish-vscode.yml), which
   packages the tagged commit and publishes it to the Marketplace with trusted
   publishing (no personal access token), and waits for that run. This happens
   **only once the npm version is public**, and the workflow checks again.

Use `make publish patch DRY_RUN=1` to run the checks and print the release
steps without changing anything.

If a step after the push fails, the tag and GitHub release already exist but
the extension isn't published. Fix the problem (for a failed workflow, rerun it
with `gh run rerun <id>`), then run `make publish-vscode` while `package.json`
is still at the released version. It opens the staged npm version for approval
if needed, then dispatches the extension workflow after you confirm npm has made
the version public. If you chose
`quit` at the npm prompt, use this command when you're ready to resume; it
reopens the Staged Packages page unless the version is already public.

One-time setup:

- `gh auth login`
- Sign in to npmjs.com with 2FA enabled, needed to approve staged publishes
- On npmjs.com, the package's trusted publisher must be GitHub Actions,
  `SybelBlue/prairielearn-navigator`, workflow `publish-npm.yml`, environment
  `npm`, with stage-publish permission.
- On the Marketplace, the `sybelblue` publisher needs a trusted publishing
  policy for GitHub Actions: owner `SybelBlue`, repository
  `prairielearn-navigator`, workflow `publish-vscode.yml`, environment
  `vscode-marketplace`. The repository needs a `vscode-marketplace`
  environment too.
