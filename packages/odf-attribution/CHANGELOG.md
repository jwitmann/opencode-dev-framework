# Changelog

<!-- markdownlint-disable MD024 --><!-- repeated bucket headings -->

Generated from conventional commits (`scripts/changelog.sh`).
Single source: CI publishes each version's section as the GitHub
release notes, so this file and the release page never diverge.

## [odf-attribution-v0.7.1] - 2026-12-16

### Features

- order-independent df-init-* registration (plan 53) ([`1ed4ddc`](https://github.com/jwitmann/opencode-dev-framework/commit/1ed4ddccffaf7b804ae048dcb9539a8cf0f87ccc))

### Documentation

- state the order-independent init registration contract (plan 53) ([`5d973be`](https://github.com/jwitmann/opencode-dev-framework/commit/5d973be9c40ca3978023d204510bc2d3b520f13a))

## [odf-attribution-v0.7.0] - 2026-12-16

### Fixes

- content-identity review freshness and semgrep baseline removal ([`0eaec21`](https://github.com/jwitmann/opencode-dev-framework/commit/0eaec21e317e1f937b0c31dcd7568f2be5b483eb))
- refresh names dropped --baseline-commit scope on both re-sync branches ([`4da05e9`](https://github.com/jwitmann/opencode-dev-framework/commit/4da05e9fc70e91b64ea11b61b089133a0f074d7c))

## [odf-attribution-v0.6.1] - 2026-12-15

### Documentation

- record DSH 0.3.0-rc.2 live verification ([`530979f`](https://github.com/jwitmann/opencode-dev-framework/commit/530979fa7e9f6f9f64eff1d15a7900aa2505a0e9))

## [odf-attribution-v0.6.0] - 2026-12-14

### Features

- report a killed gate step honestly and name its captured output ([`5312f89`](https://github.com/jwitmann/opencode-dev-framework/commit/5312f89530d8473eecace8d1f89fc162823b63de))

### Documentation

- state that sanitization is opt-in, never implicit ([`41d95ca`](https://github.com/jwitmann/opencode-dev-framework/commit/41d95cadda5b03c3867a54625b245d4ae38db2e0))

### Other

- one shared evidence policy for sanitized translators ([`c887764`](https://github.com/jwitmann/opencode-dev-framework/commit/c88776425f30acf76005227e3d7494a4047ad6b9))

## [odf-attribution-v0.5.0] - 2026-12-14

### Features

- diagnose and prevent plugin build failures ([`a3ed41e`](https://github.com/jwitmann/opencode-dev-framework/commit/a3ed41e9ebb32e6e5f9a3865a50f0d7bb99ec422))
- give attribution its own generated changelog ([`870aa96`](https://github.com/jwitmann/opencode-dev-framework/commit/870aa96363fbe9e5517282ac9912e052b2e0f39d))
- opt-in sanitized finding translators (plan 50) ([`954528a`](https://github.com/jwitmann/opencode-dev-framework/commit/954528ad5a308e0a4d65c31689e3a715960d228e))

### Fixes

- harden atomic build against review findings ([`0f31963`](https://github.com/jwitmann/opencode-dev-framework/commit/0f3196376817b67385f72f920c25d9a257d11f0d))

### Documentation

- document the sanitized formats everywhere they appear ([`dfabc8b`](https://github.com/jwitmann/opencode-dev-framework/commit/dfabc8bd17b762ed2216720c733c7ef3f66972e0))

## [odf-attribution-v0.4.0] - 2026-12-13

### Features

- plan 48 slice 2 — init flows move to the companion ([`142fe35`](https://github.com/jwitmann/opencode-dev-framework/commit/142fe3535a636e49a0c2f2ede904e6e55989f754))
- plan 48 slice 3 — analysis bulk moves behind the evaluator contract ([`ea15190`](https://github.com/jwitmann/opencode-dev-framework/commit/ea15190396e18402cabcf5c8eaebae07f2ee31dd))
- wire TS multi-project attribution lists with refresh re-sync (plan 49 slice 4) ([`41fa9ee`](https://github.com/jwitmann/opencode-dev-framework/commit/41fa9ee1cc82d7b9886166e75136bcc44100136b))
- add manual attribution declaration front end (plan 49 slice 5) ([`e498eb7`](https://github.com/jwitmann/opencode-dev-framework/commit/e498eb7e3faa37ee5a7b6a51f040a1f6b1ec4cae))
- per-block attribution reporting, docs, and live matrix (plan 49 slice 6) ([`a9b646c`](https://github.com/jwitmann/opencode-dev-framework/commit/a9b646cca6a4771e69ac1763a5ca9c9afecac93e))

### Fixes

- tsc translator attaches multi-line elaboration instead of throwing ([`a767295`](https://github.com/jwitmann/opencode-dev-framework/commit/a767295a78237b439cc8e67ded2d6d17f89e413c))
- plan 49 review — load-grammar safety, selection-first checks, efficiency batch ([`4213b4b`](https://github.com/jwitmann/opencode-dev-framework/commit/4213b4b9a77fe41930a3884718178529d8c1c817))

### Documentation

- plan 48 slice 4 — companion-first docs, live matrix, session receipt ([`4a327a8`](https://github.com/jwitmann/opencode-dev-framework/commit/4a327a8f96c3b012bfe8d868db53cdf8d78f9ce3))
- companion-first load order everywhere, plan 48 IMPLEMENTED ([`980ec24`](https://github.com/jwitmann/opencode-dev-framework/commit/980ec2490c4627740c4ef3a80a8727e772eaa1b2))
- audit sweep — manual command in README table, exit-code rules, config reference ([`632aaf5`](https://github.com/jwitmann/opencode-dev-framework/commit/632aaf56cbb72b5b8015a1a9b0a7cbd93d9467be))

### Other

- rename root tsconfig.json to tsconfig.base.json ([`8be3b20`](https://github.com/jwitmann/opencode-dev-framework/commit/8be3b2010b2bb896b159fe7cca3593ef878950fd))

## [odf-attribution-v0.3.0] - 2026-12-12

### Features

- add df-init-tsc attribution initializer (plan 46 tsc slice) ([`bcb6742`](https://github.com/jwitmann/opencode-dev-framework/commit/bcb67424e0f8afca87e99757d23660f22e16d94f))
- render rule documentation URL in foreign-finding rows ([`0beadef`](https://github.com/jwitmann/opencode-dev-framework/commit/0beadef28cddf6e389c33ca483f9019119b7b711))

### Documentation

- rename recipe to producer-recipe, clarify supported producers ([`d24ed1c`](https://github.com/jwitmann/opencode-dev-framework/commit/d24ed1c40b278ec075d84c1ace9723ebc44a6401))
- regroup Bootstrap into one section with per-producer subcommands ([`a94f7c9`](https://github.com/jwitmann/opencode-dev-framework/commit/a94f7c9dd25d483e318199276a467857da8e9dde))
- cover eslint producer in recipe and companion README ([`496c56e`](https://github.com/jwitmann/opencode-dev-framework/commit/496c56e6a740d3292cabb8c3a1e0c610c6ae8a14))

## [odf-attribution-v0.2.0] - 2026-12-12

Initial stable release line.
