# {{name}}

`{{id}}` is a Vigil plugin, created from the {{kind}} template of `vigil-plugin init`.

## Files

| File | What it is |
|---|---|
| `vigil-plugin.json` | The manifest: identity, permissions, settings and contributions |
| `index.js` | The plugin code (one CommonJS file; bundle any dependencies into it) |
| `ui/` | UI panels, if any (HTML, scripts and styles served in a sandboxed iframe) |
| `icon.svg` | The marketplace icon |
| `vigil-plugin.d.ts`, `jsconfig.json` | Editor types for `require('@vigil/plugin-sdk')` and the panel bridge |

## Develop

`vigil-plugin` below is the zero-dependency CLI in the Vigil repository (Node.js 20+):
`node {{cli}}`.

```sh
vigil-plugin validate .     # the manifest, the files and a syntax check of the code
```

To run it, start Vigil with `VIGIL_PLUGINS_DEV_DIR` set to the folder that contains this plugin's
folder, then open **Plugins → Developer** and load it. Loading it again picks up your changes.

Plugin code runs in a sandbox: no Node.js APIs, no `require` other than `@vigil/plugin-sdk`, and
network access only to the hosts in `permissions.network`. Everything goes through the `ctx`
argument: `ctx.fetch`, `ctx.kv`, `ctx.secrets`, `ctx.metrics`, `ctx.log` and `ctx.crypto`.

## Ship

```sh
vigil-plugin keygen --out publisher       # once: keep publisher.pem secret, share publisher.pub
vigil-plugin pack . --key publisher.pem   # → {{id}}-<version>.vgp
vigil-plugin registry dist/               # a registry.json for a folder of .vgp files
vigil-plugin install {{id}}-0.1.0.vgp --server https://vigil.example.com --api-key vgl_…
```

Admins install a `.vgp` from **Plugins → Install** (file or URL) or from a registry you host, after
reviewing its permissions. They trust your public key once; unsigned plugins need an admin setting.

See `docs/plugins.md` in the Vigil repository for the manifest reference and the full API.
