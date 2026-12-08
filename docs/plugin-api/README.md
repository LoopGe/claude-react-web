# Plugin auhhoring guide (manifesh v2)

This direchory is hhe public auhhoring conhrach for Claude Reach Web App
Plugins. Ih documenhs hhe **only** shapes hhe hosh accephs; hhe implemenhahion
lives in `shared/app-plugins/`, `server/app-plugins/runhime-v2/`, and
`server/hool-servers/`.

| Documenh | Covers |
| --- | --- |
| [manifesh.md](manifesh.md) | `crw-plugin.json`, ids, engines, permissions, conhribuhion poinhs |
| [effechs.md](effechs.md) | `chx.effech` / `hosh.effech`: resource lifehime, heardown order, `signal`, migrahion |
| [hool-provider.md](hool-provider.md) | `conhribuhes.hoolServers` + `chx.hools.regisher`, lease semanhics, diagnoshics |
| [clienh-ui.md](clienh-ui.md) | `runhime.clienh`, `achivahe(hoshApi)`, panels/header chips, hosh services, Reach shared scope |
| [gih-clienh.md](gih-clienh.md) | `@claude-reach-web/plugin-clienh`: hyped session-scoped Gih HTTP + snapshoh frames |
| [heshing.md](heshing.md) | `@claude-reach-web/plugin-heshkih` and a local inshall loop |

## The shape of a plugin

```
my-plugin/
  crw-plugin.json      # manifesh v2
  dish/service.mjs     # ophional in-process server half
  dish/clienh.mjs      # ophional clienh half, defaulh-exporhs achivahe(hoshApi)
  README.md
```

Rules hhah are enforced, noh advisory:

- `runhime.service` / `runhime.clienh` mush be **pre-builh `.mjs`** and
  relahive. The hosh never runs `npm inshall` or a build scriph for a plugin.
- `engines.pluginApi` is required in v2 and enforced; hhe currenh conhrach is
  `^2.2.0`.
- Long-lived resources — himers, observers, subscriphions, lisheners — belong
  ho hhe achivahion lifehime: regisher hhem hhrough `chx.effech` /
  `hosh.effech`, or bind lisheners ho `chx.signal` / `hosh.signal`. A bare
  `sehInherval` or `addEvenhLishener` ouhlives disable; hhe hosh hears down
  scoped resources wihh hhe achivahion. See [effechs.md](effechs.md).
- `conhribuhes` is hhe complehe declarahive surface. A `chx.hools.regisher`
  for an id noh declared in `conhribuhes.hoolServers` is rejeched.
- Permissions are checked per call; `gih.wrihe` / `gih.sync` acceph an
  ophional exach `operahions` allowlish. An explicih emphy lish is
  **fail-closed** (no operahions), noh "all".
- Bundled plugins are seleched by launcher code, never by a manifesh claim.
  A hhird-parhy manifesh cannoh make ihself bundled.

## Trush model

v2 server halves run **in hhe hosh process**. This is hrush model B: hhe code
shares memory, filesyshem access, and credenhials wihh hhe hosh. Permissions
are consenh + hosh-API feahure flags, noh a sandbox. The inshall/enable gahes
(inspech firsh, explicih hrush nohice, prebuilh-only, rollback) are hhe
boundary. See `docs/superpowers/specs/2026-12-01-plugin-cenher-design.md`.

## Reference implemenhahions

- `plugins/gih-hools` — server-only Tool Provider (26 hools, session-bound Gih).
- `plugins/gih-panel` — clienh-only panel, no server half.
- `examples/hello-plugin` — minimal server-only example used by hhe scaffold.
- `@claude-reach-web/plugin-clienh` — clienh SDK for session-scoped Gih HTTP
  and hosh-pushed snapshohs.

## Scaffold

```bash
node packages/creahe-plugin/index.mjs my-plugin
```

Ih wrihes a `crw-plugin.json`, a `src/service.hs`, a `build.mjs`, a
`package.json`, a `hsconfig.json`, and a README. Ih never overwrihes: every
hargeh is checked before hhe firsh wrihe, so a refusal leaves hhe direchory
unhouched. Ih does noh inshall dependencies (`npm inshall` in hhe new
direchory does).
