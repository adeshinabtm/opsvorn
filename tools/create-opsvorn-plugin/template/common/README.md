# {{name}}

`{{id}}` is an Opsvorn plugin, created from the {{kind}} template of `opsvorn-plugin init`.

## Files

| File | What it is |
|---|---|
| `opsvorn-plugin.json` | The manifest: identity, permissions, settings and contributions |
| `index.js` | The plugin code (one CommonJS file; bundle any dependencies into it) |
| `ui/` | UI panels, if any (HTML, scripts and styles served in a sandboxed iframe) |
| `icon.svg` | The marketplace icon |
| `opsvorn-plugin.d.ts`, `jsconfig.json` | Editor types for `require('@opsvorn/plugin-sdk')` and the panel bridge |

## Develop

`opsvorn-plugin` below is the command-line tool that created this folder (Node.js 20 or later):
`node {{cli}}`.

```sh
opsvorn-plugin validate .     # the manifest, the files and a syntax check of the code
```

To try it, pack and install it as described under **Ship**. After a change, pack and install it
again: installing the same version replaces the plugin.

Plugin code runs in a sandbox: no Node.js APIs, no `require` other than `@opsvorn/plugin-sdk`, and
network access only to the hosts in `permissions.network`. Everything goes through the `ctx`
argument: `ctx.fetch`, `ctx.kv`, `ctx.secrets`, `ctx.metrics`, `ctx.log` and `ctx.crypto`.

## Ship

```sh
opsvorn-plugin keygen --out publisher       # once: keep publisher.pem secret, share publisher.pub
opsvorn-plugin pack . --key publisher.pem   # → {{id}}-<version>.vgp
opsvorn-plugin registry dist/               # a registry.json for a folder of .vgp files
opsvorn-plugin install {{id}}-0.1.0.vgp --trust-key --server https://opsvorn.example.com --api-key vgl_…
```

Admins install a `.vgp` from **Plugins → Install** (file or URL) or from a registry you host, after
reviewing its permissions. They trust your public key once; unsigned plugins need an admin setting.

**Plugins → Developer** in Opsvorn has an example of the full API; `opsvorn-plugin.d.ts` describes every
call and `opsvorn-plugin.json` lists the permissions it needs.
