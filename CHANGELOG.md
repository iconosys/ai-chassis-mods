# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and each plugin's version follows
[semantic versioning](https://semver.org/spec/v2.0.0.html). While a plugin's major version is 0, a
minor release may change its interface; a patch release only fixes defects and documentation.

## [Unreleased]

### Fixed

- `compact-guard` 0.3.1: a claimed request the mod did not run (the claim printed no request, or a
  running turn's hand-back failed) is closed as `failed` with the reason. It used to keep the
  claim's `consumed` verdict, which the library reads as a compaction still on its way.

### Added

- The `ai-chassis-mods` marketplace, with `ai-harness` 0.6.0, `gmail-inbox` 0.3.0 and
  `compact-guard` 0.3.0. The plugins moved here from a private marketplace, where they were
  `ai-harness` 0.5.0, `gmail-inbox` 0.2.0 and `compact-guard` 0.2.0. Commands, store keys and
  state file paths are unchanged.
- `scripts/check_allowlist.py`, which holds the `ai-harness` plugin to its `ALLOWLIST.toml`.
- `codex-runs` 0.1.0: the cx runs a session started, read from cx's `cx-run/v2` records and
  checked for liveness by `cx runs ls`, in a band row, the `/codex-runs` pane and toasts. Schema:
  `contracts/cx-runs.schema.json`.
