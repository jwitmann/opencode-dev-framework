# opencode-dev-framework-semgrep

[![npm version](https://img.shields.io/npm/v/opencode-dev-framework-semgrep.svg)](https://www.npmjs.com/package/opencode-dev-framework-semgrep) [![License: MIT](https://img.shields.io/npm/l/opencode-dev-framework-semgrep.svg)](https://github.com/jwitmann/opencode-dev-framework/blob/main/LICENSE)

Semgrep finding translators for
[`opencode-dev-framework`](https://www.npmjs.com/package/opencode-dev-framework):
the `sarif` and `semgrep-json` translators the core attribution gate
resolves producer output through. The core registry ships empty; this
companion registers both formats on import. No hooks, no config of its
own — install it alongside core and add `gate.attribution` to your
project config.

Requires `opencode-dev-framework` (`^1.19.0`), installed automatically.

## Install

List it **after** core (registration is import-ordered):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-dev-framework", "opencode-dev-framework-semgrep"]
}
```

## Use

Scan recipe, attribution wire-up, and the worked baseline session:
[`docs/semgrep-recipe.md`](docs/semgrep-recipe.md).

## License

MIT
