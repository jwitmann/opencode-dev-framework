# Changelog

<!-- markdownlint-disable MD024 --><!-- repeated bucket headings -->

Generated from conventional commits (`scripts/changelog.sh`).
Single source: CI publishes each version's section as the GitHub
release notes, so this file and the release page never diverge.

## [v1.34.0] - 2027-01-01

### Features

- deliver post-execute pass reports inline on tool result content ([`12a8c92`](https://github.com/jwitmann/opencode-dev-framework/commit/12a8c92907dc8569dc3adc53c7dbf5da23625e7a))

## [v1.33.0] - 2027-01-01

### Features

- own DSH reviewer allowlist in df install-dsh ([`6940ffb`](https://github.com/jwitmann/opencode-dev-framework/commit/6940ffb0863ad938cd66207a601088b56d51705c))

### Documentation

- clarify reviewer allowlist supersession and wording ([`1970ed2`](https://github.com/jwitmann/opencode-dev-framework/commit/1970ed2bccdbba325925eb24fbdf9e356ac5a181))

## [v1.32.0] - 2026-12-31

### Features

- exempt OpenCode /btw side threads from gate and review duty ([`ba19661`](https://github.com/jwitmann/opencode-dev-framework/commit/ba1966125e81767e1da1c5f7a872424fb0e67193))

### Fixes

- name failing causes in gate stability failure reasons ([`e839bbb`](https://github.com/jwitmann/opencode-dev-framework/commit/e839bbb24ec075fa418e222a280012619cb34579))
- guard patch/multi-resource calls and isolate OpenCode state per location ([`2041db4`](https://github.com/jwitmann/opencode-dev-framework/commit/2041db4cb78ef2f0e10487e886c1ff09105d96e2))
- defer OpenCode gate on own subagents, honor Esc interrupt, and use real execution net ([`be16161`](https://github.com/jwitmann/opencode-dev-framework/commit/be1616142d0eed7d0ae47a39dfe6cf1f9ee9d541))
- make ODF tools direct, clean TUI subscriptions, and document OpenCode v2 contracts ([`2e0a4fa`](https://github.com/jwitmann/opencode-dev-framework/commit/2e0a4fa5853d57b7b7b93446d1c14bd99e8f3c18))
- resolve review findings for location paths, location events, tool state, and clean builds ([`0aaa7f9`](https://github.com/jwitmann/opencode-dev-framework/commit/0aaa7f9f7b1ab72a9a4e5957874f2f2e7703838d))
- close final review gaps in OpenCode adapter and tests ([`11cc151`](https://github.com/jwitmann/opencode-dev-framework/commit/11cc1516bc6d122040baf76c42300a369aaebe40))
- align permission ordering and ground remaining review notes ([`f2083c1`](https://github.com/jwitmann/opencode-dev-framework/commit/f2083c15c3260f20dd89d091b9e8b19d9e09af88))

### Documentation

- document /btw side_threads flag default and handoff model tool ([`038c5fb`](https://github.com/jwitmann/opencode-dev-framework/commit/038c5fb809b5be70ff1ce5dc7ac70c2d05b7cf16))
- align OpenCode adapter comments with current guard and net layers ([`818ac61`](https://github.com/jwitmann/opencode-dev-framework/commit/818ac613cb88f99892d92c1fe98a1613adf9e2be))
- record v1.32.0 live check ([`c9062da`](https://github.com/jwitmann/opencode-dev-framework/commit/c9062daba9b7f24109872b5075353bbe163e6be4))

### Other

- poll for gate start instead of fixed sleep in OpenCode lifecycle tests ([`34f764e`](https://github.com/jwitmann/opencode-dev-framework/commit/34f764e2cdf294ba179c0acdd36219ee41d9e539))
- ground verify own-state and no-live ignore refusal assertions ([`2997502`](https://github.com/jwitmann/opencode-dev-framework/commit/2997502e10fcef541716dcafb9e793c261e73f0a))

## [v1.31.2] - 2026-12-29

### Fixes

- wait on real time for pre-dispatch I/O in DSH budget test ([`0aa201f`](https://github.com/jwitmann/opencode-dev-framework/commit/0aa201fda1cd8624f06b5224ec2e74dc1795d724))

## [v1.31.1] - 2026-12-29

### Fixes

- drop constitution injection on auxiliary session.generate requests ([`67cc530`](https://github.com/jwitmann/opencode-dev-framework/commit/67cc530c67950872bc2d5d0c152da9a62cade522))
- drop constitution injection on auxiliary OpenCode title requests ([`2adbb23`](https://github.com/jwitmann/opencode-dev-framework/commit/2adbb23a683df00d5f307b8dd4c942a9a7e5ffaa))

### Documentation

- record v1.31.0 live check ([`348002b`](https://github.com/jwitmann/opencode-dev-framework/commit/348002b0c0b4bc716478717526536f8e10c6fada))
- add plan 57 proposal for /btw side-thread duty boundary ([`a19acd2`](https://github.com/jwitmann/opencode-dev-framework/commit/a19acd2c1fa8560e154d5bcb05345b36e7cb6974))
- distinguish classic session.generate /btw from side-thread sessions in plan 57 ([`548e1ed`](https://github.com/jwitmann/opencode-dev-framework/commit/548e1edc7bc091eccd5a45ba4919cddb3600419e))

## [v1.31.0] - 2026-12-28

### Features

- bank manual verify clean passes into idle pass cache ([`651bf97`](https://github.com/jwitmann/opencode-dev-framework/commit/651bf97fcb772d4a21d11e51d7ff05664a371a72))
- fold DSH review-block specialists synchronously and unify battery ownership ([`7838a32`](https://github.com/jwitmann/opencode-dev-framework/commit/7838a324a86522371be96557ea4f967d9d382a10))

### Fixes

- reject unexpanded shell-variable paths in changed-file tracker ([`8d6c120`](https://github.com/jwitmann/opencode-dev-framework/commit/8d6c1209d00bb1d63a47ecc7e32bbb40afd07cd8))
- use per-kind DSH specialist fallback briefs and tag child session ids ([`ba99e94`](https://github.com/jwitmann/opencode-dev-framework/commit/ba99e9472d0fe7320aca7e1add8639600c613855))

### Documentation

- record v1.30.2 live check ([`284dc12`](https://github.com/jwitmann/opencode-dev-framework/commit/284dc1229fe32b4472f8123c27fbcde7e309d64d))
- record OpenCode upstream non-engagement rule and close stopping track ([`08570ea`](https://github.com/jwitmann/opencode-dev-framework/commit/08570ea2a0c8e9b2634836dd13aec8de6b8a23ca))
- add DSH session efficiency audit proposal ([`3765dc6`](https://github.com/jwitmann/opencode-dev-framework/commit/3765dc6fd17d8a24a9586d9decc52041c30a5b98))
- correct sandbox and compaction options in DSH audit proposal ([`614a4da`](https://github.com/jwitmann/opencode-dev-framework/commit/614a4da58911796f6c28001b25e243d860718e43))
- apply local brain gate-ignore policy and record review fan-out trace ([`d1b98d5`](https://github.com/jwitmann/opencode-dev-framework/commit/d1b98d580ca5505e70c14f9b720674a4fc1e4274))
- reconcile plan 54-56 status and record gate tail truncation note ([`41bb0ee`](https://github.com/jwitmann/opencode-dev-framework/commit/41bb0ee3883261c50dd5879794b17ea901b6b07e))

## [v1.30.2] - 2026-12-23

### Fixes

- stop Pi, DSH, and test temp-directory leaks ([`cc7ee26`](https://github.com/jwitmann/opencode-dev-framework/commit/cc7ee26d5ae9941b3330187f5b8779982e1ea6e0))

### Documentation

- refresh AGENTS.md layout tree paths and drop stale version pins ([`d15b88c`](https://github.com/jwitmann/opencode-dev-framework/commit/d15b88c02670be22fb4be9c26b724523539409b5))

## [v1.30.1] - 2026-12-22

### Fixes

- use NUL-delimited git status fixtures ([`41aff44`](https://github.com/jwitmann/opencode-dev-framework/commit/41aff4485d4b2ece3bbba909d311823bfdaf38fe))
- run core bench during release validation ([`92f2312`](https://github.com/jwitmann/opencode-dev-framework/commit/92f23129a60921d83d2adb74d803c77960af12c6))

### Documentation

- record v1.30.0 live check ([`7ea55e0`](https://github.com/jwitmann/opencode-dev-framework/commit/7ea55e03fc6c2be10dedac1fe9da2357a22e8788))

## [v1.30.0] - 2026-12-22

### Fixes

- make redirect-target tokenizer quote-aware and shell-accurate ([`c7bcaca`](https://github.com/jwitmann/opencode-dev-framework/commit/c7bcacaa6e9680886fabc3c35b9b99d1bff1a5b9))
- decode git-quoted porcelain paths ([`da9e40a`](https://github.com/jwitmann/opencode-dev-framework/commit/da9e40a8dae460630b64e1f4ee69cfbfa0328313))
- harden guardrail parsing and shared path handling ([`05cfb26`](https://github.com/jwitmann/opencode-dev-framework/commit/05cfb26c56056f075810aa94b70057a0bdd97425))

### Other

- drop PowerShell-specific Pi shell-target parsing ([`322c8b6`](https://github.com/jwitmann/opencode-dev-framework/commit/322c8b62ba6887b679f1b9f407962aa3743a72f5))

## [v1.29.0] - 2026-12-22

### Fixes

- render gate steer as framework context, pin 0.3.0-rc.2 ([`f34a7fc`](https://github.com/jwitmann/opencode-dev-framework/commit/f34a7fc7e7f67b1fc000b4c7cc1f084dc54c86f3))

### Documentation

- record gate-steer context presentation ([`78fc238`](https://github.com/jwitmann/opencode-dev-framework/commit/78fc238691e5fe972de21e9ff796477d89847c4d))
- record Effect adoption re-check ([`c15e925`](https://github.com/jwitmann/opencode-dev-framework/commit/c15e925e39d56d4fbd6a7423e82702256cf67db6))

## [v1.28.0] - 2026-12-16

### Features

- wizard brief carries evidence, not pointers (plan 44 slice 1) ([`4f6af41`](https://github.com/jwitmann/opencode-dev-framework/commit/4f6af411c201fbb548b1fe9f43f1ef1f9e1e0d94))
- wrapper-first machine rule for init detection (plan 44 move 3) ([`7d8352e`](https://github.com/jwitmann/opencode-dev-framework/commit/7d8352e73abeba0a0f258bf3dd5bc79b51ef124c))
- ladder tail ports for init detection (dotnet, elixir, scala, swift, dart, deno) ([`5ebb12e`](https://github.com/jwitmann/opencode-dev-framework/commit/5ebb12ea27b22d338fba646fd534a2dd36fa9ad8))

### Documentation

- trufflehog must never be a routine gate (plan 45 amendment) ([`edc01fd`](https://github.com/jwitmann/opencode-dev-framework/commit/edc01fd0b8708b96da2456ad68733fc14da12df2))
- relocate trufflehog out of ODF scope (pre-release home, plan 45) ([`607da9c`](https://github.com/jwitmann/opencode-dev-framework/commit/607da9c2ac508b329fa58cd17a61c6b3a0f8d491))
- dismiss plan 45 with reason (trufflehog has no ODF-shaped home) ([`afc1c24`](https://github.com/jwitmann/opencode-dev-framework/commit/afc1c2403d0a8f6ed3af82088d3dd87a88159c41))
- supersede Phase 52 / plan 43 (shipped as odf-semgrep, renamed) ([`aa27867`](https://github.com/jwitmann/opencode-dev-framework/commit/aa27867545084bbb79b50f99c1e9c1713aa13cbd))
- supersede plan 36 (Phase 1 in the tree, Phase 2 already superseded) ([`b6794d0`](https://github.com/jwitmann/opencode-dev-framework/commit/b6794d071623e05296a932e98b06c8d8e1737bde))
- mark plan 47 superseded (fulfilled via plans 48-49) ([`2d7ebfd`](https://github.com/jwitmann/opencode-dev-framework/commit/2d7ebfd4075b352e49477d4af0a24751322164b2))
- record move 2 as already-shipped, park drift (plan 44) ([`fca3758`](https://github.com/jwitmann/opencode-dev-framework/commit/fca3758f619f9f22ff9375c7be566526537a5172))

## [v1.27.0] - 2026-12-16

### Features

- order-independent df-init-* registration (plan 53) ([`1ed4ddc`](https://github.com/jwitmann/opencode-dev-framework/commit/1ed4ddccffaf7b804ae048dcb9539a8cf0f87ccc))

### Documentation

- state the order-independent init registration contract (plan 53) ([`5d973be`](https://github.com/jwitmann/opencode-dev-framework/commit/5d973be9c40ca3978023d204510bc2d3b520f13a))

## [v1.26.0] - 2026-12-16

### Fixes

- content-identity review freshness and semgrep baseline removal ([`0eaec21`](https://github.com/jwitmann/opencode-dev-framework/commit/0eaec21e317e1f937b0c31dcd7568f2be5b483eb))
- refresh names dropped --baseline-commit scope on both re-sync branches ([`4da05e9`](https://github.com/jwitmann/opencode-dev-framework/commit/4da05e9fc70e91b64ea11b61b089133a0f074d7c))

## [v1.25.2] - 2026-12-15

### Fixes

- drain in-flight snapshot writes at teardown (CI ENOTEMPTY race) ([`a2b8e54`](https://github.com/jwitmann/opencode-dev-framework/commit/a2b8e547f330b2109d694f926086bd973fc997df))

## [v1.25.1] - 2026-12-15

### Fixes

- compose pre-step prepend with downstream listeners ([`e04f21e`](https://github.com/jwitmann/opencode-dev-framework/commit/e04f21e91872b20e38a9326f536ddc53fb98c855))
- compose post-execute decisions with downstream listeners ([`00efa03`](https://github.com/jwitmann/opencode-dev-framework/commit/00efa03bc4cb000a7f515f1c0a6625b9b091ec8e))

### Documentation

- record the v1.25.0 live check and how a self-verified run reads ([`4a787b4`](https://github.com/jwitmann/opencode-dev-framework/commit/4a787b40fdd00b9e87d2b89322bd395afcbf2e08))
- record DSH 0.3.0-rc.2 live verification ([`530979f`](https://github.com/jwitmann/opencode-dev-framework/commit/530979fa7e9f6f9f64eff1d15a7900aa2505a0e9))

## [v1.25.0] - 2026-12-14

### Features

- opt-in sanitized finding translators (plan 50) ([`954528a`](https://github.com/jwitmann/opencode-dev-framework/commit/954528ad5a308e0a4d65c31689e3a715960d228e))
- report a killed gate step honestly and name its captured output ([`5312f89`](https://github.com/jwitmann/opencode-dev-framework/commit/5312f89530d8473eecace8d1f89fc162823b63de))

### Fixes

- bucket scoped conventional commits by their type ([`651c455`](https://github.com/jwitmann/opencode-dev-framework/commit/651c4552ec72b1e6eadea4bb5b3731e624159d61))
- refuse lossy changelog backfill instead of dropping untagged sections ([`30faaaf`](https://github.com/jwitmann/opencode-dev-framework/commit/30faaaf0578cd93431ab7d16b9fe38120a023201))

### Documentation

- document the sanitized formats everywhere they appear ([`dfabc8b`](https://github.com/jwitmann/opencode-dev-framework/commit/dfabc8bd17b762ed2216720c733c7ef3f66972e0))
- state that sanitization is opt-in, never implicit ([`41d95ca`](https://github.com/jwitmann/opencode-dev-framework/commit/41d95cadda5b03c3867a54625b245d4ae38db2e0))
- a tag is a release record, never minted to satisfy tooling ([`2ba77ce`](https://github.com/jwitmann/opencode-dev-framework/commit/2ba77ce7445a81c6048258ebef04c4025d11347e))
- drop the untagged v1.5.1 section and regenerate from tags ([`6b5a3a4`](https://github.com/jwitmann/opencode-dev-framework/commit/6b5a3a4719f10a709763ad331035baf7f829307d))

### Other

- one shared evidence policy for sanitized translators ([`c887764`](https://github.com/jwitmann/opencode-dev-framework/commit/c88776425f30acf76005227e3d7494a4047ad6b9))

## [v1.24.0] - 2026-12-13

### Features

- df status reports runtime snapshot; document shared-backend plugin trap ([`c23eb66`](https://github.com/jwitmann/opencode-dev-framework/commit/c23eb6615b36d266c96a2a7fea7ecc7c9d293044))
- review blocks instruct dev_framework_verify before next summary ([`873f65e`](https://github.com/jwitmann/opencode-dev-framework/commit/873f65e80c724d8d94ef16262a7e36111eef7fd4))
- guide-to-rules skill — AGENTS.md code claims to proven Semgrep rules, wired on DSH/Pi/OpenCode ([`21c2761`](https://github.com/jwitmann/opencode-dev-framework/commit/21c2761f63ec30205612d4652aacebc33d8c9fa4))
- diagnose and prevent plugin build failures ([`a3ed41e`](https://github.com/jwitmann/opencode-dev-framework/commit/a3ed41e9ebb32e6e5f9a3865a50f0d7bb99ec422))
- give attribution its own generated changelog ([`870aa96`](https://github.com/jwitmann/opencode-dev-framework/commit/870aa96363fbe9e5517282ac9912e052b2e0f39d))

### Fixes

- harden atomic build against review findings ([`0f31963`](https://github.com/jwitmann/opencode-dev-framework/commit/0f3196376817b67385f72f920c25d9a257d11f0d))
- emit TUI declarations after the staging commit ([`908dd0b`](https://github.com/jwitmann/opencode-dev-framework/commit/908dd0b7413cba678fb803d267f741f80a0c0ed7))
- build companion in publish-core job so verify:dist passes ([`a576b2d`](https://github.com/jwitmann/opencode-dev-framework/commit/a576b2d517ea5f547df51e6eaefa97b11ac8f493))

### Documentation

- record v1.23.0 live check in releasing.md ([`3412f40`](https://github.com/jwitmann/opencode-dev-framework/commit/3412f4070cafe7e12eacbd2ba305e5b56ae3b568))
- point custom-checks Semgrep section at guide-to-rules skill ([`b77e1e6`](https://github.com/jwitmann/opencode-dev-framework/commit/b77e1e6c603a2cd065cac9489c194db7d28b436d))

## [v1.23.0] - 2026-12-13

### Features

- exclude git internals from review-freshness scope; tier release policy by risk ([`8fd30ac`](https://github.com/jwitmann/opencode-dev-framework/commit/8fd30ac60fe45f25da809be7f96efb35be37c467))
- push init dead-ends as toasts instead of spending a turn ([`75421d2`](https://github.com/jwitmann/opencode-dev-framework/commit/75421d247feb787c892d056d3dfa1b275b30f020))
- pin df-init-tsc scope with -p, refuse multi-project trees ([`e0ced40`](https://github.com/jwitmann/opencode-dev-framework/commit/e0ced407e4b64eaa209cd7b22a3c0140d673066c))
- exclude extends-only bases from tsc project detection ([`721b155`](https://github.com/jwitmann/opencode-dev-framework/commit/721b155a7e6cfa6f46922e62bca8e269f3e8eb86))
- plan 48 slice 1 — init-flow and evaluator contract seams in core ([`e329ef2`](https://github.com/jwitmann/opencode-dev-framework/commit/e329ef2a161a2781b5b92dba99a0fb4544863a48))
- plan 48 slice 2 — init flows move to the companion ([`142fe35`](https://github.com/jwitmann/opencode-dev-framework/commit/142fe3535a636e49a0c2f2ede904e6e55989f754))
- plan 48 slice 3 — analysis bulk moves behind the evaluator contract ([`ea15190`](https://github.com/jwitmann/opencode-dev-framework/commit/ea15190396e18402cabcf5c8eaebae07f2ee31dd))
- normalize attribution config to entry list with load-time overlap validation (plan 49 slice 1) ([`ac3c8d9`](https://github.com/jwitmann/opencode-dev-framework/commit/ac3c8d92b4189488340fda648b82649caecd03eb))
- add pure attribution scope selection with innermost-wins (plan 49 slice 2) ([`75ba2c6`](https://github.com/jwitmann/opencode-dev-framework/commit/75ba2c62484a8b42fcef2566bd0f9fb750e1dad5))
- generalize attribution fold to per-entry loop with outer aggregator (plan 49 slice 3) ([`46b1ce9`](https://github.com/jwitmann/opencode-dev-framework/commit/46b1ce91a53acce4b317dca78357afa9b3fe23e3))
- wire TS multi-project attribution lists with refresh re-sync (plan 49 slice 4) ([`41fa9ee`](https://github.com/jwitmann/opencode-dev-framework/commit/41fa9ee1cc82d7b9886166e75136bcc44100136b))
- add manual attribution declaration front end (plan 49 slice 5) ([`e498eb7`](https://github.com/jwitmann/opencode-dev-framework/commit/e498eb7e3faa37ee5a7b6a51f040a1f6b1ec4cae))
- per-block attribution reporting, docs, and live matrix (plan 49 slice 6) ([`a9b646c`](https://github.com/jwitmann/opencode-dev-framework/commit/a9b646cca6a4771e69ac1763a5ca9c9afecac93e))

### Fixes

- tsc translator attaches multi-line elaboration instead of throwing ([`a767295`](https://github.com/jwitmann/opencode-dev-framework/commit/a767295a78237b439cc8e67ded2d6d17f89e413c))
- trim un-actionable per-directory advice from tsc multi-project refusal ([`053a247`](https://github.com/jwitmann/opencode-dev-framework/commit/053a24714fa0dd855239b8120fede2d066fe63e7))
- plan 49 review — load-grammar safety, selection-first checks, efficiency batch ([`4213b4b`](https://github.com/jwitmann/opencode-dev-framework/commit/4213b4b9a77fe41930a3884718178529d8c1c817))
- live-check command needs --standalone (background service never loads scratch plugins) ([`e279bbc`](https://github.com/jwitmann/opencode-dev-framework/commit/e279bbccd3d97dbf3f72e491b0d65fe78f17a858))

### Documentation

- worked session 9, tsc dogfood on the 4-tsconfig tree ([`a850579`](https://github.com/jwitmann/opencode-dev-framework/commit/a85057992369de67e67fea73fa5938561f19ebe3))
- plan 47 multi-project attribution direction (PROPOSAL) ([`5e7dfb1`](https://github.com/jwitmann/opencode-dev-framework/commit/5e7dfb17a5b6797b393dcb4714951006aec33fb0))
- plan 47 full-coverage rewrite, three shapes and 11-row matrix ([`b505bf2`](https://github.com/jwitmann/opencode-dev-framework/commit/b505bf2490e6fa694e6ab9a4790a4d2cf1e132ac))
- plan 47 delegate-review fixes, overlap scoping and step identity ([`af13059`](https://github.com/jwitmann/opencode-dev-framework/commit/af13059eae75809936fc45bf2f4cc83fd3b04c82))
- plan 47 closes baselines question per-block-optional ([`495c8a2`](https://github.com/jwitmann/opencode-dev-framework/commit/495c8a2c3a1971cbda245df5f584d061289dd571))
- plan 47 closes kill-switch question, findings already governs arming ([`ff96838`](https://github.com/jwitmann/opencode-dev-framework/commit/ff96838b0665a30141aa3df8ac1989ae873eeaa0))
- plan 47 closes refresh question, zero open ([`7262dec`](https://github.com/jwitmann/opencode-dev-framework/commit/7262dec34a51aee4d8056b9a86858343848ad0f7))
- plan 47 thorough-read corrections, true enumerator semantics ([`40e97d1`](https://github.com/jwitmann/opencode-dev-framework/commit/40e97d113b9f928e373b836fb05a927a041f638c))
- plan 47 squared on final-pass review, nesting and identity resolved ([`550b4ac`](https://github.com/jwitmann/opencode-dev-framework/commit/550b4ac3d52f58c9074fc9f6dd031c4235430e6e))
- plan 47 thorough-read, single-project scopeless init and test case ([`86abd09`](https://github.com/jwitmann/opencode-dev-framework/commit/86abd09d04a027309fbf2502c6fb403df3826a38))
- plan 48 attribution ownership, flows travel to companion (PROPOSAL) ([`0d61da2`](https://github.com/jwitmann/opencode-dev-framework/commit/0d61da2fed45b596458440923c406ad11bb3e59a))
- plan 48 uniform pluggable rule, evaluator contract and parity ([`f891283`](https://github.com/jwitmann/opencode-dev-framework/commit/f891283b0beba737e610937ca72dba032ddc7945))
- plan 48 records decided layout and no re-exports ([`2918677`](https://github.com/jwitmann/opencode-dev-framework/commit/2918677ecae0b5b7cf4fa81026cb767e7123f29f))
- plan 48 thorough-read, split-fold wording and probe fallback ([`15247c7`](https://github.com/jwitmann/opencode-dev-framework/commit/15247c75297265f17623f0e13b37bff1b9446075))
- plan 48 confirms tri-host registration sites ([`0527e25`](https://github.com/jwitmann/opencode-dev-framework/commit/0527e2593ef6d6e053551fbd9ea5590df5f4ffa9))
- plan 48 retargets probe at host-free registration module ([`414d362`](https://github.com/jwitmann/opencode-dev-framework/commit/414d36258acf9ce2308716f4e9190310f5cb9de0))
- plan 48 drops probe for companion-first load order ([`c0b58ba`](https://github.com/jwitmann/opencode-dev-framework/commit/c0b58baeedcc1867dac72f3b3056bbb329657e94))
- plan 48 grounded on plan 42, slice 0 spike gates the build ([`e51a76c`](https://github.com/jwitmann/opencode-dev-framework/commit/e51a76c5688abc5ec77b35d69d9485c8be2ae691))
- approve plan 48, wire 47 as dependent track ([`a0cc9a0`](https://github.com/jwitmann/opencode-dev-framework/commit/a0cc9a0d6b55d771e66f676d3405a530d69d8624))
- plan 48 records core-alone parity criterion ([`6798537`](https://github.com/jwitmann/opencode-dev-framework/commit/6798537e6c35394a04efe26d09fd10b45b0f69f9))
- plan 48 records slice 0 spike PASS on OpenCode ([`07d73f3`](https://github.com/jwitmann/opencode-dev-framework/commit/07d73f381b958a8286c079733c9b8e4b5dc89b83))
- plan 48 slice 4 — companion-first docs, live matrix, session receipt ([`4a327a8`](https://github.com/jwitmann/opencode-dev-framework/commit/4a327a8f96c3b012bfe8d868db53cdf8d78f9ce3))
- companion-first load order everywhere, plan 48 IMPLEMENTED ([`980ec24`](https://github.com/jwitmann/opencode-dev-framework/commit/980ec2490c4627740c4ef3a80a8727e772eaa1b2))
- plan 47 slice-0 spike GO, nested proof plus matrix sweep ([`c24234d`](https://github.com/jwitmann/opencode-dev-framework/commit/c24234da849583110add32e09aa0c1b5f1e92dc8))
- plan 47 unmatched verdict leans fail-closed per single-block precedent ([`882e115`](https://github.com/jwitmann/opencode-dev-framework/commit/882e115ff544d04a11b8cf41e3563bfcfe82e283))
- plan 47 baseline state home leans session-local/private ([`cbae49a`](https://github.com/jwitmann/opencode-dev-framework/commit/cbae49a9cc9260cf6e6dc5d6e7bfe7391323bcbe))
- plan 49 multi-project attribution implementation (PROPOSAL) ([`391e943`](https://github.com/jwitmann/opencode-dev-framework/commit/391e943699d992ac15db49e6cb039c4cb27ff897))
- plan 49 APPROVED, checklist Phase 57 opened ([`f7bb617`](https://github.com/jwitmann/opencode-dev-framework/commit/f7bb6171a0269516ccca163f989a0fd9783b18e2))
- plan 49 slice 4 TS-only, Go plus manual move to slice 5 ([`428b5d5`](https://github.com/jwitmann/opencode-dev-framework/commit/428b5d5939e5ea9eb363711fdc580f879585e9bc))
- record in-repo refresh and verifyGate proof for slice 4 ([`7d0f51e`](https://github.com/jwitmann/opencode-dev-framework/commit/7d0f51e4a307893795ea6e3f2f8f546d836a314b))
- audit sweep — manual command in README table, exit-code rules, config reference ([`632aaf5`](https://github.com/jwitmann/opencode-dev-framework/commit/632aaf56cbb72b5b8015a1a9b0a7cbd93d9467be))

### Other

- rename root tsconfig.json to tsconfig.base.json ([`8be3b20`](https://github.com/jwitmann/opencode-dev-framework/commit/8be3b2010b2bb896b159fe7cca3593ef878950fd))

## [v1.22.0] - 2026-12-12

### Features

- toast interim feedback when df-init-semgrep starts (OpenCode) ([`ff94aa4`](https://github.com/jwitmann/opencode-dev-framework/commit/ff94aa4c35f04ef830d59a397436d487213d72f8))
- tsc findings translator in companion (format tsc) ([`2cea433`](https://github.com/jwitmann/opencode-dev-framework/commit/2cea4338c8fe4d20f68d08a64f4552357d0098b3))
- add df-init-tsc attribution initializer (plan 46 tsc slice) ([`bcb6742`](https://github.com/jwitmann/opencode-dev-framework/commit/bcb67424e0f8afca87e99757d23660f22e16d94f))
- add df-init-eslint producer initializer (plan 46 slice 3) ([`4d2012c`](https://github.com/jwitmann/opencode-dev-framework/commit/4d2012c843df92297bd46b59ee0f91fabe668440))
- render rule documentation URL in foreign-finding rows ([`0beadef`](https://github.com/jwitmann/opencode-dev-framework/commit/0beadef28cddf6e389c33ca483f9019119b7b711))
- diagnose unblamable attribution findings without touching the verdict ([`350e25a`](https://github.com/jwitmann/opencode-dev-framework/commit/350e25a05047f4b7aef1f3c4226a643201b02e74))

### Documentation

- worked session 8 — semgrep loaded triage on animeRSS ([`66af5f4`](https://github.com/jwitmann/opencode-dev-framework/commit/66af5f49266f74fef6a69954f0c3ee46b1eec8ff))
- link loaded-triage session from semgrep README ([`abf1544`](https://github.com/jwitmann/opencode-dev-framework/commit/abf1544bacc6d756b29d8075122fd55e12822597))
- rename recipe to producer-recipe, clarify supported producers ([`d24ed1c`](https://github.com/jwitmann/opencode-dev-framework/commit/d24ed1c40b278ec075d84c1ace9723ebc44a6401))
- regroup Bootstrap into one section with per-producer subcommands ([`a94f7c9`](https://github.com/jwitmann/opencode-dev-framework/commit/a94f7c9dd25d483e318199276a467857da8e9dde))
- cover eslint producer in recipe and companion README ([`496c56e`](https://github.com/jwitmann/opencode-dev-framework/commit/496c56e6a740d3292cabb8c3a1e0c610c6ae8a14))
- record stale-baseline detection as uncommitted possible direction ([`8dbb88c`](https://github.com/jwitmann/opencode-dev-framework/commit/8dbb88c6d743214d43c8a8b77ba79a72d0d7dcef))
- record multi-config attribution as demand-gated possible direction ([`208cad0`](https://github.com/jwitmann/opencode-dev-framework/commit/208cad04f127c9ce15edc755e987d9e236d3e772))
- record attribution accuracy and gate UX directions, reject severity thresholds ([`d42974b`](https://github.com/jwitmann/opencode-dev-framework/commit/d42974bbab757c733419039a4faac7db569534ef))
- list df-init-eslint in every command reference, track plan 46 in checklist ([`1768ff4`](https://github.com/jwitmann/opencode-dev-framework/commit/1768ff4dccbcaa87842c8b8d8be4596d4f6628b3))

### Other

- sandbox-proof mutation script, opt-in mutation policy ([`4b5e703`](https://github.com/jwitmann/opencode-dev-framework/commit/4b5e70381010be52d9e198a9a143dca9832a5a8f))
- rename companion to opencode-dev-framework-attribution ([`0974114`](https://github.com/jwitmann/opencode-dev-framework/commit/0974114fe55d8faef2f1f8012d2ada8202b94de6))
- shared producer init flow, foreign-refresh refusal, semgrep cwd probe ([`a068247`](https://github.com/jwitmann/opencode-dev-framework/commit/a068247b807099908c5e8d5aa1c9b447fc6aff99))

## [v1.21.0] - 2026-12-11

### Features

- span-bridge attribution rows plus eslint-json interchange translator ([`2e86d50`](https://github.com/jwitmann/opencode-dev-framework/commit/2e86d50a7eb9dd7111ceee4b060b0864f90caa95))
- df-init trials stamp ranAt; fresh PASS is evidence, don't re-run ([`dbf2c2d`](https://github.com/jwitmann/opencode-dev-framework/commit/dbf2c2dee3e939f686f7a325bd3dd5189df3b257))
- add companion DSH/Pi entries with three-host install docs ([`b8e4c1c`](https://github.com/jwitmann/opencode-dev-framework/commit/b8e4c1c80bb5257f572f0e71f94bc71533c47bf5))
- add /df-init-semgrep semgrep attribution bootstrap ([`5dd1baf`](https://github.com/jwitmann/opencode-dev-framework/commit/5dd1bafd7b28cb6a861f193ec1d2dec7c6c227ea))
- add --refresh to df-init-semgrep for tag/rule re-sync ([`9a5183c`](https://github.com/jwitmann/opencode-dev-framework/commit/9a5183c09ce262d1a74e5e68fe8c918e6487a4d1))

### Fixes

- preload companion translators in df init-semgrep CLI ([`b148c63`](https://github.com/jwitmann/opencode-dev-framework/commit/b148c63ebac77db0bbad44b98ad1557c1adcca6a))
- honor SARIF suppressions in sarif translator ([`a155d07`](https://github.com/jwitmann/opencode-dev-framework/commit/a155d07c560c548cddec3abca6162296b736ba79))
- valid-but-empty findings output is success-with-zero, not an error ([`09477e4`](https://github.com/jwitmann/opencode-dev-framework/commit/09477e4052cdfe651f9dee7253746cb8a72281da))

### Documentation

- propose Phase 52 semgrep companion capabilities (plan 43) ([`3ce738e`](https://github.com/jwitmann/opencode-dev-framework/commit/3ce738e7e71820d672df9b9d9eaad36b7f57bb9c))
- 52.2 worked recipe, semgrep --error enforcement re-proven on 1.20.0 tree ([`3e77fa9`](https://github.com/jwitmann/opencode-dev-framework/commit/3e77fa966772da3e6c95c625c7a2bbe94365458e))
- 52.2 silent-pass half fully observed (PASS with finding on screen) ([`4cc715f`](https://github.com/jwitmann/opencode-dev-framework/commit/4cc715f5be0871bcb9fc6f6107c0eeedeb26a533))
- companion README front door plus formats table and row grammar ([`287550a`](https://github.com/jwitmann/opencode-dev-framework/commit/287550abfdbfe66a8e7a3e822461a1b2cc7189af))
- 52.2 DONE marker plus three-format enumeration hygiene ([`81d0724`](https://github.com/jwitmann/opencode-dev-framework/commit/81d0724b73b215eb60805dabc27d93c5f29e8738))
- link edition names to their detailed READMEs ([`2b4f57a`](https://github.com/jwitmann/opencode-dev-framework/commit/2b4f57a74f00bf730dd24b05ba6b9ec0a1e84054))
- point companion links at GitHub README until npm publish ([`2aed6a3`](https://github.com/jwitmann/opencode-dev-framework/commit/2aed6a3ee93acbd26f8d59ce1f05f1b262e777ef))
- npm-safe absolute links in companion README ([`f2a103d`](https://github.com/jwitmann/opencode-dev-framework/commit/f2a103de974c07419f193157c2ef09abb276a152))
- host-neutral install in companion README, DSH first ([`859b6d6`](https://github.com/jwitmann/opencode-dev-framework/commit/859b6d632de3a8f47120343d9d874024873a0a5c))
- per-host install with equal detail on front page ([`cf2f303`](https://github.com/jwitmann/opencode-dev-framework/commit/cf2f303cdececa0a0ef4eec40793f5366509b956))
- honest companion install, OpenCode manager CLI plus verified coverage ([`15c649b`](https://github.com/jwitmann/opencode-dev-framework/commit/15c649b96a5fd58b586b1ac808c8707f0c3374f7))
- attribution block out of Install into its own Configuration section ([`4c5d71c`](https://github.com/jwitmann/opencode-dev-framework/commit/4c5d71c2e3baaf6edc0be7e60cbdfa6531afa16f))
- restore DSH/Pi install subsections with coverage note ([`94fc393`](https://github.com/jwitmann/opencode-dev-framework/commit/94fc39357f2c5281deba0ee3660e16fcf57da450))
- companion install blocks match core Requires-commands-ref pattern ([`0c942d9`](https://github.com/jwitmann/opencode-dev-framework/commit/0c942d91a38def6c2a8a7ea960bec279cd90c6da))
- per-host live-verification status in companion install ([`c7afe8f`](https://github.com/jwitmann/opencode-dev-framework/commit/c7afe8f30afbfd58b54ae70e4e0d8da741c7626e))
- pin v2.5.1 in companion verification claims ([`79932b1`](https://github.com/jwitmann/opencode-dev-framework/commit/79932b1b6399350fed59ec73bdaf26cc0c177d39))
- pain-first hook line in companion README ([`22fac8e`](https://github.com/jwitmann/opencode-dev-framework/commit/22fac8e141f41bb8c02c9ce0721cda6857c042d6))
- hook line on the Semgrep edition row ([`1de7aa7`](https://github.com/jwitmann/opencode-dev-framework/commit/1de7aa71d492e203d2a89e7ddcd2c8d3303e6210))
- core plus scanner companion instead of peer editions ([`0f3718f`](https://github.com/jwitmann/opencode-dev-framework/commit/0f3718fe98b0f474f2fc5576dbbf37865dd459db))
- single core README at root, shipped to npm via prepack ([`0492401`](https://github.com/jwitmann/opencode-dev-framework/commit/0492401af21ed4c7f61cf1bcf68b33498db4834c))
- restore core/companion overview table with core-first framing ([`29e9866`](https://github.com/jwitmann/opencode-dev-framework/commit/29e98661adf5f4bae0b382a07795b58554da6a7e))
- link the companion hook line to its README ([`619d8cf`](https://github.com/jwitmann/opencode-dev-framework/commit/619d8cf1d4a125c75082672f53bd036887bb8c46))
- dogfood -> dogfooding in docs index ([`e08c8cf`](https://github.com/jwitmann/opencode-dev-framework/commit/e08c8cf60ea4c9abbbd7b1770930dc9749290d05))
- doors as sections in docs index ([`8d842e5`](https://github.com/jwitmann/opencode-dev-framework/commit/8d842e568f7e434f3cc0e68d521b4332163799b8))
- commands page defers to README table ([`0cbfb4d`](https://github.com/jwitmann/opencode-dev-framework/commit/0cbfb4dd5f182ccb6ea384804d338ebf3e463e7b))
- general front README, harness table homed in enforcement ([`73b4e3a`](https://github.com/jwitmann/opencode-dev-framework/commit/73b4e3a90d0d010a078369f73bb2c058b052614d))
- graph fallback path and verify label ([`73e832f`](https://github.com/jwitmann/opencode-dev-framework/commit/73e832f0746e46207b7c740bebaa0597cba025e9))
- companion attribution graph with SVG ([`4af10f5`](https://github.com/jwitmann/opencode-dev-framework/commit/4af10f5d5afdacd3192d4e4fa3fe71a4b5dbdea6))
- add plan 44 PROPOSAL for frictionless init ([`f6a9109`](https://github.com/jwitmann/opencode-dev-framework/commit/f6a91098f45cdfc48710e3b9d759fb7da7bc1e31))
- fold semgrep init into plan 44 ([`d59b313`](https://github.com/jwitmann/opencode-dev-framework/commit/d59b313d4c279ea018c6b4b459a98e37a5d4bf25))
- note rebuild-while-serving plugin load race ([`36b82ca`](https://github.com/jwitmann/opencode-dev-framework/commit/36b82ca0db128f18e9c09ca92820d99f4ff6891e))
- resolve all plan 44 open questions; drop command-cap, same-review hardening ([`ef249f9`](https://github.com/jwitmann/opencode-dev-framework/commit/ef249f9c3dfa73488034fa7e804f1c9db4f202d2))
- record DSH repoint and headless live proof post-refactor ([`e0ec8a8`](https://github.com/jwitmann/opencode-dev-framework/commit/e0ec8a8bdf3e437dc0017f85a90c7035e249cc7a))
- bump live-verified host versions (opencode v2.5.1, pi 1.9.0) ([`b3935e4`](https://github.com/jwitmann/opencode-dev-framework/commit/b3935e48afcd8ba7be7f5bce5a083a7d0539ec98))
- semgrep snippet availability differs by format (sarif needs no login) ([`08a2c6b`](https://github.com/jwitmann/opencode-dev-framework/commit/08a2c6b8276a3395c302ee51afbc1d5333063d19))
- companion DSH/Pi sections state true load status (no entry point yet) ([`51f8855`](https://github.com/jwitmann/opencode-dev-framework/commit/51f8855bf0147d801ff8fce320ebdbae4c2b104b))
- worked session — semgrep quiet gate on a live project ([`9247425`](https://github.com/jwitmann/opencode-dev-framework/commit/9247425c29f463257542a4cf92b461635d46ed83))
- release audit — refresh, suppression steer, empty-split, npm qualifier ([`fd11e09`](https://github.com/jwitmann/opencode-dev-framework/commit/fd11e095cfcc73482d74ca8870934737cc6edf27))

### Other

- add eslint keyword to semgrep companion ([`0a554ee`](https://github.com/jwitmann/opencode-dev-framework/commit/0a554ee0c69c738f6232806299e11d87e349aa90))
- share native-shape sniff between loader, ignores, and semgrep init ([`5409b7d`](https://github.com/jwitmann/opencode-dev-framework/commit/5409b7d35e0875e8db814a8d7577614ac77c2670))
- pre-release tooling fixes — per-package mutation runs, lock re-sync, hermetic tmpdir tests ([`c03e61b`](https://github.com/jwitmann/opencode-dev-framework/commit/c03e61bcf451059f67a63737234275d6c03a2907))

## [v1.20.0] - 2026-12-11

### Features

- mutation-hardened baseline tests and scoped pre-release check ([`049ac40`](https://github.com/jwitmann/opencode-dev-framework/commit/049ac4070ce36d6eb02470b5dca9b05b0ed8b6a6))
- /df-baseline slash command on all harnesses ([`1863795`](https://github.com/jwitmann/opencode-dev-framework/commit/1863795e0cc249ae946708a0e6227db20f9ee1da))
- session-scoped finding attribution (plan 41) ([`bc93248`](https://github.com/jwitmann/opencode-dev-framework/commit/bc932484aa1b8b811708448c0aeee65660c5db3d))
- split monorepo into odf-core + odf-semgrep companion (phase 51) ([`50c4d94`](https://github.com/jwitmann/opencode-dev-framework/commit/50c4d941b4b092a377af3bd936ea8509c0eed06e))

### Documentation

- README use-cases section mapping jobs to mechanisms ([`2d934e6`](https://github.com/jwitmann/opencode-dev-framework/commit/2d934e62e5eb6f76abe2738497d7c8bec6eef042))
- record mutation calibration spike result ([`94a8c09`](https://github.com/jwitmann/opencode-dev-framework/commit/94a8c097a993453d596586b11d2d32f98ca31770))
- record semgrep-as-gate loop proof and --error requirement ([`306f81f`](https://github.com/jwitmann/opencode-dev-framework/commit/306f81f8b4cd07520ec04b0c1fd58c2c5341e083))
- phase 2 unblocked, semguard wait dropped ([`0b1a521`](https://github.com/jwitmann/opencode-dev-framework/commit/0b1a521cedaf88b4b0c57863fc0a4ff36cdfc5b0))
- semgrep baseline-commit gate worked session ([`9541dee`](https://github.com/jwitmann/opencode-dev-framework/commit/9541dee59b1661b6cc5861fe2ceb4c6ae7aac717))
- record semgrep attribution gaps in plan 36 ([`f1ce0ef`](https://github.com/jwitmann/opencode-dev-framework/commit/f1ce0efc535dfb2211e3e8148781d607b7f88559))
- spec session-scoped finding attribution (feature F) ([`d04426c`](https://github.com/jwitmann/opencode-dev-framework/commit/d04426c50abd1a527555c9940ad0d87006bd453d))
- reconcile reviewer findings into feature F spec ([`245edf1`](https://github.com/jwitmann/opencode-dev-framework/commit/245edf19221432a4450d69177e7b49f1449fc3cb))
- disambiguate author-time in feature F ([`50ce2cc`](https://github.com/jwitmann/opencode-dev-framework/commit/50ce2cc2c8c5c102b7fa6169da1e1966326f888b))
- draft plan 41 finding attribution implementation ([`7b3ac01`](https://github.com/jwitmann/opencode-dev-framework/commit/7b3ac01d8bd75bc9682c0a46fc4eac2359341409))
- reconcile reviewer findings into plan 41 ([`ac5e20e`](https://github.com/jwitmann/opencode-dev-framework/commit/ac5e20e97fb0dec2a48411827a9a5efec4875d70))
- fix plan 41 heading lint ([`654749c`](https://github.com/jwitmann/opencode-dev-framework/commit/654749cd934fb0bf35c863b6b6a3de8934014d7e))
- state verdict-producer pairing in plan 41 ([`ffc5ed9`](https://github.com/jwitmann/opencode-dev-framework/commit/ffc5ed9ced3ca5d62f945d587abb60ae61d51b04))
- co-locate check and producer in plan 41 ([`479827d`](https://github.com/jwitmann/opencode-dev-framework/commit/479827dc58f6e96edd679ebe9e24689b10b1c131))
- personal vs team tier positioning ([`9897528`](https://github.com/jwitmann/opencode-dev-framework/commit/9897528831896c83abbe41db307ea5b1afe2f451))
- scanner layer optional, framework team-ready alone ([`0062ecc`](https://github.com/jwitmann/opencode-dev-framework/commit/0062ecc554377b27df0a6d47b34509d632fec084))
- two-edition positioning in plan 36 ([`8751b48`](https://github.com/jwitmann/opencode-dev-framework/commit/8751b48bfc81c1c31cdf6e46dff68c1988bbf562))
- two-package seam in plans 36 and 41 ([`ce1d40c`](https://github.com/jwitmann/opencode-dev-framework/commit/ce1d40c07bbd68e3d5217ef37de650396ab7fd5d))
- fix plan 41 list lint ([`fdd5d97`](https://github.com/jwitmann/opencode-dev-framework/commit/fdd5d9744312ff5d9db2b53cd399f015f38c3515))
- approve plan 41 for implementation ([`1b92c66`](https://github.com/jwitmann/opencode-dev-framework/commit/1b92c663d8e45e22fbc0fae9c4be55fabe546aa7))
- draft plan 42 two-package split ([`1759996`](https://github.com/jwitmann/opencode-dev-framework/commit/1759996c12940ed63319397835e7e6f01f3825ed))
- split-now sequencing override in plan 36 ([`d685d39`](https://github.com/jwitmann/opencode-dev-framework/commit/d685d39d84fb51e59b7878795e395d317e52f22b))
- sarif translator moves scanner-side in plan 42 ([`b18cabc`](https://github.com/jwitmann/opencode-dev-framework/commit/b18cabcd91651a7712bee5ae9287a896cd557e73))
- baseline stays core in plan 42 ([`b0ca86c`](https://github.com/jwitmann/opencode-dev-framework/commit/b0ca86c037a22d92b70dbbfb07bb6b857980adc4))
- reconcile reviewer findings into plan 42 ([`069395b`](https://github.com/jwitmann/opencode-dev-framework/commit/069395b55de2a24f4c27caf244e9608460362899))
- thorough-read fixes in plan 42 ([`c43d6e0`](https://github.com/jwitmann/opencode-dev-framework/commit/c43d6e060824dbd5063503e8d527234be1e82868))
- name continuity in plan 42 ([`3a71871`](https://github.com/jwitmann/opencode-dev-framework/commit/3a71871855570ff070f74df3fc0779fbb3569c3d))
- record sign-off decisions in plan 42 ([`a9a02e1`](https://github.com/jwitmann/opencode-dev-framework/commit/a9a02e174a67e62b672df0caaeb45ceae604ec85))
- approve plan 42 for implementation ([`2474727`](https://github.com/jwitmann/opencode-dev-framework/commit/24747272b93a244f0247b1f4d7ccc890fee5cf60))
- record plan-42 spike results (harness proven, boot pending) ([`97a159d`](https://github.com/jwitmann/opencode-dev-framework/commit/97a159d2334c20259aa835c5105baf9308fda305))
- record plan-42 boot spike proven (hookless stub loads) ([`85359ef`](https://github.com/jwitmann/opencode-dev-framework/commit/85359efc6d9e9758f110dc306c68459ba31861ac))
- mark Phase 50 DONE (all items ticked) ([`66d814b`](https://github.com/jwitmann/opencode-dev-framework/commit/66d814bbfe23e01415b3283a42576798e50855cb))

## [v1.19.0] - 2026-12-10

### Features

- add efficiency benchmark harness (plan 37) ([`9103d5e`](https://github.com/jwitmann/opencode-dev-framework/commit/9103d5e54d2bddac72ce8e841d0b1ef6837c40c1))
- df baseline acceptance for legacy-red repos (plan 38) ([`06f974d`](https://github.com/jwitmann/opencode-dev-framework/commit/06f974d6f9a90564db64cb92b50c185f35123a6d))
- fixture-blessed golden tests for rendering-shaped output (plan 39) ([`55ada4d`](https://github.com/jwitmann/opencode-dev-framework/commit/55ada4d1ca10528c1885283f433d51130166f212))
- gate findings block with rerun line and findings_budget knob ([`efa17b7`](https://github.com/jwitmann/opencode-dev-framework/commit/efa17b73b245f4b9dee91fdfe87c199c94dd4d83))
- live-loop release check setup and pre-tag checklist ([`efe34e6`](https://github.com/jwitmann/opencode-dev-framework/commit/efe34e688eede55be4dd911470458e5b4be09e43))

### Fixes

- live-check wires built plugin, pins build agent ([`726e095`](https://github.com/jwitmann/opencode-dev-framework/commit/726e09507c914afdad8c3cc3d4fc19ada7482572))

### Documentation

- lock in loop-integrity standing rule, no domain rules ([`5453e68`](https://github.com/jwitmann/opencode-dev-framework/commit/5453e68889946e38c3d9eb56ae3d5b4b5fb5baf9))
- third-party checkers as gate steps (custom-checks) ([`35e5890`](https://github.com/jwitmann/opencode-dev-framework/commit/35e58905e1d7aa8213418a90aebca4d8af46937a))
- opt-in ground rule, standalone behavior unchanged ([`67c6181`](https://github.com/jwitmann/opencode-dev-framework/commit/67c618161f39dad8b688cf2a846a255f5c9c8754))
- park effort sub-profile candidate in plan 36 ([`c72b871`](https://github.com/jwitmann/opencode-dev-framework/commit/c72b8717543be45e25030e3a885f6fd5ed417279))
- two plan kinds, gospel discipline for implementation plans ([`5111d81`](https://github.com/jwitmann/opencode-dev-framework/commit/5111d81c4c7430e1b7f7382bcdd3760c11692476))
- correctness prevails over effort limits, budgets never decide verdicts ([`bae25eb`](https://github.com/jwitmann/opencode-dev-framework/commit/bae25ebaf0f404dea2e1a05af8fbf00fee484c17))
- user guide for df baseline; close framework-dir ignore gap ([`961176e`](https://github.com/jwitmann/opencode-dev-framework/commit/961176ecf4228d39282d765307511a2ded59f3db))
- findings block, baseline command, golden/bench contributor workflow ([`ddd036f`](https://github.com/jwitmann/opencode-dev-framework/commit/ddd036f94897c5837154fd38237207fd65eca0d1))
- front-door bullets for findings trailer and accepted failures ([`e70b6ad`](https://github.com/jwitmann/opencode-dev-framework/commit/e70b6ad46f5aa0b96161635576bfb520d85d4b58))
- drop release receipts log, tag is the record ([`e73f3ef`](https://github.com/jwitmann/opencode-dev-framework/commit/e73f3ef5865b04262237cb5aa91eca0d222919b4))

## [v1.18.0] - 2026-12-10

### Features

- one-call template apply with inline diffs, FYI-only drift nudge, docs-only dispatch skip ([`1b64583`](https://github.com/jwitmann/opencode-dev-framework/commit/1b645830f73d1fcd2edcac0c0a5f5d77f734f062))
- trigger-is-consent template update with single backup and update.exclude ([`d9f4537`](https://github.com/jwitmann/opencode-dev-framework/commit/d9f4537ed0053eac6d7f6eeccbde3a33401e6cb7))
- foreign-dirty notice and gate efficiency (plans 34-35) ([`0d98dcd`](https://github.com/jwitmann/opencode-dev-framework/commit/0d98dcd59440d287e89e1df070bb05518ef73bd5))

### Fixes

- emit lint-clean review skeletons (blank lines around headings) ([`cc59c9d`](https://github.com/jwitmann/opencode-dev-framework/commit/cc59c9d5fd8260b4fba918d36f28a5a457437597))
- standdown memory reunites snapshot files for tracker-only trees ([`0e87f2e`](https://github.com/jwitmann/opencode-dev-framework/commit/0e87f2ebc2924be7b7acfaa629e70e27b3158844))

### Documentation

- document dev_framework_update inline diffs and one-call apply ([`813ae63`](https://github.com/jwitmann/opencode-dev-framework/commit/813ae632087f6f5017f5f89201a67b2a21b746a5))
- record session-forms API as future UX option ([`2f617af`](https://github.com/jwitmann/opencode-dev-framework/commit/2f617af791735091d9791e54a9a8aa0c1c17e1a0))
- post-B measurement round confirms C decline (Plan 31 item 2) ([`0e5bca9`](https://github.com/jwitmann/opencode-dev-framework/commit/0e5bca90ffbac23bb38626d838319307d3cc961c))
- record tracker-only standdown follow-up as Phase 50.5 ([`e08cae4`](https://github.com/jwitmann/opencode-dev-framework/commit/e08cae470e9c313598defbb4cb1be3cf2609ace4))

## [v1.17.0] - 2026-12-03

### Features

- thread cooperative-stop signal through manual verify on all adapters ([`dcf7804`](https://github.com/jwitmann/opencode-dev-framework/commit/dcf7804f8a4e1392708ac815878f573254cb5e85))

### Documentation

- record cooperative-stop verify contract and Phase 48 upgrade probe ([`623275e`](https://github.com/jwitmann/opencode-dev-framework/commit/623275e01932f402de015b45b40ed35ddd0225e1))

## [v1.16.0] - 2026-12-02

### Features

- collapse long framework injections, mark elidable source kinds ([`c7a2a81`](https://github.com/jwitmann/opencode-dev-framework/commit/c7a2a816e2a6df7ef32c703ec137bccc8993a032))
- inject constitution via hidden system-prompt section ([`2d738e2`](https://github.com/jwitmann/opencode-dev-framework/commit/2d738e2ce08f9c09ce4c7847aa04a617eecd6e12))
- declare systemPrompt seam so the hidden constitution section registers ([`1c495ef`](https://github.com/jwitmann/opencode-dev-framework/commit/1c495ef253bcdbf5537fe4524e0444bad90bae24))

### Fixes

- keep constitution on non-elidable source kind, collapse is render-only ([`5f9b177`](https://github.com/jwitmann/opencode-dev-framework/commit/5f9b177ef2d05a85d25c6d767f00096bb4e8b5d6))
- drop details collapse, plain visible injections; kinds are labels only ([`32a5046`](https://github.com/jwitmann/opencode-dev-framework/commit/32a50464bd7178535ba80e50f026f0506467e8ff))

### Documentation

- DSH constitution now hidden systemPrompt section, pre-step fallback ([`b71417f`](https://github.com/jwitmann/opencode-dev-framework/commit/b71417fbf66429fa54373c4ebe2a4565b64a7931))

## [v1.15.2] - 2026-12-02

### Other

- synchronize startup runtime stamp cleanup ([`905df7e`](https://github.com/jwitmann/opencode-dev-framework/commit/905df7e461430c59ccb2534572256e77220394a0))

## [v1.15.1] - 2026-12-02

### Features

- plan 33 slice 0+1 — WP-01 ignore invalidation, WP-02 final-content drain, WP-03 Pi settlement single-flight, WP-04 content-aware specialist identity ([`5ae6bd7`](https://github.com/jwitmann/opencode-dev-framework/commit/5ae6bd7b06d5835f11435b938bf89bb9bcb69c18))
- plan 33 WP-06.1 — core pre-flight eligibility gate, skip reads for ineligible calls ([`c3bdd69`](https://github.com/jwitmann/opencode-dev-framework/commit/c3bdd6987cc4086bedc2e9fe99f1461b6c6e4a8e))
- plan 33 WP-06.2 — no-path results return before config reload and session setup ([`a73d1e8`](https://github.com/jwitmann/opencode-dev-framework/commit/a73d1e86fb4ba9787599c0230a9e62a8cb8b8b2b))
- plan 33 WP-06.3 — DSH mount config baseline, first hook skips duplicate parse ([`c9c2629`](https://github.com/jwitmann/opencode-dev-framework/commit/c9c2629ec11a0dd198715a954065e8ef8ecef6d1))
- plan 33 WP-06.4 — settlement outcome and abort checks before child probing ([`4c4ec52`](https://github.com/jwitmann/opencode-dev-framework/commit/4c4ec52075439ed39151e972a67f56a68fe95484))
- plan 33 WP-07 — pre-commit probe single-flight on the project generation ([`0698443`](https://github.com/jwitmann/opencode-dev-framework/commit/069844386b06dcd84b5cf8574a44546ac3c29eab))
- plan 33 WP-08 — DSH turn-stopping exits early for aborted turns ([`46c7da3`](https://github.com/jwitmann/opencode-dev-framework/commit/46c7da342541d8df338e596beb54b5fc1fd7e452))
- plan 33 WP-09.1 — drift-scan single-flight shares concurrent identical scans ([`2bbb096`](https://github.com/jwitmann/opencode-dev-framework/commit/2bbb096bd5299deab8d58008fc5ba82d1751194b))
- plan 33 WP-09.2 — package-owned memoization for version, enumeration, sources ([`e3ff473`](https://github.com/jwitmann/opencode-dev-framework/commit/e3ff473f779d5ff188e2e6903af2edd8fe5e0ceb))
- plan 33 WP-09.3 — serialized snapshot writes with latest-request-wins generations ([`70b489f`](https://github.com/jwitmann/opencode-dev-framework/commit/70b489f1dace242030b51a7efb16af33d1389d6c))
- plan 33 WP-09.4 — Pi child stamp suppression and DSH startup-drift marker ([`8a51dc1`](https://github.com/jwitmann/opencode-dev-framework/commit/8a51dc1acb2add1518ad655d8ef34ec6ff7c0d84))
- plan 33 WP-10.1 — bounded post-edit batch scheduler with eligibility gate ([`a23a3af`](https://github.com/jwitmann/opencode-dev-framework/commit/a23a3afce266940f396994410dc6f4f153f4263d))
- plan 33 WP-10.2 — concurrent post-edit pipelines in DSH and Pi adapters ([`7d08acc`](https://github.com/jwitmann/opencode-dev-framework/commit/7d08acc45d6e5a1f02083709b756cf8d5e5cbf0d))
- plan 33 WP-11 — bound-parallel fingerprint/stat reads with ordering pins ([`f14ef4e`](https://github.com/jwitmann/opencode-dev-framework/commit/f14ef4ed95652b3c55b42df0e3434000772d5f5a))
- plan 33 WP-12.1 — DSH completed-dispatch reuse on live signatures ([`56abc4e`](https://github.com/jwitmann/opencode-dev-framework/commit/56abc4ea4d0049d64e2938dcdd8e3f67c441d557))
- plan 33 WP-12.2 — compact reviewer prompts plus one stable scope snapshot ([`2976a48`](https://github.com/jwitmann/opencode-dev-framework/commit/2976a48beab30a1896dae8486ab7466da7b7e235))
- plan 33 WP-12.3 — specialist batch setup, probe and invocation once per dispatch ([`fd69d6f`](https://github.com/jwitmann/opencode-dev-framework/commit/fd69d6f841a1c4ee2b64f4178f4b47e5a1394545))
- plan 33 WP-13.1 — core cancellation, cancelled verdict, no-evidence-on-abort ([`e4a7224`](https://github.com/jwitmann/opencode-dev-framework/commit/e4a7224874b6534496932eb9539b312019e59241))
- plan 33 WP-13.2 — adapter signal threading, scope abort, killed-not-ignored ([`a52566e`](https://github.com/jwitmann/opencode-dev-framework/commit/a52566e590622a0ecb033fad824956afa25d4e65))
- plan 33 WP-13.3 — cancelled verdict exits silently on all adapters ([`c7e551c`](https://github.com/jwitmann/opencode-dev-framework/commit/c7e551c63c286de8604141d57a577876a3ad1b4f))
- plan 33 review hardening — abort-aware reuse keys, DSH identity guard, Pi signal threading ([`9d132ce`](https://github.com/jwitmann/opencode-dev-framework/commit/9d132ced4f19cb553c06a441090fbbd8a97c6894))
- plan 33 WP-15 — lazy ghost filter and substituteFiles fast path in runGate ([`47e2755`](https://github.com/jwitmann/opencode-dev-framework/commit/47e27551eedf07f80e64a63f58ed2d55836a50f2))
- plan 33 WP-15 — Pi scratch cleanup on settled failures, backward JSONL scan ([`62551de`](https://github.com/jwitmann/opencode-dev-framework/commit/62551de4f033c1425e2f4bacbf7326c7f12f4668))
- plan 33 WP-15 — lazy bundled constitution read in append mode ([`49c9f17`](https://github.com/jwitmann/opencode-dev-framework/commit/49c9f171c23dd3bea10d2b86918bd3b96d36c021))
- plan 33 WP-16/WP-14 — roster identity cache, DSH summary-once ([`33d5646`](https://github.com/jwitmann/opencode-dev-framework/commit/33d56465f50ce2c9ae759945da3c6347a4cdb8a6))
- plan 33 Slice 6 review hardening — comment home, stat timing, kill-path choice ([`2e86646`](https://github.com/jwitmann/opencode-dev-framework/commit/2e86646f94e349ef12bded59c2b54a02708f126d))
- plan 33 WP-15 — shell redirect parse-once pairs plus parser allocation hoists ([`64df668`](https://github.com/jwitmann/opencode-dev-framework/commit/64df6682521eba6557e23b50b118dece403db784))
- plan 33 WP-15 — shell parse-once review hardening, LANDED disposition ([`dc9e246`](https://github.com/jwitmann/opencode-dev-framework/commit/dc9e246d797daef6bae403525dd89250db50ac8b))
- plan 33 WP-15 — Pi parse-once pin, typo fix, VERIFIED CLEAN disposition ([`5df516f`](https://github.com/jwitmann/opencode-dev-framework/commit/5df516fe2bc83cf985f8e87910585ab7f5ffc6d3))
- plan 33 WP-16 — share in-flight ancestry walks, generation-guarded commit ([`4791074`](https://github.com/jwitmann/opencode-dev-framework/commit/479107436df7321fd0be4198dc970c9e6edfd01c))
- plan 33 WP-15 — coverage pre-filter, skip regex build on substring miss ([`d2dadda`](https://github.com/jwitmann/opencode-dev-framework/commit/d2daddae69a4d88ede07aaa0cfdbb073b17e0717))
- DSH dispose teardown — generation-guarded listeners, post-gate re-check ([`9671f1d`](https://github.com/jwitmann/opencode-dev-framework/commit/9671f1ddd114446df88e255668136e6ffa0d78a8))

### Fixes

- close hotpath gaps found in review battery ([`c0f1782`](https://github.com/jwitmann/opencode-dev-framework/commit/c0f178245029ac3f2b0caec56a67df02d7bd3404))
- nest drain error-path tests inside WP-02 describe, use sleep helper ([`1ee2bb8`](https://github.com/jwitmann/opencode-dev-framework/commit/1ee2bb89c9b5be91b0c27c61767081c230f76f0d))
- clear settlementPhase on unknown-identity shutdown too ([`a90fa04`](https://github.com/jwitmann/opencode-dev-framework/commit/a90fa04f3664740699141f8233f04d45f0b34522))
- plan 33 WP-06.2 — keep extraction inside fail-open try in both adapters ([`5b43694`](https://github.com/jwitmann/opencode-dev-framework/commit/5b43694d7127e6b66150f3dae18066b12a6c169d))
- formatter fallout and load-robust runtime-stamp polling in WP-08 tests ([`43a0d8a`](https://github.com/jwitmann/opencode-dev-framework/commit/43a0d8abd25cb7239dd3427c2d0fa5aa7a53e90f))
- close plan 33 cancellation and drain races ([`f97f154`](https://github.com/jwitmann/opencode-dev-framework/commit/f97f1548eb42353e856f3b73e143869c1d37832e))

### Documentation

- add settlement gate worked session ([`3aaf762`](https://github.com/jwitmann/opencode-dev-framework/commit/3aaf7621123f6f9a361b391e8560bd58470acede))
- point README quickstart at worked sessions ([`ce0a353`](https://github.com/jwitmann/opencode-dev-framework/commit/ce0a35339e3d768e68c4958156aa9334e3fc795b))
- move worked-sessions pointer to how-it-fits-together ([`88108a7`](https://github.com/jwitmann/opencode-dev-framework/commit/88108a7e5739e3669479893929e774ec984dc8e5))
- commit plan 32 settlement-gate worked-session brief ([`cb16029`](https://github.com/jwitmann/opencode-dev-framework/commit/cb16029af252df43f8f7e26dfb8b11ac1a017ef6))
- harden settlement-gate session with expected payload and midpoint ([`67c8e10`](https://github.com/jwitmann/opencode-dev-framework/commit/67c8e10c06ce0d2139d4392aa2907115bd7e42ee))
- add pre-flight bypass and plan takedown worked sessions ([`b83c746`](https://github.com/jwitmann/opencode-dev-framework/commit/b83c7464b0ea8b9f6b4373e4edc03f88f26b9600))
- point README and opencode guide at all worked sessions ([`8d9cf58`](https://github.com/jwitmann/opencode-dev-framework/commit/8d9cf5851ea482f2fd175f9b14610f0e6d165c16))
- plan cross-adapter hot-path remediation ([`5fd79bc`](https://github.com/jwitmann/opencode-dev-framework/commit/5fd79bc370d2efba9228a688f671a0fdbd120d9a))
- clarify background delegation receipts ([`7e0cc86`](https://github.com/jwitmann/opencode-dev-framework/commit/7e0cc868f94830a54bfd0c620fe67edfc4a5c9a4))
- WP-05 direct local tool invocation guidance ([`7bd14ad`](https://github.com/jwitmann/opencode-dev-framework/commit/7bd14ad81258cfe5b167b2973b3e2f325c674d0f))
- restore blank line eaten by no-op edit in 08-notes ([`79a318f`](https://github.com/jwitmann/opencode-dev-framework/commit/79a318f5bd17ab8c801209e8b53bad7bab933e83))
- plan 33 Slice 3 — tick 47.4, fresh review artifact ([`896467c`](https://github.com/jwitmann/opencode-dev-framework/commit/896467c897da283ef5b5a78c888e520afb2dfe09))
- plan 33 Slice 4 — tick 47.5 ([`4a3b995`](https://github.com/jwitmann/opencode-dev-framework/commit/4a3b995a5b798f432bb0ec62bb32e917066f57db))
- mark Slice 5 (47.6) complete ([`b0dca0b`](https://github.com/jwitmann/opencode-dev-framework/commit/b0dca0b77209f669c1ddb2f9baffe8a387fdca87))
- mark Slice 6 (47.7) complete ([`c964ed7`](https://github.com/jwitmann/opencode-dev-framework/commit/c964ed7e44bd5b08d38312122f57970f94ee30c4))
- plan 33 final measurements, dispositions, mark Slice 7 (47.8) complete ([`878b714`](https://github.com/jwitmann/opencode-dev-framework/commit/878b7141d415aacea55531162aec38216427f3c5))
- frame declined WP-15 rows as declined scope, not debt ([`9330fba`](https://github.com/jwitmann/opencode-dev-framework/commit/9330fba0af59f3e60318dbe2907dcf6b48b377a5))
- plan 33 flip review-coverage and ancestry-sharing rows to LANDED ([`7d0991c`](https://github.com/jwitmann/opencode-dev-framework/commit/7d0991c5008ccbfd4c3edf001dca7f2db8ba0991))
- plan 33 mark null-constitution caching VERIFIED CLEAN ([`c1dbe04`](https://github.com/jwitmann/opencode-dev-framework/commit/c1dbe04eed564564e8be745ab9ca4516f8cd688c))
- record global+project double-registration fix ([`93c69a1`](https://github.com/jwitmann/opencode-dev-framework/commit/93c69a142ecc9c4623bd45b22e5c9520436ee925))
- per-project plugin registration, global entry removed ([`ca90a69`](https://github.com/jwitmann/opencode-dev-framework/commit/ca90a6915f5545cfd296ba2331ea7bbb2dee3cb8))
- close opencode.md, plan-33 status, and DSH-dispose notes gaps ([`7fef24c`](https://github.com/jwitmann/opencode-dev-framework/commit/7fef24c5e11fc3cbb58f060ac6d9673172f107e0))
- close plan 33 documentation gaps ([`02a6ff9`](https://github.com/jwitmann/opencode-dev-framework/commit/02a6ff938f6fe6a795f3e54bce0bac60a37cc8f8))

### Other

- plan 33 Slice 2 review hardening — abort idiom, state naming, mock specifiers, warn placement ([`2126bc8`](https://github.com/jwitmann/opencode-dev-framework/commit/2126bc881507444732506a8bed01103c652afb8b))
- plan 33 Slice 3 review hardening — id-less drift guard, cache-routed installs, snapshot seam docs ([`54474f5`](https://github.com/jwitmann/opencode-dev-framework/commit/54474f5d86aef2d7f98ea1e86c69dfe0dad77e5b))
- plan 33 Slice 4 biome autofix fallout (import order, param, wrap) ([`6c47d1c`](https://github.com/jwitmann/opencode-dev-framework/commit/6c47d1c2a79be070f1543e9ae4e2464e68145109))
- plan 33 Slice 4 review hardening — adapter comment pointers, Plan-tag describes, file-scope fpGate reset, behavioral default-bound test, Pi serial pin ([`d115de1`](https://github.com/jwitmann/opencode-dev-framework/commit/d115de17451eb2e838d03e1983e352f3cc4af273))
- apply check:fix import order and formatting (slice 5) ([`f465972`](https://github.com/jwitmann/opencode-dev-framework/commit/f465972cf17516f3df6edac0b591e11bcdd28c70))
- apply check:fix import order and formatting (slice 6) ([`2de410f`](https://github.com/jwitmann/opencode-dev-framework/commit/2de410fbe217d66eec97f8240ec5a2f57985cbf7))
- collapse registry test import per biome format ([`2df08a8`](https://github.com/jwitmann/opencode-dev-framework/commit/2df08a8e7112d545561f300c89f369ac2d47d482))
- plan 33 review hardening — InFlight casing, guard shape ([`204fc4d`](https://github.com/jwitmann/opencode-dev-framework/commit/204fc4dc36bf5f8a70d5bd9e25414845fff6216a))
- emit TUI declarations for package exports ([`a91c60f`](https://github.com/jwitmann/opencode-dev-framework/commit/a91c60f6d39e234311c80abf65ff02566a8de30d))

## [v1.15.0] - 2026-12-01

### Features

- prefill review skeleton on review-block feedback ([`fa378ca`](https://github.com/jwitmann/opencode-dev-framework/commit/fa378ca9d63487bed98ec9a86e7aa92d3658e944))
- review-first deferral skips gate commands when review is unmet (Plan 31 Proposal B) ([`d8e5a07`](https://github.com/jwitmann/opencode-dev-framework/commit/d8e5a07b3e15ec6f48be79715ef0322395561a26))
- content-hash pass-cache key and gate-counters observability (Plan 31 items 1+3+4) ([`3d70a91`](https://github.com/jwitmann/opencode-dev-framework/commit/3d70a91bc57d35a6d3b2bc07b52b1f1c96d6ab7f))

### Documentation

- ground session efficiency plan in session survey ([`860584c`](https://github.com/jwitmann/opencode-dev-framework/commit/860584ced3747cc29fda676286ce93a0ec92082a))
- fix Plan 31 prefill scope and tripwire contract ([`99c009f`](https://github.com/jwitmann/opencode-dev-framework/commit/99c009f1790367cc38d553ca473969759b7d376b))
- tighten session efficiency review contracts ([`f90f0ab`](https://github.com/jwitmann/opencode-dev-framework/commit/f90f0ab525914e13167f593ff742d93c8537b422))
- fix Plan 31 review-state terminology ([`55b7ba3`](https://github.com/jwitmann/opencode-dev-framework/commit/55b7ba3590ac6996a9dd318b174f84d66da7c86b))
- complete Plan 31 invalid review inventory ([`6191854`](https://github.com/jwitmann/opencode-dev-framework/commit/6191854a39f23f50f4628e9ef0891a341f1ef7e0))
- dual opencode+tui registration obsolete, causes duplicate plugin ID ([`52e5815`](https://github.com/jwitmann/opencode-dev-framework/commit/52e5815e7680cb05a07d25967d0a91fa841a7045))
- user-manual currency for review-first deferral, prefill, and gate-counters ([`c38c83d`](https://github.com/jwitmann/opencode-dev-framework/commit/c38c83de89748333dd7211de3c3b96969f5db91b))

## [v1.14.1] - 2026-12-01

### Features

- wire jscpd clone gate and eliminate 150+ token duplications ([`c64f605`](https://github.com/jwitmann/opencode-dev-framework/commit/c64f60558501cd4f9a15bd07177c037fbf4b4893))

### Fixes

- keep adapter output off the TUI terminal in UI mode ([`7950081`](https://github.com/jwitmann/opencode-dev-framework/commit/7950081539647d43f7bc53fb2c70d397cf125025))

### Documentation

- verify efficiently, one gate run per batch ([`8d40884`](https://github.com/jwitmann/opencode-dev-framework/commit/8d408843b6a4cd707deac6c38522405e8110b523))
- review artifact skeleton in delegation rule ([`bb91eef`](https://github.com/jwitmann/opencode-dev-framework/commit/bb91eef6c84bd7e0b5c32c0af610ae2c9ef0a1a1))
- plan 31 session efficiency proposals ([`daac64e`](https://github.com/jwitmann/opencode-dev-framework/commit/daac64ef658f788f2dc62d95d3d21b4200ffed8c))
- UI-mode diagnostics go to host notification, not stderr ([`37f0775`](https://github.com/jwitmann/opencode-dev-framework/commit/37f0775b6c339910d248b3f54f0d90263005154d))

### Other

- refuse release on dirty tree ([`fa8e1ce`](https://github.com/jwitmann/opencode-dev-framework/commit/fa8e1ce94aba6103dfe466c991af029ab6ca9d27))

## [v1.14.0] - 2026-11-30

### Features

- Pi adapter slice 0 spike and slice 1 lifecycle/constitution ([`d979072`](https://github.com/jwitmann/opencode-dev-framework/commit/d979072f2ab352199cc64d2e0a40bf856015edde))
- Pi adapter slice 2 pre-flight and guardrails ([`6f68e2c`](https://github.com/jwitmann/opencode-dev-framework/commit/6f68e2cb075dc8ec89b0c45dfac21c34ffa62bab))
- Pi adapter slice 3 tracking and post-edit format/lint ([`9f6ae1f`](https://github.com/jwitmann/opencode-dev-framework/commit/9f6ae1ff05db0e04666e5eff0205f8ab23543986))
- Pi adapter slice 3 tracking and post-edit format/lint ([`1fdfc56`](https://github.com/jwitmann/opencode-dev-framework/commit/1fdfc5664a373cd063dcb19a6ab1355abd43e357))
- Pi adapter slice 4 settlement gate ([`513abf6`](https://github.com/jwitmann/opencode-dev-framework/commit/513abf6a7a2ed1bef9335b322dae3ed9ae87d8b4))
- Pi adapter slice 4 settlement gate ([`f0691f3`](https://github.com/jwitmann/opencode-dev-framework/commit/f0691f385305eafa7519da2c0c2b6c172f952304))
- Pi adapter slice 5 tools and commands ([`9963e6c`](https://github.com/jwitmann/opencode-dev-framework/commit/9963e6c6e0d79d7eec2ba6a5c8c5ceea9b2a82a1))
- Pi adapter slice 5 tools and commands ([`d46cb78`](https://github.com/jwitmann/opencode-dev-framework/commit/d46cb788c1a0b0cf5f264e74b6e9971ad2e69552))
- Pi adapter slice 6 specialist subprocess dispatch ([`04a8b2a`](https://github.com/jwitmann/opencode-dev-framework/commit/04a8b2aeb710a282ad38f4f9b016fd6e457e5a56))
- Pi adapter slice 6 specialist dispatch + exec transport fix ([`71fe1de`](https://github.com/jwitmann/opencode-dev-framework/commit/71fe1de22026ffaf348d221f9983506f3353bfc7))
- settle-time pre-flight backstop closes shell-write bypass ([`2d48702`](https://github.com/jwitmann/opencode-dev-framework/commit/2d48702c73d35e7a7ddeb53e63d94b734af6e185))
- conditional /df-goal via timmyjl12/pi-goal with checks-only delegation ([`3de0696`](https://github.com/jwitmann/opencode-dev-framework/commit/3de0696fc178c08887c26aa5162fbdaf8f2135f4))

### Fixes

- harden Pi session state and completion races ([`da95676`](https://github.com/jwitmann/opencode-dev-framework/commit/da9567664bb255c52f2406275c07b78b1918a302))
- verdict-aware guardrail reasons; warn logs stop claiming blocks ([`77418f4`](https://github.com/jwitmann/opencode-dev-framework/commit/77418f48a753e339891bd7e897e7ba0fb43df506))

### Documentation

- record v1.13.2 npm publication ([`93e5f14`](https://github.com/jwitmann/opencode-dev-framework/commit/93e5f145ae426af9a0f6111c2d942c23222cf571))
- record host expansion survey ([`2cade01`](https://github.com/jwitmann/opencode-dev-framework/commit/2cade01ac369fc28e9877d556ccd4312a8fcffa7))
- separate install from quickstart ([`1763ccb`](https://github.com/jwitmann/opencode-dev-framework/commit/1763ccb21a7847e91e07b477e70b1de98f7cd99b))
- separate shared and adapter guides ([`2566afb`](https://github.com/jwitmann/opencode-dev-framework/commit/2566afb0a1495947e9a37b53a71230bd0b5dd973))
- clarify contributor and adapter guidance ([`0afc18c`](https://github.com/jwitmann/opencode-dev-framework/commit/0afc18c986b7bb24ab7d7cdf21b6a37008db6234))
- add upgrade and removal lifecycle ([`44d7c32`](https://github.com/jwitmann/opencode-dev-framework/commit/44d7c3259965711287b08ceeb92b1fe2db7f233e))
- add team setup guidelines ([`d4a58a5`](https://github.com/jwitmann/opencode-dev-framework/commit/d4a58a597e11419e664fe6fb62aa3f4531482c1f))
- add GitHub contribution templates ([`ac76401`](https://github.com/jwitmann/opencode-dev-framework/commit/ac764016b28cf3764cb203e3de9df857dc899b7a))
- survey Kimi Code and Antigravity ([`82bc3e4`](https://github.com/jwitmann/opencode-dev-framework/commit/82bc3e43310d330c091d51ebb3289d0a0133ff07))
- define host-support ownership boundary ([`48ed454`](https://github.com/jwitmann/opencode-dev-framework/commit/48ed4543c5418c91dfbec3e6b498a018f7136f67))
- record BAS feature-transfer candidates ([`d493b3f`](https://github.com/jwitmann/opencode-dev-framework/commit/d493b3f6eb26a931065edfd65f5123601e17aa82))
- plan Pi adapter implementation ([`4b6ae17`](https://github.com/jwitmann/opencode-dev-framework/commit/4b6ae178da87a9d5e6280173e77045cbdac393e6))
- mark Pi slice 3 done with final evidence ([`bfef7e9`](https://github.com/jwitmann/opencode-dev-framework/commit/bfef7e9d75c377a90dc2c01c6513c57c8cb72dd0))
- correct slice-3 test count to 14 ([`f3fea7c`](https://github.com/jwitmann/opencode-dev-framework/commit/f3fea7c641a501238952890ecf739b0dcf30e654))
- Pi adapter manual, live matrix receipt, and support updates ([`8d105eb`](https://github.com/jwitmann/opencode-dev-framework/commit/8d105eb719dceb0648b362e518f185e46bf3b7fc))
- tick Plan 29 completion checkbox ([`ff84e00`](https://github.com/jwitmann/opencode-dev-framework/commit/ff84e003698a9f897fcebd4385b40b33452aa2e7))
- record dev_framework_verify PASS in Plan 29 receipt ([`e765f40`](https://github.com/jwitmann/opencode-dev-framework/commit/e765f40b287d4d8d5f5f3c240d640f88a4cc4067))
- plan optional Pi goal integration ([`e6ce00c`](https://github.com/jwitmann/opencode-dev-framework/commit/e6ce00c0180a4feb0e9a4ae27590907842675fda))
- absence-claim rule and review battery ledger ([`c6ea7c7`](https://github.com/jwitmann/opencode-dev-framework/commit/c6ea7c7a50e8c26cbc5bca8f5e884e3766b05c4e))
- record Pi goal vetting — timmy GO via checks-only, live matrix, isolation rule ([`98e29b1`](https://github.com/jwitmann/opencode-dev-framework/commit/98e29b1b3cc0cfec9f6228e25cc09c2c6b06309a))
- close 46.4 with Pi provider install guide ([`6daf3d0`](https://github.com/jwitmann/opencode-dev-framework/commit/6daf3d00e61abc58b71a7b2d01872936ce5d1f30))
- close 46.4 — Pi goal integration complete ([`7e7a298`](https://github.com/jwitmann/opencode-dev-framework/commit/7e7a298d511463143c386b635271d083d3ece599))
- close Slice 2b deferred gaps — edit-invalidates proven live, rest triaged ([`39691f8`](https://github.com/jwitmann/opencode-dev-framework/commit/39691f87417797a23c94537feead857e681b8d64))
- mark Phase 46 complete — fix stale proposed/deferred status lines ([`37f07c8`](https://github.com/jwitmann/opencode-dev-framework/commit/37f07c8b7567f4fced46658a5f7495f95b29d91e))
- mark Pi df-goal shipped — fix stale deferred/not-registered lines ([`0c161c5`](https://github.com/jwitmann/opencode-dev-framework/commit/0c161c57e081c6844e90c7f27a1e0bca2a10dcc2))

### Other

- biome format harness files (pre-existing check failure) ([`8c1e22a`](https://github.com/jwitmann/opencode-dev-framework/commit/8c1e22a9fa1067f71b9994a7c350879b97f70877))
- frame supervisor as intentionally unused, checks-only intended mode ([`7fde537`](https://github.com/jwitmann/opencode-dev-framework/commit/7fde537a2ecb4632f3617a4ba957c15b865066d0))

## [v1.13.2] - 2026-11-27

### Fixes

- aggregate review artifact diagnostics ([`25cdf59`](https://github.com/jwitmann/opencode-dev-framework/commit/25cdf59953865162d054ef1c9f6e5eda33329468))

### Documentation

- record v1.13.1 npm publication ([`c51e5d5`](https://github.com/jwitmann/opencode-dev-framework/commit/c51e5d533f5afa350eb823465cd1e2278bfbc6e1))
- explain review artifact block diagnostics ([`555390c`](https://github.com/jwitmann/opencode-dev-framework/commit/555390c75aa98dc0aaf454e001e0626a43fae5ff))

## [v1.13.1] - 2026-11-27

### Fixes

- validate dev_framework_ignore tool input ([`fd0a4fc`](https://github.com/jwitmann/opencode-dev-framework/commit/fd0a4fc034940b95c75057f9fd683fb0ab8aca35))

### Documentation

- scratch pitfall points at the ignore hotlist ([`faafed9`](https://github.com/jwitmann/opencode-dev-framework/commit/faafed9ef539699affc846da7eca6fa3e73c72ea))
- README df-ignore row states purpose and cross-links ([`4fcee26`](https://github.com/jwitmann/opencode-dev-framework/commit/4fcee268ca6ee9efd5849839b414a3a11dff246f))
- README limitations note session-ignore lifetime ([`19471d9`](https://github.com/jwitmann/opencode-dev-framework/commit/19471d95ede2217e207b71a1d103a24cde87d075))
- principles cover evidence-over-heuristics and single-job scope ([`bbee327`](https://github.com/jwitmann/opencode-dev-framework/commit/bbee327441ea0599bf338a06f8a04eead989a706))
- close deferred items - stopping shelved, Effect declined, npm live ([`bc78e0a`](https://github.com/jwitmann/opencode-dev-framework/commit/bc78e0a2f04883c0c2a4cbc83d23d4173dd6e09e))
- Effect stays deferred with Effect-only host trigger ([`ba5daf8`](https://github.com/jwitmann/opencode-dev-framework/commit/ba5daf8a446a02546dbd944716d390eb027ebaac))

## [v1.13.0] - 2026-11-24

### Features

- add gate.ignore schema with native and flat config support ([`efb17d6`](https://github.com/jwitmann/opencode-dev-framework/commit/efb17d65159e429222b018867767ca13ab14858a))
- gate-ignore hotlist with /df-ignore session command ([`c7c0bbd`](https://github.com/jwitmann/opencode-dev-framework/commit/c7c0bbd0e7a123bf869d411368347ef40d12c577))

### Documentation

- read exit codes from the command, never downstream of a pipe ([`f7d389e`](https://github.com/jwitmann/opencode-dev-framework/commit/f7d389edd6e4b1dc5f2f7497b1e6eacffdeb0b73))
- gate blocks over scratch files is completeness-by-design ([`818b568`](https://github.com/jwitmann/opencode-dev-framework/commit/818b56828b837a52492adf2764c1f01006645136))
- document gate.ignore in the configuration reference ([`a567289`](https://github.com/jwitmann/opencode-dev-framework/commit/a56728933197545586dbc0b0aa67ac7b00c868d5))
- cover /df-ignore in README command table and gate bullet ([`627882b`](https://github.com/jwitmann/opencode-dev-framework/commit/627882b9b7dfadc059ef1b20770afc830c15e3b0))

## [v1.12.0] - 2026-11-24

### Features

- require duties before summary in Definition of done ([`3700e87`](https://github.com/jwitmann/opencode-dev-framework/commit/3700e87a120fbebddabb5a953a4cc2e099a13b49))
- structured specialist findings on DSH via outputSchema ([`eb84aec`](https://github.com/jwitmann/opencode-dev-framework/commit/eb84aec911a80419910fb4c63670f7a50520815e))
- least-privilege permissions on shipped reviewer agents ([`3c7035d`](https://github.com/jwitmann/opencode-dev-framework/commit/3c7035d88ea38b6bbe278beb5b3f4b2f1fe71d3d))

### Fixes

- prefix unused goals.create stub param ([`ffc45e5`](https://github.com/jwitmann/opencode-dev-framework/commit/ffc45e501e23737ded2f4ac7fb8598915256f97a))
- single-line boolean returns in agents.test.ts ([`196a271`](https://github.com/jwitmann/opencode-dev-framework/commit/196a27133703a96abb7ee7839d7a7fdf0b70d0c4))
- clear all biome warnings (literal keys, non-null assertions) ([`15520e7`](https://github.com/jwitmann/opencode-dev-framework/commit/15520e76112e613f599fcdb7b6ce663c285925b6))

### Documentation

- point OpenCode users at host formatter config ([`0b7a733`](https://github.com/jwitmann/opencode-dev-framework/commit/0b7a733d7250b776479deac0fd9f3fdf920f61b9))
- skill flags missing host formatter on OpenCode, skips DSH ([`5976271`](https://github.com/jwitmann/opencode-dev-framework/commit/5976271a9962b8d4ea7a46fde9b135dc8a4e96c3))
- tick 26.0 plan-written box, executed 2026-11-17 ([`df5bff9`](https://github.com/jwitmann/opencode-dev-framework/commit/df5bff9876e7166a87d05470e3d8da039c050d25))
- record parked-list ranking and verdicts ([`ab50764`](https://github.com/jwitmann/opencode-dev-framework/commit/ab50764739fef1d72752dd2038716f0ea148e5b3))
- correct parked-list ranking against host source ([`eebd967`](https://github.com/jwitmann/opencode-dev-framework/commit/eebd9671e6794a2ac7749d119d90d572d60bed7d))
- record OpenCode side of toolFilter intent as covered ([`1940e34`](https://github.com/jwitmann/opencode-dev-framework/commit/1940e34d6248dc9fdd7e344ff6c31be5b0221fd5))
- close out #1 with the mirrored OpenCode/DSH designs ([`befe5c8`](https://github.com/jwitmann/opencode-dev-framework/commit/befe5c82fc896a528f047c41181a04b66e466563))
- record model-pinning rejection as deliberate non-goal ([`c2ad222`](https://github.com/jwitmann/opencode-dev-framework/commit/c2ad222ec9c0dc0ec9e653c02763559522c92cb8))
- reframe model pinning as deferred-until-requested ([`20f7cca`](https://github.com/jwitmann/opencode-dev-framework/commit/20f7ccaadfda48f5c000d676a7f3e7617251453c))
- note agentOptions feasible on spawn provider ([`f79923d`](https://github.com/jwitmann/opencode-dev-framework/commit/f79923d56907f9f4fedf46b327267b79769d08b0))
- record depth-cap decline alongside deferred model pinning ([`8a1c309`](https://github.com/jwitmann/opencode-dev-framework/commit/8a1c309cf4987b62705cd763a005b99a95557db6))
- depth-cap decline originated OpenCode-side ([`d6ff014`](https://github.com/jwitmann/opencode-dev-framework/commit/d6ff014d232f3466017bc2dfa5be281f689a9848))
- note least-privilege reviewer frontmatter in README ([`5a7935f`](https://github.com/jwitmann/opencode-dev-framework/commit/5a7935f5e9b6d37e59104f83590cc2fb09ba2a93))

### Other

- drop V1 agent frontmatter for native V2 format ([`0c4a159`](https://github.com/jwitmann/opencode-dev-framework/commit/0c4a159a32b6022abc1330257c9f9d1002f9d69d))
- remove dead V1 client path from logger ([`e4a0065`](https://github.com/jwitmann/opencode-dev-framework/commit/e4a0065cb2cf290f41a3c322d8a67b0d1a4d7b2a))

## [v1.11.1] - 2026-11-24

### Documentation

- record secret-output redaction as evaluated and rejected non-goal ([`0fb6786`](https://github.com/jwitmann/opencode-dev-framework/commit/0fb6786e1979227397c60033fa47f4fa3d0166ab))
- highlight enforcement principles in README ([`9c0d2ce`](https://github.com/jwitmann/opencode-dev-framework/commit/9c0d2ceff073ab998a261dda14d2d2a916766884))
- embed rendered flow SVG so npm shows the diagram ([`3dcd813`](https://github.com/jwitmann/opencode-dev-framework/commit/3dcd813cac7073e14c91d6cdc0984471182005ef))
- add Secrets section recommending gitleaks at the commit boundary ([`ab76191`](https://github.com/jwitmann/opencode-dev-framework/commit/ab76191ef08ada542c7194502a7e36db12ad0f06))
- name runtime-redaction plugins in Secrets section, without endorsement ([`6a32297`](https://github.com/jwitmann/opencode-dev-framework/commit/6a322973bc8967d8902fbbfcb7610b4439dff33d))
- point README guardrails bullet at Secrets section ([`df89287`](https://github.com/jwitmann/opencode-dev-framework/commit/df8928724f268e56479815f95b3da08c3698376b))
- fix stale plugin key, npx package name, and lint wording in install docs ([`1d98ad6`](https://github.com/jwitmann/opencode-dev-framework/commit/1d98ad6b17d7a2ec89845644f778385290789d91))
- correct intro to host-split formatting truth, clarify who runs formatter ([`eb08b50`](https://github.com/jwitmann/opencode-dev-framework/commit/eb08b503c4831e6665f005481b5ad053a08c3291))
- add DSH compat floor to install step ([`c3cad0f`](https://github.com/jwitmann/opencode-dev-framework/commit/c3cad0fc627062953bc25f1f4586459e86b2130b))

## [v1.11.0] - 2026-11-23

### Documentation

- restore native OpenCode plugin statement with compat floor ([`daee7ca`](https://github.com/jwitmann/opencode-dev-framework/commit/daee7ca65e27e783295c7bfa663b7ff8d31ff051))
- record DSH community-docs observations and parked subagent enhancements ([`1c0747c`](https://github.com/jwitmann/opencode-dev-framework/commit/1c0747ccff774f22d1f3ee9dae7eabfb78ee2518))
- host-upgrade skew pends odf-gates, downgrade-or-redetect ([`067801b`](https://github.com/jwitmann/opencode-dev-framework/commit/067801b38a77a6ef3dc7a21e3c5e3623bc1ecd0b))
- surface OpenCode v2.x compat floor in install step ([`27cc6d9`](https://github.com/jwitmann/opencode-dev-framework/commit/27cc6d96423261da6f24388bfcb463af97589abe))
- record OIDC trusted-publishing cutover in notes log ([`811189d`](https://github.com/jwitmann/opencode-dev-framework/commit/811189d7b9f5390be6a0da60e044a264632a9e4a))
- add dsh-plugin.org verified-listing badge to README ([`58f9eed`](https://github.com/jwitmann/opencode-dev-framework/commit/58f9eed9396d25071002feed3948cce7a0ceb526))
- add npm version, CI, and license badges to README row ([`9983578`](https://github.com/jwitmann/opencode-dev-framework/commit/99835785cc4c2aeb883e0be16a9b002a8bf3636d))
- use live-verified compat phrasing the opencode.im checker recognizes ([`98eada0`](https://github.com/jwitmann/opencode-dev-framework/commit/98eada06cd5dcf9194ff36142c18b1fee333b8a9))
- add OpenCode V2 badge to README row, matching VCC README ([`f124421`](https://github.com/jwitmann/opencode-dev-framework/commit/f124421f088fc06a50b871be4bd122afa158fe20))
- correct CLI help and release status ([`ca5fda2`](https://github.com/jwitmann/opencode-dev-framework/commit/ca5fda25ecb8094f2e86b5c7f91324d573fafd49))

### Other

- restore native OpenCode plugin statement with compat floor" ([`89bde5f`](https://github.com/jwitmann/opencode-dev-framework/commit/89bde5f6c2faad75aeab9fd93182dfa3d2438794))
- publish via OIDC trusted publishing, drop NPM_TOKEN ([`6ab4290`](https://github.com/jwitmann/opencode-dev-framework/commit/6ab42902bb060c71f11045e3b7548d180596563b))
- update reuse guidance and brain ignores ([`578c589`](https://github.com/jwitmann/opencode-dev-framework/commit/578c5892767fd2261a584facd5874efda8dc4fba))

## [v1.10.2] - 2026-11-18

### Fixes

- drop stale after-release wording from legacy-upgrade warning ([`3910bde`](https://github.com/jwitmann/opencode-dev-framework/commit/3910bde3be3496bb98d1a5a49c53da61c6811ec3))

### Documentation

- add opencode.json plugin declaration example ([`0d45e65`](https://github.com/jwitmann/opencode-dev-framework/commit/0d45e65d60e7db460a685fa373341aad42f2c85f))

### Other

- add opencode-plugin discovery keyword ([`326bc62`](https://github.com/jwitmann/opencode-dev-framework/commit/326bc623f08f25e702b785c547d3591a2879b0e6))

## [v1.10.1] - 2026-11-18

### Documentation

- post-release install wording ([`aad6e24`](https://github.com/jwitmann/opencode-dev-framework/commit/aad6e2458ba8c5a4c864d8aebaa19d25f341a4d9))

### Other

- add dsh-plugin discovery keywords ([`549f097`](https://github.com/jwitmann/opencode-dev-framework/commit/549f0977fc63870524565aa6ed48c3267e016bc2))
- dual-harness package description ([`2c5dca1`](https://github.com/jwitmann/opencode-dev-framework/commit/2c5dca100a338a295c1f3852db39cbe7900c1682))

## [v1.10.0] - 2026-11-18

### Features

- add shared formatFile runner + tests (plan 25 slice 2) ([`d368329`](https://github.com/jwitmann/opencode-dev-framework/commit/d36832923fe20b5c368b4bae62fed219c1ff7c97))
- package DSH adapter in-place (plan 25 slice 4) ([`b9d335e`](https://github.com/jwitmann/opencode-dev-framework/commit/b9d335e18b3ccc0f0be8dc5888e05af05eace21f))
- correct DSH guard contracts (warn, guard-error, pre-flight, load) ([`d9ff568`](https://github.com/jwitmann/opencode-dev-framework/commit/d9ff568effb86ecaa83ca2f41e9f3107c52c7572))
- close DSH contract gaps (apply_patch pre-flight, kill-switch parity, artifact path) ([`4fa1266`](https://github.com/jwitmann/opencode-dev-framework/commit/4fa1266c0f6348e40040619c9585fd32858091aa))
- DSH superiority round (post-execute block, abort-aware steer, deny identity) ([`51d9adf`](https://github.com/jwitmann/opencode-dev-framework/commit/51d9adf1a32f4fde5ddd7663cc3ee28e44c8d09a))
- DSH shippables (export entry, user docs, staged live-fire) ([`0902491`](https://github.com/jwitmann/opencode-dev-framework/commit/090249181725325a9c2a84f472997370c0f0f623))
- DSH parity completion (constitution injection, df-goal/verify/profile/init/update) ([`52a5689`](https://github.com/jwitmann/opencode-dev-framework/commit/52a56893fbb61d185eb18baa3637f68b91f090b2))
- DSH df-runtime, stamp honesty, four agent tools ([`d51fb9a`](https://github.com/jwitmann/opencode-dev-framework/commit/d51fb9aaf11495760542a690898f534855715b55))
- DSH child-session guard (header read, gate skip, artifact deny) ([`d3df391`](https://github.com/jwitmann/opencode-dev-framework/commit/d3df391dad0e6dd82284ee5402b6deeda1d8c13f))
- DSH-native df-init (skill mirror, tool brief) + warn asks human ([`9ec3307`](https://github.com/jwitmann/opencode-dev-framework/commit/9ec3307bf08cb9201af6ed7b647a8719a9963b1f))
- honest df-status on DSH (formatter attribution, seam visibility) ([`661d093`](https://github.com/jwitmann/opencode-dev-framework/commit/661d093218756adbf7fa08e0eaf97d34d22e0dcd))
- maintain the DSH skill mirror (update drift, init tool, df-help) ([`ef33a8f`](https://github.com/jwitmann/opencode-dev-framework/commit/ef33a8f0d4b9b5334d08a5ce96f1bcf6bce353c3))
- model-invokable update + runtime tools on both harnesses ([`3031aa5`](https://github.com/jwitmann/opencode-dev-framework/commit/3031aa570806771418bb544df53965c30b1820ed))
- wire tool triggers into gate steer and init brief ([`e040193`](https://github.com/jwitmann/opencode-dev-framework/commit/e040193852d1e1457d2a2f4c613b7842bc2aefec))
- drift mention names dev_framework_update, model calls it unprompted (live-proven) ([`04819e6`](https://github.com/jwitmann/opencode-dev-framework/commit/04819e638ac1bc1a07a18b201d9435a6aea3ca7e))
- harness-neutral framework home (.dev-framework/) with legacy fallback (Phase 44) ([`e0c8ec8`](https://github.com/jwitmann/opencode-dev-framework/commit/e0c8ec8626db59a823d83e9c66ecf3ad50c967f6))
- dispatch pattern-guardian child on DSH gate block (plan 26.2) ([`2139e72`](https://github.com/jwitmann/opencode-dev-framework/commit/2139e725619cb9f5175c474466d137fba82ed299))
- multi-kind specialist dispatch on review-blocks + read-only reviewer preset (plan 26.3) ([`e5d3ff8`](https://github.com/jwitmann/opencode-dev-framework/commit/e5d3ff8e63edfb627f78f14d9f73c551f330708e))
- neutral-first specialist brief chain (no OpenCode home required on DSH) ([`ae11ca6`](https://github.com/jwitmann/opencode-dev-framework/commit/ae11ca6d5ba0a8662b7f49e6541b47c2f47e54d2))
- child-deny on gate tools + df init --dsh skill mirror (hardening) ([`8711a46`](https://github.com/jwitmann/opencode-dev-framework/commit/8711a469fbb0bacbd5630495dfc5e59e74383857))
- df install-dsh one-command DSH profile wiring (npm-first, preset auto-detect) ([`d8060a7`](https://github.com/jwitmann/opencode-dev-framework/commit/d8060a74f704e1f0f4fa4bd5163a08216535861d))
- dsh.bundle auto-layer + install-dsh bundle-aware preset upgrade ([`7fb765b`](https://github.com/jwitmann/opencode-dev-framework/commit/7fb765ba4b66b545ee50c8388c172084592917fe))
- enforce temporal review freshness, narrow placeholder check ([`01600b6`](https://github.com/jwitmann/opencode-dev-framework/commit/01600b6f32b862fc44580ca03a9fbec63b1e1111))
- add continuity probe with session log tail ([`dfe7eb7`](https://github.com/jwitmann/opencode-dev-framework/commit/dfe7eb7543416da8bcb99637494f76c446de3646))

### Fixes

- tracker refuses out-of-tree absolute paths ([`ea35ae0`](https://github.com/jwitmann/opencode-dev-framework/commit/ea35ae022ba678b728e752d4ce29a8eea77dc474))
- name omitted files in lint block tail (no false gate-coverage claim) ([`30196d3`](https://github.com/jwitmann/opencode-dev-framework/commit/30196d36866701c59674bb45a836ce1606fbd87c))
- battery findings (nullable status holder, deterministic runtime test) ([`ccae207`](https://github.com/jwitmann/opencode-dev-framework/commit/ccae207f210e956ba8b3b011a381bd49e47f9c2d))
- redirect phantoms (heredoc/quoted/2>&1) + inject-guard hardening ([`d74ec5a`](https://github.com/jwitmann/opencode-dev-framework/commit/d74ec5abda8d3e81979457657e4fbc0e61d56418))
- preserve service receiver on tool registration + review ([`5828ca3`](https://github.com/jwitmann/opencode-dev-framework/commit/5828ca343f196817d1543a0820ff1cf5a079bdb4))
- preserve agent receiver on followup handoff + review ([`ea3cf59`](https://github.com/jwitmann/opencode-dev-framework/commit/ea3cf5951b891ac24202510fb0ab8eb91c11967f))
- stamp host session-event ids on DSH messages (resume-shaping) ([`4728bdd`](https://github.com/jwitmann/opencode-dev-framework/commit/4728bdda3dee471ede7e3e56f369325124f7af37))
- pin bounded pre-terminal completion blocking ([`3f9d175`](https://github.com/jwitmann/opencode-dev-framework/commit/3f9d175df518265013d4b83e36372c8c638373f7))

### Documentation

- record live-fire proof (deny, block, same-turn steer all observed) ([`d0f8e3d`](https://github.com/jwitmann/opencode-dev-framework/commit/d0f8e3d585423bf2be8832d8034a09f2663f3d6b))
- DSH parity audit (full OpenCode surface mapped) + Phase 43 plan ([`02a6e7c`](https://github.com/jwitmann/opencode-dev-framework/commit/02a6e7c60efc43fd47acbb5456e003aecf96d836))
- pin child-guard mechanism to host pipeline source ([`a2e055e`](https://github.com/jwitmann/opencode-dev-framework/commit/a2e055e5927b10e2245c87152493be716aee2a7a))
- record live proof for status tool + child artifact deny ([`419aa27`](https://github.com/jwitmann/opencode-dev-framework/commit/419aa27ee17727717412a365c2e0a4378def697a))
- mark Phase 32 DONE (items complete since f735166) ([`a7a3390`](https://github.com/jwitmann/opencode-dev-framework/commit/a7a339075c6cf16571ac0fa3e57bfa20960e59d4))
- record TUI warn->ask live proof (proof 1 closed) ([`6999297`](https://github.com/jwitmann/opencode-dev-framework/commit/699929749d2c0b12552b934a66128c0ad914f178))
- record human-typed df-goal live proof (proof 3 closed) ([`ef91f8f`](https://github.com/jwitmann/opencode-dev-framework/commit/ef91f8f715ad20cfd2b22d2d9ebe53520273633a))
- note placeholder keyword trips review template check (tvmRSS observation) ([`30db588`](https://github.com/jwitmann/opencode-dev-framework/commit/30db58851d2965b0c00858105cd677cdb1debb6e))
- track message-id resume fix in checklist ([`6ed83f1`](https://github.com/jwitmann/opencode-dev-framework/commit/6ed83f1a5b342d1ecf968d961e6c213b7ccbee70))
- README reflects dual-harness reality (config name, DSH live proofs) ([`78ab8de`](https://github.com/jwitmann/opencode-dev-framework/commit/78ab8debe0212f128da0fe442958832b91afd186))
- restructure README for dual-harness (split quickstart, differences matrix) ([`ab99fb2`](https://github.com/jwitmann/opencode-dev-framework/commit/ab99fb2b148829e92047d26f53d843513fb63d36))
- scope delegation rule per harness (DSH inline is primary, not fallback) ([`2d98ac9`](https://github.com/jwitmann/opencode-dev-framework/commit/2d98ac9fd5ac3d1de2cd559a57245b42f88cc82d))
- scope Phase 26 (DSH specialist subagents via ctx.subagents) ([`ccdca42`](https://github.com/jwitmann/opencode-dev-framework/commit/ccdca42884073d3b1c583880507f1e06a4f5b18c))
- fix list style in plan 26 (MD004) ([`8061080`](https://github.com/jwitmann/opencode-dev-framework/commit/8061080cd54ae0d2732041cad03f0012e3a1ef72))
- correct plan 26 (plugin ships reviewer preset; spawn-only) ([`53d6844`](https://github.com/jwitmann/opencode-dev-framework/commit/53d68445403ac336260de6c751d96c1f5aaca202))
- record Phase 26 probe results (subagents loop green) ([`e9a77f2`](https://github.com/jwitmann/opencode-dev-framework/commit/e9a77f2e278c5c842fb77cabdfb7b51545009eb6))
- record Phase 26.3 live proof (multi-kind dispatch, gate PASS) ([`6cac4e9`](https://github.com/jwitmann/opencode-dev-framework/commit/6cac4e9d7713a65f179d3cb2d204af241e46138e))
- dsh.md + matrix reflect specialist dispatch (plan 26.4 docs half) ([`bc0d5d3`](https://github.com/jwitmann/opencode-dev-framework/commit/bc0d5d3f7c0922cbb92cf0948c0c3879b1b05709))
- record neutral-first brief chain in plan 26 ([`d3e6ee2`](https://github.com/jwitmann/opencode-dev-framework/commit/d3e6ee22161adce8b700cccc514a8b02e5d9ca3b))
- close Phase 26 with TUI preset live proof (session 78def5ff) ([`d3dd0a2`](https://github.com/jwitmann/opencode-dev-framework/commit/d3dd0a27a3520c448d0855fcaf41ef0eebe4f55e))
- record post-merge hardening in checklist ([`7946f01`](https://github.com/jwitmann/opencode-dev-framework/commit/7946f015214ffc4aab7ce09df1df1eb8913255f7))
- record df install-dsh in checklist ([`77c5540`](https://github.com/jwitmann/opencode-dev-framework/commit/77c554015be12f7be9216af384f972a2ba780641))
- refresh user docs for dispatch, bundle install, child-deny ([`80ad57a`](https://github.com/jwitmann/opencode-dev-framework/commit/80ad57a043d306f7edd82a8ccfed1d3b178c3953))
- rebalance README as dual-harness, mark where DSH enforces harder ([`e155ab1`](https://github.com/jwitmann/opencode-dev-framework/commit/e155ab13c05ee17a1aa9881ad295eb7a7344837f))
- make DSH quickstart and reference first-class ([`a24ca80`](https://github.com/jwitmann/opencode-dev-framework/commit/a24ca806e381f4e53c214393e4032602ca9d3039))
- split README limitations by harness ([`be6d71c`](https://github.com/jwitmann/opencode-dev-framework/commit/be6d71cd58c4a06ff09696a82dd866fe89e2af1f))
- defer OpenCode stopping-hook restoration ([`341a351`](https://github.com/jwitmann/opencode-dev-framework/commit/341a351843f21e325c63063708f304ee7a60b3d3))
- simplify README introduction ([`e223c02`](https://github.com/jwitmann/opencode-dev-framework/commit/e223c02bf5a47f232199658e83bfa867ac9dffb9))
- link DSH alongside OpenCode ([`086847e`](https://github.com/jwitmann/opencode-dev-framework/commit/086847eeff20379703f3ccc3e4bb8f10cd68cc44))
- spec DSH continuity probe, scope 61884 watchlist ([`876c717`](https://github.com/jwitmann/opencode-dev-framework/commit/876c7171f06f447c2d92b132cc2b39f50a92eb1f))
- final README accuracy pass, fix publishing checklist ([`c470958`](https://github.com/jwitmann/opencode-dev-framework/commit/c4709584abbc7543592b646b1706f6f80fee5e4e))
- move source build to local development section ([`64cb3f2`](https://github.com/jwitmann/opencode-dev-framework/commit/64cb3f263662a6ca6c1c1203ef000fe79c651af9))
- registry-first install wording for 1.10.0 release ([`4916411`](https://github.com/jwitmann/opencode-dev-framework/commit/491641197c417592dfb34acd693446d8befe64fb))

### Other

- extract shared hook flows to src/run-hooks.ts (plan 25 slice 1) ([`a21270a`](https://github.com/jwitmann/opencode-dev-framework/commit/a21270a82dcd9dcf76f4cce84da46bf7983fa09c))
- address peer-review findings on DSH slices 1-2 ([`2b553d2`](https://github.com/jwitmann/opencode-dev-framework/commit/2b553d2800043ef898df151860c4fefa335f9655))
- cover lint feedback cap and preflight-deny identity ([`1f4b044`](https://github.com/jwitmann/opencode-dev-framework/commit/1f4b04470711bb471440e346266cb620fc676b86))
- DSH odf-status to df-status for df-* convention ([`0f2b926`](https://github.com/jwitmann/opencode-dev-framework/commit/0f2b9262eeb2b7a2df8f7c702934b1472483579c))
- receiver-enforcing coverage for df-update followup handoff ([`bfa6834`](https://github.com/jwitmann/opencode-dev-framework/commit/bfa6834ded0064b18e33bd18d4e52fe5bb13d2e6))
- ignore local-only dirs (.operator, .dsh, .dev-framework) ([`816c57d`](https://github.com/jwitmann/opencode-dev-framework/commit/816c57d694d0c0258110c7c05e225ab0bd869ade))
- framework home and config are local-only, never tracked ([`920182c`](https://github.com/jwitmann/opencode-dev-framework/commit/920182c259ba4f6dc57b343260ff8ccfc589b37e))
- stop tracking legacy self-host config (local-only from here) ([`912f35a`](https://github.com/jwitmann/opencode-dev-framework/commit/912f35a01abcf9be132e40a07688a75c6d724999))
- DSH adapter line — neutral home, message ids, specialist dispatch (live-proven both harnesses) ([`de5b026`](https://github.com/jwitmann/opencode-dev-framework/commit/de5b026734dbe3c656f88876e2e02c317e990a8f))

## [v1.9.5] - 2026-11-16

### Documentation

- DSH migration assessment; docs-only cadence is lint ([`d3965d8`](https://github.com/jwitmann/opencode-dev-framework/commit/d3965d871aafce91ac7b2561b6fc3130ccc3acbc))
- relocate DSH migration assessment out of repo ([`a37aa27`](https://github.com/jwitmann/opencode-dev-framework/commit/a37aa27d497f2b7e5fa4ea85fd448a6e355d4467))

### Other

- single cached child walk, mkdir-once log writes, log level gate ([`0376839`](https://github.com/jwitmann/opencode-dev-framework/commit/037683901754c15baba53ddf7ad9f4e001a84ba4))

## [v1.9.4] - 2026-11-14

### Features

- log session chain depth on child-gated decisions (plan-24 tripwire) ([`f390caf`](https://github.com/jwitmann/opencode-dev-framework/commit/f390caf068b7bb8ab84fe24e1708235bd7711121))

### Documentation

- nested review receipts design (requester judges) ([`8efe95e`](https://github.com/jwitmann/opencode-dev-framework/commit/8efe95e7d9524d19c3e8ed4b19d1613bfdcc0691))
- harden nested-receipts design through three review passes ([`b39f37c`](https://github.com/jwitmann/opencode-dev-framework/commit/b39f37cc3d53ce3ddff311bea374987731957ec1))
- plan 24 deferred to subagent_depth raise, depth cap refused as core duty ([`3ddeb16`](https://github.com/jwitmann/opencode-dev-framework/commit/3ddeb16c68581fa919d75b1278344d6b4b53a8dd))
- drop adversarial bypass framing from plan 24 ([`37eb346`](https://github.com/jwitmann/opencode-dev-framework/commit/37eb3463727e8430a0a999989a289d75c694b8ce))
- pin core revision for subagent_depth claims in plan 24 ([`c4bf7da`](https://github.com/jwitmann/opencode-dev-framework/commit/c4bf7da1c9819afdf22ae5abd56f8e20d4ccd6a7))
- re-verify subagent_depth claims against resynced core ([`c957d3e`](https://github.com/jwitmann/opencode-dev-framework/commit/c957d3e94a900d63b67d1282c9f1eadc19359403))
- record plan-24 depth tripwire as checklist Phase 38 ([`55fc4c2`](https://github.com/jwitmann/opencode-dev-framework/commit/55fc4c2c26c25bed7d983eeaf6b2fe54fb55ea5b))
- correct tripwire entry to Phase 41, fix future dates ([`3184b03`](https://github.com/jwitmann/opencode-dev-framework/commit/3184b034b133c00b12518bb143e6aae6c60b50d5))

## [v1.9.3] - 2026-11-14

### Other

- retry temp-dir removal in lint-after cleanup (CI ENOTEMPTY flake) ([`331b65f`](https://github.com/jwitmann/opencode-dev-framework/commit/331b65f77ad4eebb4b37a067ae9cab22f2e6f0ab))

## [v1.9.2] - 2026-11-14

### Features

- silent no-op turns for /df-update and /df-init ([`0044eb1`](https://github.com/jwitmann/opencode-dev-framework/commit/0044eb154eb3702d1c48e9eb6699f0955bc80216))
- template drift state in /df-runtime snapshot ([`3da862e`](https://github.com/jwitmann/opencode-dev-framework/commit/3da862e7c47965cceb1787105b4f51382477fcf1))
- child sessions never touch the parent review artifact ([`4480483`](https://github.com/jwitmann/opencode-dev-framework/commit/4480483d699432fcd4e6c2303377ee98517aec0b))

### Fixes

- apply review findings on runtime template state ([`195aab3`](https://github.com/jwitmann/opencode-dev-framework/commit/195aab3d2ddfb2cf6a2949a8336d788105879e59))
- close reviewer-found bypasses in child artifact guard ([`aab03cd`](https://github.com/jwitmann/opencode-dev-framework/commit/aab03cd34188a803899c800fa72b91a8def71adf))

### Documentation

- correct predicate formula in plan 21 ([`32b6e7b`](https://github.com/jwitmann/opencode-dev-framework/commit/32b6e7bfe4008924e45c819df6ddbe067b3252cb))
- stale serve backend troubleshooting entry ([`2e57427`](https://github.com/jwitmann/opencode-dev-framework/commit/2e574276fd07218d545f9bae1a5230d6c093947f))

### Other

- use static mkdirSync import in new tolerance tests ([`85808cb`](https://github.com/jwitmann/opencode-dev-framework/commit/85808cb3a4b4da6c05b935403734239420f952ce))
- enforce import organization via biome check ([`47072f9`](https://github.com/jwitmann/opencode-dev-framework/commit/47072f9cf3343d9b4652fe98643a800a799f9ac3))

## [v1.9.1] - 2026-11-13

### Features

- startup template-drift mention once per session ([`c37c94a`](https://github.com/jwitmann/opencode-dev-framework/commit/c37c94ab3e15e1be1198805e03fa9cbfd2369318))

### Fixes

- specialists never write files; report text is the entire output ([`bf55dac`](https://github.com/jwitmann/opencode-dev-framework/commit/bf55dac904d66925d8103ce8602ef09ce8651830))

### Documentation

- track skill-line fix, startup mention, and this week's findings ([`863c629`](https://github.com/jwitmann/opencode-dev-framework/commit/863c629e14647e86f038f947921734d1015d0492))

## [v1.9.0] - 2026-11-13

### Features

- reuse fresh specialist reports instead of re-running the full cadence ([`61b9772`](https://github.com/jwitmann/opencode-dev-framework/commit/61b9772fe11bc3ebf46bfb1b664290b5d7edf880))
- /df-update brings deployed templates current with per-file approval ([`3587887`](https://github.com/jwitmann/opencode-dev-framework/commit/358788770a2a34563f945e68e0c2216fda338e47))

### Documentation

- configuration documents review freshness alongside substance ([`2eb1cb7`](https://github.com/jwitmann/opencode-dev-framework/commit/2eb1cb7f526a2969604ddd8c22ef724f5e32e634))
- record deferred npm update hint in 08-notes ([`067b373`](https://github.com/jwitmann/opencode-dev-framework/commit/067b37339fdaef915989e902a682ad53acf68234))
- README covers /df-update; checklist tracks phases 33-35 ([`59d9206`](https://github.com/jwitmann/opencode-dev-framework/commit/59d9206f29867b3760020d558c07f87d2cb71f02))

## [v1.8.0] - 2026-11-12

### Features

- gate fails substantive reviews that ignore the session's changed files ([`960bcf3`](https://github.com/jwitmann/opencode-dev-framework/commit/960bcf31c6459fc89d705ca2bd2a6861ce238681))

### Documentation

- readme readability (quickstart, commands table, limitations bullets) ([`c72790d`](https://github.com/jwitmann/opencode-dev-framework/commit/c72790d6e1a4e8d92775a3addc155c3caa23c0ef))

## [v1.7.0] - 2026-11-12

### Features

- /df-init server command for one-step per-project setup ([`83f98dd`](https://github.com/jwitmann/opencode-dev-framework/commit/83f98dd47caf55561bddd1a57d6cbfa381c443c5))

### Fixes

- stamp configMtime on df-init reload to avoid redundant reload ([`97042e5`](https://github.com/jwitmann/opencode-dev-framework/commit/97042e55e3415b33a3baa6d3562aa6083f7311f2))

### Documentation

- skill brief section covers all setup entry points ([`2cb7639`](https://github.com/jwitmann/opencode-dev-framework/commit/2cb7639aeed81765bd7d9fe698d528aa6067cb72))

## [v1.6.0] - 2026-11-12

### Features

- generated changelog, published twice (CHANGELOG + GitHub releases) ([`ba4637b`](https://github.com/jwitmann/opencode-dev-framework/commit/ba4637bdf900da3b108d0ee0cbe87202445d97fd))
- session duty roster injected beside constitution at session start ([`22d5bef`](https://github.com/jwitmann/opencode-dev-framework/commit/22d5bef064e9005a812b649f125c5653e39df217))
- config-weakening detection surfaces mid-session duty reduction at the gate ([`e007c38`](https://github.com/jwitmann/opencode-dev-framework/commit/e007c3899423c394d12722f051a27fdfed69598c))
- review substance floor blocks checkbox peer-reviews at the gate ([`1bea171`](https://github.com/jwitmann/opencode-dev-framework/commit/1bea171cda125bf1d98d8df1de00adbe766fa0fb))
- default user-level log file so the loud record exists unconfigured ([`ddd4b83`](https://github.com/jwitmann/opencode-dev-framework/commit/ddd4b832e89542e4d5d6341b7e1edfbbeeef383b))

### Fixes

- drop duplicated dialog title from runtime status body ([`cb600bb`](https://github.com/jwitmann/opencode-dev-framework/commit/cb600bbc803af55b8c3a39a69b0b4e40ea2874fa))
- strip duplicated headings at all TUI dialog call sites ([`a744437`](https://github.com/jwitmann/opencode-dev-framework/commit/a7444372292e890fa592897d6e9fde1026576ee4))
- changelog backfill writes newest-first ([`805b639`](https://github.com/jwitmann/opencode-dev-framework/commit/805b6395b90a02142be753d4e57194ad033f2038))
- address peer-review findings on default log file ([`7306764`](https://github.com/jwitmann/opencode-dev-framework/commit/73067641c631f079fdecd602f8002235fcf77ccb))

### Documentation

- restart brief reflects plan-complete state and ghost semantics ([`38608f8`](https://github.com/jwitmann/opencode-dev-framework/commit/38608f8420a2f096bb3ad40295500c1127633e5f))
- upstream watchlist (stopping, settled-continuity, background, ralph) ([`2042847`](https://github.com/jwitmann/opencode-dev-framework/commit/2042847f89ea27def0f43914e93d028da8def0c6))
- limitations point at V2 stopping issue #60461; ralph verdict closed ([`6ad0161`](https://github.com/jwitmann/opencode-dev-framework/commit/6ad0161347460509bf6536b3e56b381eab695963))
- upstream watchlist adds interrupt-cancel synthetic scope opt-in ([`0c82b9e`](https://github.com/jwitmann/opencode-dev-framework/commit/0c82b9e3fefb8cba8387eac352807e042dd3c407))
- drop shell-edit attribution (§4) as low-value ([`4bf94ab`](https://github.com/jwitmann/opencode-dev-framework/commit/4bf94abe2a619a42969b70ce8feef43f6045aeb9))
- drop PATH sanitization half of §5, keep audit ([`f50d3f0`](https://github.com/jwitmann/opencode-dev-framework/commit/f50d3f0c84d9b935bce74eb747c0f40139fd74fd))
- record §6 verdict-visibility audit findings ([`4c9b7ae`](https://github.com/jwitmann/opencode-dev-framework/commit/4c9b7aef316e659d4bbe88f386fd1d12fa365280))
- close out plan 17, decline §§5-6 on dogfood evidence ([`d8b5300`](https://github.com/jwitmann/opencode-dev-framework/commit/d8b530088aab20b9bc9f5ff61390a2e166227685))
- cover review substance, weakening verdict, and duty roster in user docs ([`b7e9fa3`](https://github.com/jwitmann/opencode-dev-framework/commit/b7e9fa3ab369de7425e2b9e3d72303fd034c750f))

### Other

- self-host standard profile with peer-review enforcement ([`1720c4d`](https://github.com/jwitmann/opencode-dev-framework/commit/1720c4d577414b899eaa5b92f8037ffd5d277a89))

## [v1.5.0] - 2026-11-03

### Fixes

- skip lint for files deleted mid-session instead of failing the gate ([`0656efa`](https://github.com/jwitmann/opencode-dev-framework/commit/0656efa446c15505fb96590f9b1cded4d5f9b524))
- ghosts filtered at path-consuming legs, deletions still gate (simplify) ([`f1ecba6`](https://github.com/jwitmann/opencode-dev-framework/commit/f1ecba6b5dd4fe8b91072a21073416cc852d2321))
- re-probe existence on lint failure, excuse TOCTOU ghosts ([`c78273f`](https://github.com/jwitmann/opencode-dev-framework/commit/c78273f4a827a9fdb2f73762382f404648908f3f))
- excuse ghost races in file-substitution gate steps ([`d4fd712`](https://github.com/jwitmann/opencode-dev-framework/commit/d4fd712dd5b754e24d92ae853442d8192f84621f))

### Documentation

- troubleshooting covers deleted-file gate semantics ([`068ecae`](https://github.com/jwitmann/opencode-dev-framework/commit/068ecaee30f0027be97ad723d9b42f095f425f88))

### Other

- single toAbsolutePath helper for ghost path resolution ([`3f8585f`](https://github.com/jwitmann/opencode-dev-framework/commit/3f8585fcfe213541e438bc3054cd68960d8360e8))

## [v1.4.0] - 2026-11-02

### Documentation

- README quickstart offers fast/wizard/thorough paths (v1.3.0) ([`4bf8b47`](https://github.com/jwitmann/opencode-dev-framework/commit/4bf8b4779a75fe1218f24d65c39ea2c4340cfbfb))
- review pass before v1.4.0 — wizard in commands/architecture, installer module row ([`db3f927`](https://github.com/jwitmann/opencode-dev-framework/commit/db3f927fde0bf205b8ef05aa8f0a0dd13952a278))

## [v1.3.0] - 2026-11-02

### Features

- agentic init — trial-run, shared validator, project-config skill (Phase 31, plan 15) ([`d6241b3`](https://github.com/jwitmann/opencode-dev-framework/commit/d6241b3a454be5382a836ac5b2fef40b74a9fb76))
- agent-led init wizard — brief, handoff, interaction budget (Phase 32, plan 16) ([`f735166`](https://github.com/jwitmann/opencode-dev-framework/commit/f7351661b8066807072b0a93c6dbca5b509c7ec5))

### Documentation

- ASCII flow in README, mermaid moved to enforcement.md ([`fbc6925`](https://github.com/jwitmann/opencode-dev-framework/commit/fbc6925b6641d46e5f150fb91d6bb6e6f37b98d3))
- host capability matrix + design-assumes-both sentence ([`750ab9e`](https://github.com/jwitmann/opencode-dev-framework/commit/750ab9e0ed4820242329b8ffffbc24157a12a281))
- correct host matrix — Claude Code has /goal, differentiator is proof ([`1ea73b4`](https://github.com/jwitmann/opencode-dev-framework/commit/1ea73b4ade409460be5c325082e640acf8582e74))
- state the adversarial premise — prose is interpretation surface ([`561650a`](https://github.com/jwitmann/opencode-dev-framework/commit/561650a366b56f3af445092f210e3a9436882b29))
- README states the problem up front — assertion vs evidence ([`e0521e0`](https://github.com/jwitmann/opencode-dev-framework/commit/e0521e06a94e094884aacac565b9989f0294e2c6))
- watch in-memory skills for df-init simplification ([`aef281c`](https://github.com/jwitmann/opencode-dev-framework/commit/aef281c552a4fa53bebd343befdb4015719a1fa6))
- security gate on in-memory skill watch entry ([`2ca6a2e`](https://github.com/jwitmann/opencode-dev-framework/commit/2ca6a2ece3c23259e8da56cfc73c7dd3de1a9fb0))
- plan 15 + Phase 31 for agentic init ([`70868ee`](https://github.com/jwitmann/opencode-dev-framework/commit/70868eeab3b3b009ed9ccd5c5876d6d423ecd596))
- project-config skill names per-ecosystem build files ([`fadf98c`](https://github.com/jwitmann/opencode-dev-framework/commit/fadf98ca55e9d7fafecaf0d25715d85e82449ca4))
- project-config skill covers CMake, Bazel, Meson, SCons, Ninja ([`ac4450c`](https://github.com/jwitmann/opencode-dev-framework/commit/ac4450cb2d7c350cab760d5a89b062e3f2b91104))
- mark stale release checkboxes superseded by release.sh ([`0e0da7e`](https://github.com/jwitmann/opencode-dev-framework/commit/0e0da7ec7d7acb9212ba4550641259ed9b6870c9))
- Effect tripwire gains ecosystem-consolidation trigger ([`fd21406`](https://github.com/jwitmann/opencode-dev-framework/commit/fd21406d1d88f495ce7f48f4dfc7e522120a61bf))
- bot Effect example as direction-of-travel datum ([`7e8f151`](https://github.com/jwitmann/opencode-dev-framework/commit/7e8f1513660ba72f4a6aeead05b7d0618abcf205))
- Effect tripwire names effect-first landing as the skew signal ([`164101b`](https://github.com/jwitmann/opencode-dev-framework/commit/164101b5a9199f68b717bc8a2caa7c703aeee510))

## [v1.2.0] - 2026-11-01

### Features

- no-progress early stand-down (Phase 30, plan 14) ([`ddb33e2`](https://github.com/jwitmann/opencode-dev-framework/commit/ddb33e2f1a4e050f27bc8b509d2f6a4983d6f22c))

### Documentation

- README graph shows agent loop as primary, /df-goal as optional entry ([`b672a5c`](https://github.com/jwitmann/opencode-dev-framework/commit/b672a5cc32c0f903c8a5c37ac8f21a8dbeea120c))
- audience-split reorg, quickstart-first README ([`eb74556`](https://github.com/jwitmann/opencode-dev-framework/commit/eb74556539e23324f3f122d3e607049a06edb9bb))
- Phase 2 guides, examples, anti-rot pin ([`00106b8`](https://github.com/jwitmann/opencode-dev-framework/commit/00106b8f7fefcb836583d063c1c27b42d2a54d78))
- Phase 2 transcripts, session links ([`43cc57e`](https://github.com/jwitmann/opencode-dev-framework/commit/43cc57e045ae4e5c137b4d79409e368b45349f1b))
- record Phase 2 live-run receipts in 08-notes ([`338adc6`](https://github.com/jwitmann/opencode-dev-framework/commit/338adc6f3d2d7a061acd876842c811035e007ac6))
- troubleshooting entry for red-tree diagnosis without fixes ([`ebb9aec`](https://github.com/jwitmann/opencode-dev-framework/commit/ebb9aecb7a1c775d3a125471606968d54f616785))
- README limitations note the proposed upstream pre-stop veto ([`74c9a1a`](https://github.com/jwitmann/opencode-dev-framework/commit/74c9a1adb78a7f7c423b197b051a3a1a50b00528))
- README commands as a quick-reference table ([`4c4c2f8`](https://github.com/jwitmann/opencode-dev-framework/commit/4c4c2f844c1d99162c02b051078ecc961f007bd7))
- README graph shows user prompt as entry, goal as wrapper ([`b001425`](https://github.com/jwitmann/opencode-dev-framework/commit/b001425ee754f55492894b1c8ccd68ecce2bf6d6))
- README graph entry covers plain prompt or /df-goal ([`32b349e`](https://github.com/jwitmann/opencode-dev-framework/commit/32b349ef9f543efbc095f91ae0d490678e294838))
- plan 14 + Phase 30 for no-progress early stand-down ([`57d95c2`](https://github.com/jwitmann/opencode-dev-framework/commit/57d95c25f8e9c26046e0dc4743522338a8c75c79))
- early stand-down reflected in README, commands, verified-goals ([`88e8a52`](https://github.com/jwitmann/opencode-dev-framework/commit/88e8a52789380607b1b1df9464a81c016400bf18))

## [v1.1.0] - 2026-10-30

### Features

- teach plan-under-df-goal execution in bundled delegation rule ([`68b3973`](https://github.com/jwitmann/opencode-dev-framework/commit/68b39732e4d2bb687c14940edb2d92050ac039c3))

### Documentation

- recommend running plans under df-goal in README ([`a3c55c5`](https://github.com/jwitmann/opencode-dev-framework/commit/a3c55c50797ead6592657aab108b9257f5211b05))
- mention acceptance commands in README What-it-does gate bullet ([`cc9ae1f`](https://github.com/jwitmann/opencode-dev-framework/commit/cc9ae1f55076323d54fd2945c4be56b5272a61b0))
- correct enforcement-layers table (execute.before is load-bearing) ([`18b6028`](https://github.com/jwitmann/opencode-dev-framework/commit/18b60283280db0539bd1731538619213fa2f27c4))
- give df-goal lede presence and its own What-it-does bullet ([`8faa321`](https://github.com/jwitmann/opencode-dev-framework/commit/8faa3216750cfc14c8fcbceddb14f7ee1a1c7d34))
- add enforcement flow diagram to README What-it-does ([`d061cdc`](https://github.com/jwitmann/opencode-dev-framework/commit/d061cdc8cd62ead6b3187f8bb9e33e511328a0bc))
- show gate.acceptance and rules-append form in README config example ([`323b024`](https://github.com/jwitmann/opencode-dev-framework/commit/323b024e0ecd571a7a60966e4f4713b6b76d466e))

### Other

- cache matchers, parallelize gate, skip redundant suites ([`77d84bc`](https://github.com/jwitmann/opencode-dev-framework/commit/77d84bca0f8d47729c2c38bcf97dfef094dbb5fd))
- address peer-review findings on perf pass ([`ecb20a9`](https://github.com/jwitmann/opencode-dev-framework/commit/ecb20a91b9d178495387a0aeddf137a0ee622a05))
- retrospective Phase 2 pass findings (stale-drop, session.command, docs) ([`0b9ac76`](https://github.com/jwitmann/opencode-dev-framework/commit/0b9ac76d544b7a2d5bbb9754c8346228a4e7ad1a))
- retrospective Phase 1A+1B pass findings (schema, docs, style) ([`e2e0567`](https://github.com/jwitmann/opencode-dev-framework/commit/e2e0567bbadbc4218a9fc6418b00444b1277a846))

## [v1.0.0] - 2026-10-30

Initial stable release line.
