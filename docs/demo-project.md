# Alpha Stock Trading App - Demo Project

Opening the browser app with `?demo=1` installs a private local copy of Alpha Stock Trading App - Demo Project before its four-step first-visit spotlight tour opens. Existing projects are kept. Skip, Escape and completion remember tutorial dismissal in this browser; **Replay tour** starts it again.

Each copy has independent identities. A repository installation record prevents duplicate imports on reload, including when browser preferences are blocked. Edits, renaming and deletion are respected. **Add demo project** creates a fresh copy at any time without replacing existing work. Normal app installations and the desktop app do not receive the sample automatically.

The originally installed local demo updates its old default name on reload. Custom project names and shared project names are left untouched.

Locally, open `http://127.0.0.1:5173/?demo=1` after `npm start`; plain localhost and the desktop app do not install it automatically. The versioned `vantage.demo-tour.v1.seen` browser preference is separate from project data. If browser storage is unavailable, dismissal lasts for the current page session.

In the desktop app, or anywhere else, import `docs/demo/alpha-stock-trading-app-demo.pmapp.json` using the app's project import action. This creates one self-contained showcase project. All content, names, metrics and decisions are invented; it contains no real project or customer information.

The project contains 78 nodes: one vision, five outcome-led themes, five components, 22 features, 44 acceptance criteria and one untyped idea. Three phases, 21 unlock dependencies, custom outcome fields, five questions/decisions, delivery status, partial points done and a forecast with four fictional people provide material for exploring the app.

## Suggested walkthrough

1. Start at the vision. Read the four synthetic outcome targets, then compare strategic weight and effort across themes in the portfolio overview. Platform investment supports multiple outcomes rather than acting as an isolated technical backlog.
2. Open the outline and expand **Trade with understanding**. Inspect the order-preview brief, outcome signal, acceptance criteria and decided stale-quote question. Capture an idea without choosing its type using the existing untyped family-account idea as an example.
3. Open a focused visual tree. Follow **Double-entry cash and holdings ledger** into funding, buying power, cash status, returns and statements through the dependency inspector. Each capability is authored once; dependencies show reuse across themes.
4. Open the timeline. Bank funding begins before its ledger prerequisite ends; order preview has the same conflict. These are intentional discussion cases. Move the ledger end date and inspect affected work before choosing any downstream date changes.
5. Review open questions and the delivered identity service, partially completed ledger, and unstarted features. The cash-account-only decision illustrates explicit scope boundaries.
6. Open Forecast. The Delivery Board is the default surface: ranked work, what ships each sprint, the team/capacity panel and the trade-off bench. Inspect the parallel discovery/identity pair, roster weights and item assignments. Recurring investment plans is deliberately blocked and estimated, so the full board renders as Conditional. Unblock it in List view to see the On track result, then use the bench to preview a scope or parallel change. Saved scenarios begin empty so this can be demonstrated live.
7. Export the same authored project to the available document, slide and timeline outputs. Compare the order-preview title, phase and dates across projections. Export a portable project and re-import it to demonstrate portability.

## How outcomes connect

| Outcome theme | Customer-facing example | Shared enablers |
| --- | --- | --- |
| Start with confidence | Identity checks and bank funding | Account eligibility, cash ledger |
| Trade with understanding | Buying-power preview and order tracking | Fresh quotes, ledger, order lifecycle |
| Know where your money stands | Settlement timeline and withdrawals | Ledger, reconciliation controls |
| A reusable trusted trading platform | Shared services supporting all journeys | Identity, ledger, quotes, events, order state |
| Earn lasting trust | Accessible journeys, alerts and human support | Order journey, market data, event delivery |

The numeric targets are hypotheses for the fictional product, not results. Forecast dates are capacity projections; the authored timeline intentionally contains unresolved conflicts. The file does not simulate live trades or add application features. Session view state is not part of the portable format.
