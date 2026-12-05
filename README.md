# Vantage PM

A local-first product planning app. Maintain one vision tree and work with it through an outline, visual tree, fixed-horizon Gantt chart, capacity forecasts, hand-planned delivery sprints, and Word or PowerPoint exports.

This public repository contains the app, its local runtimes, tests, and documentation. The marketing website and landing-page code are maintained separately and are excluded here.

## Run locally

Use Node.js **24.18.0** and npm **11.16.0**. No account or hosted service is required.

```sh
npm ci --ignore-scripts
npm start
```

Open **http://127.0.0.1:5173** in Chrome or Edge. On Windows, you can also double-click `start-web.bat`. Initial dependency installation needs access to npm or your workplace's package mirror; using the local app does not require deploying anything.

Projects stay in that browser's local SQLite storage. Use the same browser and address each time, and export backups before clearing site data.

## Collaborate without a server

1. Choose **Share for editing** and send the `.vantage-share.json` file through your workplace's approved channel.
2. Your teammate imports it as a standalone project with **Keep linked for future file exchanges** enabled, makes edits, and shares their version back.
3. Import their file and choose **Merge into existing project**. Review additions, edits, moves, deletions, and conflicts before approving.

You can also import an independent project as a new branch, or create a separate standalone copy. **Use incoming**, **Keep mine**, and **Decide later** control what is applied. Repeated imports do not duplicate accepted changes, and **Recover previous merge** restores a saved recovery point, including after a restart.

Files contain the whole shared project and its recorded checkpoints. Nothing synchronizes automatically. See the [local collaboration guide](docs/local-collaboration.md) for conflict handling, recovery, and the 30 MB / 32-checkpoint limits.

## Plan delivery by hand

**Forecast** opens on the Delivery Board. Drag work from the Backlog into sprint columns, set each sprint's capacity, and let blockers and dependencies hold work until it can start. Only work you drag in is scheduled; delivered work is listed separately from the Backlog.

Use **List view** for the detailed forecast math, people and assignments, scenarios, and trade-off analysis. The Board/List choice is remembered per browser, and `?forecastView=board` or `?forecastView=list` overrides it for a specific link.

The **Gantt** view uses calendar-aligned 12-week, six-month, and four-quarter horizons that scroll for longer plans. **Fit** remains a whole-project overview, and the timeline legend explains dependency and schedule-conflict lines.

## Choose how to run

| Option | Guide |
|---|---|
| Browser on your computer | [Run in a browser](docs/run-in-browser.md) |
| Windows desktop from source | [Run the desktop app](docs/run-desktop-from-source.md) |
| Local browser app in Docker | [Run locally with Docker](docs/run-locally-with-docker.md) |
| Features and controls | [User guide](docs/USER-GUIDE.md) |

The Windows desktop app uses local Rust SQLite storage and requires the Tauri build prerequisites. After installing them, run `npm run tauri:dev`. Browser and desktop exchange the same portable project and collaboration files.

## Development

Open Vantage in the browser with `?demo=1` (for example `http://127.0.0.1:5173/?demo=1` after `npm start`) to load the fictional [Alpha Stock Trading App demo project](docs/demo-project.md) with a short guided tour. It explores weighted outcomes, shared platform capabilities, dependencies, forecast trade-offs, and a hand-planned delivery board. Use **Add demo project** for another independent copy, or import `docs/demo/alpha-stock-trading-app-demo.pmapp.json` manually (this also works in the desktop app).

```sh
npm run dev
npm run check:app-only
npm run typecheck
npm run test:unit
npm run test:native
npm run test:e2e
npm run build
```

Source: `src/domain` contains rules, `src/application` use cases, `src/adapters` UI and persistence, `src/contracts` file and command formats, `src-tauri` the desktop shell, and `crates/pmapp-core` the shared Rust runtime. `spikes/phase-0-durability` contains persistence infrastructure still used by the app and tests. Default app builds use local storage and file exchange; network collaboration is disabled.

`check:app-only` runs in CI and rejects marketing/landing-page files. App icons and the in-app Vantage mark are part of the app and remain included. Internal planning, agent tooling, personal project exports, and generated test evidence are excluded from the public distribution.

## Status and backups

Active development; this source is not a certified release. Keep backups of important projects. **Export project** writes a portable `.pmapp.json` file; **Import** can create a separate project or review a merge. Use **Share for editing** when you want to retain the history needed for continued collaboration. Internal storage identifiers retain the original `pmapp` name for compatibility.

## License

[MIT](LICENSE). Original copyright attribution is retained.

### Portable Windows package

Run `npm run package:portable` on the build machine, then share `release/vantage-pm-portable-windows-x64.zip`. Recipients extract it and double-click `start_vantage.bat`; no npm or Rust installation is needed. The included portable Node executable must be permitted by company policy. See [portable Windows instructions](docs/portable-windows.md).

After packaging, you can also double-click `start_vantage.bat` in the repository root to run the generated app locally. Re-run `npm run package:portable` after changing app source.
