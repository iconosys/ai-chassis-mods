# Contributing to ai-chassis-mods

Thanks for helping. This repository is public, so read the rule on secrets below before your first
commit. For anything larger than a small fix, open an issue first.

## Setup

You need Claude Code (`claude`), Python 3.11 or later, [pre-commit](https://pre-commit.com/) and
[gitleaks](https://github.com/gitleaks/gitleaks#installing).

```sh
bash .githooks/install.sh
```

This installs the pre-commit and pre-push hooks from `.pre-commit-config.yaml`, including the
gitleaks secret scan.

The `public-repo-name-check` hooks are the maintainer's publication check and need a tool that is
not part of this repository. Without it, skip them by id:

```sh
SKIP=public-repo-name-check git commit
SKIP=public-tree-scrub git push
```

## Checks

Run these before you push. CI runs them too.

```sh
claude plugin validate .
claude plugin test plugins/ai-harness
claude plugin test plugins/gmail-inbox
claude plugin test plugins/compact-guard
claude plugin test plugins/codex-runs
python3 scripts/check_allowlist.py plugins/ai-harness plugins/codex-runs
```

When you add a hook, a `$` call or an environment read to a plugin, add it to that plugin's
`ALLOWLIST.toml` in the same commit. Keep every `$` call in the plugin's `hooks/register.ts`.

The `ai-harness` and `codex-runs` plugins keep test fixtures in `plugins/<name>/hooks/tests/fixtures/`. Each
`<name>.json` has a `<name>.json.ts` twin that holds `export default ` followed by the same JSON and
a `;`, because the test kit loads modules, not JSON. Change both together.

## Versions

A change to a shipped file under `plugins/<name>/` must raise that plugin's `version` in
`plugins/<name>/.claude-plugin/plugin.json`: a new feature by a minor step, anything else by a
patch. `plugin-release.json` lists the shipped paths and the test files that do not count. The
marketplace entries carry no version.

## No secrets

Never commit credentials, tokens, private keys, `.env` files or private data. The gitleaks hook
refuses a commit that matches a secret pattern; do not bypass it. If you committed a secret by
mistake, rotate it first, then tell the maintainer. Removing it from history does not make it safe
again.

## Tests

Test behaviour through the plugin's real entry point, `$` and its hooks, rather than one function
at a time.

## Pull requests

Keep each commit to one logical change. Describe what changed and how you checked it. By
contributing you agree that your work is released under the [MIT license](LICENSE).
