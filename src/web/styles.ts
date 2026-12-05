export const siteStyles = `
:root {
  --font-body: "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
  color-scheme: light;
  --ink: #242329;
  --muted: #56545e;
  --page: #f4f4f5;
  --surface: #fff;
  --subtle: #ececef;
  --line: #d1d0d6;
  --control: #85828b;
  --brand: #302b31;
  --accent: #8c4031;
  --active: #f7e9e3;
  --focus: #8c4031;
  --danger: #9c2829;
  --danger-border: #a4625a;
  --shadow: #302b3126;
  --tag-ink: #5a555e;
  --tag-surface: #f0eff1;
  --compiler-ink: #803b2f;
  --compiler-surface: #f4e3dc;
  --runtime-ink: #285c54;
  --runtime-surface: #e1f0ec;
  --hardware-ink: #715419;
  --hardware-surface: #f6edda;
  --distributed-ink: #4e4952;
  --distributed-surface: #eeeef0;
  --models-ink: #534f57;
  --models-surface: #eeeef0;
  --radius: 5px;
  --shell: 1190px;
  --gutter: clamp(14px, 4vw, 30px);
}
::selection { background: #ebcdc1; color: var(--ink); }

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { overflow-x: clip; }
html:has(.listing-page) { scrollbar-gutter: stable; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.62 var(--font-body); }
main, .site-nav { max-width: calc(var(--shell) + var(--gutter) * 2); margin-inline: auto; padding-inline: var(--gutter); }
.listing-page { --shell: 1220px; }
main { padding-block: 24px 44px; }
.masthead { background: var(--surface); border-bottom: 1px solid var(--line); }
.site-nav { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 6px 8px; min-height: 62px; padding-block-start: 6px; }
.site-brand {
  display: inline-flex; align-items: center; gap: 10px; align-self: center; margin-inline-end: auto;
  color: var(--brand); font-family: Bahnschrift, var(--font-body); font-size: 24px; font-weight: 700; letter-spacing: -.025em;
}
.site-mark { position: relative; flex: none; width: 25px; height: 24px; color: var(--accent); }
.site-mark::before, .site-mark::after { content: ""; position: absolute; width: 16px; height: 16px; border: 1.5px solid currentColor; border-radius: 4px; }
.site-mark::before { inset: 2px auto auto 2px; }
.site-mark::after { inset: auto 1px 2px auto; background: currentColor; }
.site-nav a {
  position: relative; inset-block-end: -1px; display: inline-flex; min-height: 44px;
  justify-content: center; align-items: center; padding-inline: 16px;
  border-radius: var(--radius) var(--radius) 0 0; color: var(--muted); text-decoration: none;
  font-size: 15px; font-weight: 650; white-space: nowrap;
}
.site-nav a:hover { color: var(--accent); background: var(--active); }
.site-nav a[aria-current="page"] { color: var(--surface); background: var(--accent); }
.site-nav a:focus-visible { outline-offset: -1px; }
.site-nav a[aria-current="page"]:focus-visible { outline-color: var(--surface); outline-offset: -4px; }
.visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
a { color: var(--accent); text-underline-offset: .19em; overflow-wrap: anywhere; }
a:hover { text-decoration-thickness: .12em; }
:is(a, button, input, select, textarea, summary):focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
h1, h2, h3 { line-height: 1.4; }
h1, h2 { text-wrap: balance; }
h1 { min-width: 0; margin: 0 0 12px; font-size: 29px; overflow-wrap: break-word; }
h2 { margin: 0 0 8px; font-size: 19px; }
h3 { margin: 0; font-size: 17px; }
p { margin-block: 4px; }
.muted { color: var(--muted); }
.status { color: var(--danger); margin: 8px 0; }
.status:empty, [role="status"]:empty { display: none; }
label { display: grid; gap: 4px; min-width: 0; }
input, select, textarea, button, summary { font: inherit; }
input:not([type="checkbox"]), select, textarea {
  min-width: 0; max-width: 100%; min-height: 38px; padding: 8px 8px;
  border: 1px solid var(--control); border-radius: var(--radius); color: inherit; background: var(--surface);
}
input[type="checkbox"] { width: 17px; height: 17px; margin: 0; accent-color: var(--accent); }
button {
  min-height: 36px; padding: 4px 12px; border: 1px solid var(--accent); border-radius: var(--radius);
  color: var(--surface); background: var(--accent); cursor: pointer; font-size: 14px;
}
button.secondary { color: var(--accent); background: var(--surface); border-color: var(--control); }
button:not(:disabled):hover { filter: brightness(.92); }
button.secondary:not(:disabled):hover { background: var(--active); filter: none; }
button:not(:disabled):active { background: var(--brand); color: var(--surface); }
button:disabled, button.secondary:disabled { color: var(--muted); background: var(--subtle); border-color: var(--line); cursor: not-allowed; }
.secondary.danger { color: var(--danger); border-color: var(--danger-border); }
summary { cursor: pointer; color: var(--accent); }
.card { margin: 12px 0; padding: 16px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
.inline-form { display: flex; gap: 8px 12px; flex-wrap: wrap; align-items: center; }

.edition-date { margin-inline-start: auto; color: var(--muted); font-size: 13px; font-weight: 400; font-variant-numeric: tabular-nums; }
.edition-date time { margin-inline-start: 4px; font-weight: 550; }
.listing-layout { --sidebar-inset: 16px; display: grid; gap: 16px 24px; align-items: start; }
.filter-sidebar, .listing-column { min-width: 0; }
.filters, .settings-tabs { border: 1px solid var(--line); border-radius: 10px; background: var(--surface); font-size: 14px; }
.filter-primary {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(115px, .55fr); align-items: end;
  gap: 12px 14px; padding: 14px var(--sidebar-inset) 12px;
}
.filter-primary > label { color: var(--muted); font-size: 13px; font-weight: 650; }
.filter-primary :is(input, select) { width: 100%; min-height: 40px; padding-inline: 10px; color: var(--ink); font-size: 14px; font-weight: 400; }
.filter-actions { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.filter-actions :is(button, a) { display: grid; place-items: center; min-height: 38px; padding: 4px 8px; font-size: 14px; font-weight: 650; white-space: nowrap; }
.filter-actions a { color: var(--accent); text-decoration: none; border: 1px solid #e0c4ba; border-radius: var(--radius); background: var(--active); }
.filter-actions a:hover { background: #f1dcd3; border-color: #cb9d8d; }
.filter-checkbox { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.settings-layout { --settings-control-width: 176px; }
.settings-sidebar { display: grid; gap: 12px; min-width: 0; }
.settings-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; padding: 12px var(--sidebar-inset); }
.settings-tabs a { display: grid; place-items: center; min-height: 44px; padding: 6px 12px; border-radius: var(--radius); color: var(--ink); text-align: center; text-decoration: none; }
.settings-tabs a:hover { background: var(--subtle); }
.settings-tabs a[aria-current="page"] { background: var(--active); color: var(--accent); font-weight: 650; }
.settings-help { align-self: center; margin: 0; color: var(--muted); font-size: 14px; }
.settings-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap; min-height: 40px; margin-bottom: 12px; }
.settings-section-head h2 { margin: 0; }
.settings-switch { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); width: var(--settings-control-width); gap: 2px; padding: 3px; border: 1px solid var(--line); background: var(--surface); border-radius: var(--radius); }
.settings-switch a { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 5px 2px; color: var(--muted); text-decoration: none; font-size: 14px; white-space: nowrap; border-radius: var(--radius); }
.settings-switch a:hover, .settings-switch a[aria-current="page"] { background: var(--active); color: var(--accent); }
.settings-switch a[aria-current="page"] { font-weight: 650; }
.settings-switch span { background: var(--subtle); border-radius: 1em; min-width: 1.55em; padding-inline: 4px; text-align: center; font-size: 12px; font-variant-numeric: tabular-nums; }
.settings-create { margin-bottom: 16px; }
.settings-create > summary { width: fit-content; padding: 6px 12px; border-radius: var(--radius); color: var(--surface); background: var(--accent); font-size: 14px; font-weight: 650; }
.settings-create > summary:hover { filter: brightness(.92); }
.settings-create[open] > form { margin-top: 8px; padding-top: 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
.settings-tools { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 8px 14px; margin-bottom: 14px; }
.settings-search { display: flex; align-items: center; gap: 8px; min-width: 0; max-inline-size: 620px; }
.settings-search input { flex: 1 1 0; height: 40px; padding-block: 6px; }
.settings-search button { flex: none; min-height: 40px; white-space: nowrap; }
.settings-search a { flex: none; font-size: 13px; }
.settings-tools .settings-create { margin: 0; }
.settings-tools .settings-create > summary { display: grid; place-items: center; list-style: none; width: var(--settings-control-width); min-height: 40px; padding-block: 8px; }
.settings-tools .settings-create > summary::-webkit-details-marker { display: none; }
@media (min-width: 761px) {
  .settings-tools > :first-child { grid-area: 1 / 1; z-index: 1; }
  .settings-tools .settings-create {
    grid-area: 1 / 1 / span 2 / -1;
    display: grid;
    grid-template: subgrid / subgrid;
  }
  .settings-tools .settings-create > summary { grid-area: 1 / 2; align-self: start; }
  .settings-tools .settings-create::details-content { grid-area: 2 / 1 / auto / -1; }
  .settings-tools .settings-create:not([open])::details-content { display: none; }
  .settings-tools .settings-create[open] > form { margin-top: 0; }
  .settings-tools:not(:has(.settings-create[open])) { row-gap: 0; }
}
@media (max-width: 760px) {
  .settings-tools { grid-template-columns: minmax(0, 1fr); justify-items: stretch; }
}
.settings-list { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
.settings-list > * + * { border-top: 1px solid var(--line); }
.settings-row > summary { padding: 12px 16px; color: var(--ink); }
.settings-row > summary:hover { background: var(--active); }
.settings-state { float: right; margin-inline-start: 8px; font-size: .8rem; }
.settings-row small { color: var(--muted); display: block; padding-inline-start: 18px; overflow-wrap: anywhere; }
.settings-form { display: grid; gap: 10px; padding: 12px 16px; }
.settings-fields { display: grid; gap: 8px 12px; }
.settings-form textarea { width: 100%; resize: vertical; }
.settings-form .paper-terms {
  line-height: 1.4; block-size: calc(2lh + 2px); padding-block: 0; overflow-y: auto;
  scrollbar-width: thin; scrollbar-color: transparent transparent;
}
.settings-form .paper-terms:is(:hover, :focus) { scrollbar-color: #a28a81 transparent; }
@media (forced-colors: active) {
  .settings-form .paper-terms, .settings-form .paper-terms:is(:hover, :focus) { scrollbar-color: auto; }
  .site-nav a[aria-current="page"] { color: LinkText; text-decoration: underline; }
}
.settings-form .watch-identity { padding-block: 6px; min-height: 40px; }
.settings-form .watch-identity:focus { min-height: 5.2em; }
.settings-save { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; }
.settings-save button:last-child { margin-inline-start: auto; }
.settings-candidate { padding: 14px 16px; overflow-wrap: anywhere; }
.candidate-identities { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 6px 0 8px; padding: 0; list-style: none; color: var(--muted); font-size: 13px; }
.settings-candidate-actions, .settings-candidate-actions form { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.settings-candidate-actions { justify-content: space-between; font-size: 14px; }
.settings-empty { color: var(--muted); padding-block: 10px; }
@media (min-width: 620px) { .settings-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (min-width: 860px) {
  .settings-sidebar { position: sticky; top: 16px; }
  .settings-tabs { grid-template-columns: minmax(0, 1fr); }
  .settings-tabs a { justify-items: start; text-align: start; }
}
.paper-filter { padding-inline: 8px; min-height: 40px; white-space: nowrap; }
.filter-more { border-top: 1px solid var(--line); }
.filter-more > summary { padding: 8px 16px; min-height: 38px; color: var(--muted); font-size: 13px; font-weight: 620; }
.filter-more > summary:hover { color: var(--accent); }
.filter-more:not([open]) > .filter-grid { display: none; }
.filter-grid {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px 12px;
  padding: 4px 12px 12px; align-items: end;
}
.filter-grid > label > :is(input, select), .filter-grid .topic-control { width: 100%; min-width: 0; }
.tag-filter { min-width: 0; background: var(--subtle); margin: 0 12px 12px; padding: 8px 10px; border-radius: var(--radius); }
.tag-filter .filter-checkbox { min-height: 28px; }
.tag-filter h2 { margin: 0 0 3px; font-size: 13px; }
.topic-control { position: relative; min-width: 0; display: grid; gap: 4px; }
.topic-caption { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.topic-clear, .topic-clear:not(:disabled):hover { min-height: auto; padding: 0 2px; border: 0; color: var(--accent); background: transparent; text-decoration: underline; }
.topic-control > details > summary {
  display: flex; gap: 8px; align-items: center; min-height: 38px; padding: 8px 8px;
  border: 1px solid var(--control); border-radius: var(--radius); color: var(--ink); background: var(--surface);
}
.topic-control > details > summary::-webkit-details-marker, .label-add summary::-webkit-details-marker { display: none; }
.topic-control > details > summary span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.topic-control > details > summary::after { content: ""; flex: none; width: 7px; height: 7px; margin: -4px 4px 0 0;
  border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); }
.topic-panel {
  position: absolute; top: calc(100% + 5px); inset-inline-start: 0; z-index: 10;
  width: min(320px, calc(100dvi - 2 * var(--gutter))); padding: 8px; border: 1px solid var(--control);
  border-radius: var(--radius); background: var(--surface); box-shadow: 0 6px 18px var(--shadow);
}
.topic-panel > input { width: 100%; min-width: 0; }
.topic-options, .picker-options { display: grid; gap: 2px; margin-top: 6px; max-height: min(320px, 42dvh); overflow-y: auto; padding: 3px; }
.topic-tree { display: grid; gap: 2px; list-style: none; margin: 0; padding: 0; }
.topic-tree .topic-tree { margin-inline-start: 12px; padding-inline-start: 8px; border-inline-start: 1px solid var(--line); }
.topic-row { display: grid; grid-template-columns: 28px minmax(0, 1fr); align-items: stretch; }
.topic-row .topic-toggle { grid-column: 1; display: grid; place-items: center; min-height: 34px; padding: 0; border-color: transparent; color: var(--muted); }
.topic-toggle::before { content: ""; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
.topic-toggle[aria-expanded="true"]::before { transform: rotate(45deg); }
.topic-options .picker-choice, .picker-options .picker-choice { width: 100%; text-align: start; border-color: transparent; min-height: 34px; overflow-wrap: anywhere; }
.topic-row .picker-choice { grid-column: 2; padding-inline: 7px; }
.picker-choice[aria-pressed="true"] { background: var(--active); font-weight: 650; }
.picker-empty { margin: 6px 3px 2px; }

.agent-search { margin-bottom: 12px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.agent-search > summary {
  display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; list-style: none;
  padding: 9px 14px; font-weight: 700; color: var(--accent);
}
.agent-search > summary::-webkit-details-marker { display: none; }
.agent-search > summary::before { content: ""; flex: none; border-block: 4px solid transparent; border-inline-start: 6px solid currentColor; }
.agent-search[open] > summary::before { transform: rotate(90deg); }
.agent-search > summary:hover { background: var(--active); border-radius: 8px; }
.agent-search-body { padding: 4px 14px 12px; }
.agent-search-body form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.agent-search-status { margin-block: 8px 0; color: var(--muted); font-size: 14px; }
.agent-search-body ol { margin: 10px 0 0; padding-inline-start: 1.6em; }
.agent-search-body ol:empty { display: none; }
.agent-search-body li + li { margin-top: 8px; }
.agent-search-body li a { font-weight: 650; }
.agent-search-body li p { margin: 0; color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.list-batch { position: relative; margin: 0 0 10px; min-width: 0; }
.list-batch:has(> .actions[hidden]):has(> .status:empty) { margin: 0; }
.list-batch .status { margin: 3px 0 0; font-size: 13px; }
.history-pagination { display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 8px 12px; margin: 16px 0; }
.history-pagination a { display: inline-flex; align-items: center; min-height: 38px; padding: 4px 14px; border: 1px solid var(--control); border-radius: var(--radius); background: var(--surface); text-decoration: none; }
.history-pagination a:hover { background: var(--active); }
.history-pagination a[aria-disabled="true"], .history-pagination p { color: var(--muted); font-size: 14px; }
.history-pagination p:empty { position: absolute; }
.list-scope { color: var(--muted); font-size: 12px; font-weight: 400; }
.actions {
  display: flex; gap: 8px 12px; align-items: center; flex-wrap: wrap;
  font-size: 13px;
}
.actions label { display: flex; align-items: center; gap: 8px; }
.actions input { width: 155px; min-height: 34px; }
.feed-list { display: grid; gap: 12px; }
.feed-entry {
  min-width: 0; margin: 0; padding: 18px 24px 16px 14px;
  border-radius: 10px; scroll-margin-top: 12px;
}
.feed-entry:target { background: var(--active); }
.cardTitle { display: flex; align-items: flex-start; gap: 4px; }
.entry-select { display: grid; place-items: center; width: 36px; min-height: 36px; flex: none; cursor: pointer; }
.feed-heading { min-width: 0; flex: 1; }
.feed-entry > :not(.cardTitle) { margin-inline-start: 40px; }
.feed-entry.read-only-entry > :not(.cardTitle) { margin-inline-start: 0; }
.public-list-context { margin-block: 0 12px; text-align: end; }
.feed-title-row { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 2px 16px; }
.feed-title-actions { display: flex; align-items: center; flex: none; gap: 10px; }
.feed-entry h2 { flex: 1 1 24rem; margin: 6px 0 2px; font-size: clamp(1.18rem, 1.5vw, 1.42rem); line-height: 1.35; text-wrap: pretty; overflow-wrap: anywhere; }
.feed-detail, .feed-title-row [data-single-review] { font-size: 13px; white-space: nowrap; }
.feed-detail { padding-block: 4px; }
.feed-title-row [data-single-review] { min-height: 32px; padding-inline: 8px; }
.feed-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 12px; font-weight: 650; }
.category-badge, .kind-badge { border-radius: 4px; padding: 0 8px; color: var(--tag-ink); background: var(--tag-surface); }
.category-badge[data-domain="compiler"] { background: var(--compiler-surface); color: var(--compiler-ink); }
.category-badge[data-domain="runtime"] { background: var(--runtime-surface); color: var(--runtime-ink); }
.category-badge[data-domain="models"] { background: var(--models-surface); color: var(--models-ink); }
.category-badge[data-domain="hardware"] { background: var(--hardware-surface); color: var(--hardware-ink); }
.category-badge[data-domain="distributed"] { background: var(--distributed-surface); color: var(--distributed-ink); }
.feed-meta, .feed-credits, .feed-sources { font-size: 13px; }
.feed-meta { font-variant-numeric: tabular-nums; }
.feed-meta { display: flex; flex-wrap: wrap; gap: 0 8px; margin-block: 4px; }
.feed-credits { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-block: 10px 12px; color: var(--muted); }
.feed-credits div, .feed-sources { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.feed-credits dt, .feed-sources strong { flex: none; color: var(--ink); font-weight: 650; }
.feed-credits dd { margin: 0; overflow-wrap: anywhere; }
.paper-credits { display: grid; gap: 4px; max-inline-size: 75ch; color: var(--muted); line-height: 1.55; }
.feed-credits.paper-credits { max-inline-size: none; }
.paper-credits > div { display: grid; grid-template-columns: 3em minmax(0, 1fr); gap: 8px; align-items: baseline; }
.paper-credits dt, .paper-byline dt { color: var(--ink); font-weight: 650; }
.paper-credits dd, .paper-byline dd { margin: 0; overflow-wrap: anywhere; }
.detail-credits { margin: 0 0 8px; font-size: 14px; }
.feed-text { text-wrap: pretty; overflow-wrap: anywhere; }
.feed-work { min-width: 0; }
.feed-text p { margin: 8px 0; white-space: pre-line; overflow-wrap: anywhere; }
.feed-text h3 { margin: 8px 0 0; font-size: 15px; }
.feed-background { margin: 14px 0 0; padding: 10px 14px; border-radius: 7px; background: var(--subtle); color: var(--muted); font-size: 14px; }
.feed-background h3 { margin: 0; color: var(--ink); }
.feed-background p { margin-block: 4px; }
.feed-background + .feed-work { margin-top: 16px; }
.feed-work > :first-child { margin-block-start: 0; }
.feed-footer { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 14px; margin-top: 10px; }
.feed-footer .entry-labels { margin: 0 0 0 auto; }
.feed-footer .label-picker, .batch-label-add .label-picker { inset-inline: auto 0; }
.feed-sources ul { display: flex; flex-wrap: wrap; gap: 4px 12px; list-style: none; margin: 0; padding: 0; min-width: 0; }
.entry-labels, .applied-labels { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.entry-labels { position: relative; margin-block: 4px 0; }
.entry-labels .chip { min-height: 30px; padding: 4px 8px; border-radius: 999px; }
.label-text { color: var(--accent); background: var(--surface); border: 1px solid var(--control); font-size: 13px; overflow-wrap: anywhere; }
a.label-text { text-decoration: none; }
a.label-text:hover { background: var(--active); text-decoration: underline; }
.archive-label-group { display: inline-flex; align-items: stretch; min-width: 0; }
.entry-labels .archive-label-group a { border-start-end-radius: 0; border-end-end-radius: 0; }
.entry-labels .archive-label-group button { border-inline-start: 0; border-start-start-radius: 0; border-end-start-radius: 0; }
.label-add summary { min-height: 32px; padding: 4px 4px 4px 0; font-size: 13px; list-style: none; }
.label-picker {
  position: absolute; z-index: 5; top: calc(100% + 4px); inset-inline-start: 0; display: grid;
  gap: 12px; width: min(310px, 78vw); padding: 12px;
  border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface);
  box-shadow: 0 6px 18px var(--shadow);
}
.batch-label-add summary { color: var(--accent); }
.label-picker > .label-picker-input { display: grid; gap: 4px; font-size: 13px; font-weight: 650; }
.label-picker input[name="newLabels"] { width: 100%; min-width: 0; font-size: 14px; font-weight: 400; }
.label-picker fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.label-picker legend { margin: 0 0 4px; padding: 0; font-size: 13px; font-weight: 650; }
.label-checklist { display: grid; gap: 2px; max-height: 160px; overflow: auto; }
.label-checklist label { display: flex; align-items: center; gap: 8px; min-height: 30px; padding: 4px; cursor: pointer; font-size: 14px; }
.label-checklist label:hover, .label-checklist label:has(:checked) { background: var(--active); border-radius: var(--radius); }
.label-checklist input[type="checkbox"] { width: 16px; height: 16px; min-height: 0; flex: none; margin: 0; }
.label-checklist span { overflow-wrap: anywhere; }
.label-picker [data-empty-labels] { margin: 0; font-size: 13px; }
.label-picker > button { justify-self: end; }
.entry-labels [role="status"] { flex-basis: 100%; color: var(--danger); font-size: 14px; }

.detail-page { --shell: 1110px; --paper-action-width: 7.25rem; }
.page-title { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px 20px; align-items: start; margin-bottom: 8px; }
.page-title h1 { margin: 0; overflow-wrap: anywhere; text-wrap: wrap; }
.archive-actions { margin: 0; }
.page-title > .archive-actions { justify-content: flex-end; padding-top: 2px; }
.archive-actions .status { max-width: 13em; font-size: 14px; overflow-wrap: anywhere; }
.detail-page > .muted { font-size: 14px; }
.revision { padding: 0; }
.revision-header, .revision-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.revision-header { justify-content: space-between; padding: 10px 16px; border-bottom: 1px solid var(--line); }
.revision-meta h2 { margin: 0; font-size: 14px; }
.revision-meta [data-editor-version] { margin: 0; font-size: 13px; }
.revision-layout { display: grid; align-items: start; }
.previous-revisions { margin-block: 12px; }
.entry-section h4 { margin: 14px 0 5px; font-size: 15px; }
.revision-content { min-width: 0; padding: 16px clamp(14px, 2.6vw, 28px) 8px; }
.reading-overview { display: flex; flex-wrap: wrap; align-items: baseline; gap: 5px 18px;
  justify-content: space-between; margin-bottom: 14px; padding: 12px 14px; background: var(--active); border-radius: var(--radius); }
.reading-overview div { flex: 1 1 25ch; }
.reading-overview strong { color: var(--accent); font-size: 13px; }
.reading-overview p { max-width: 70ch; margin: 2px 0 0; font-weight: 570; }
.reading-overview a { flex: none; font-size: 13px; font-weight: 650; }
.paper-takeaway {
  margin: 0 -10px 6px; padding: 11px 10px 13px;
  background: color-mix(in srgb, var(--active) 72%, var(--surface));
  border-radius: var(--radius);
}
.paper-takeaway .section-heading { flex-wrap: wrap; }
.paper-takeaway h3 { color: var(--accent); }
.paper-takeaway p { margin: 6px 0 0; font-weight: 570; overflow-wrap: anywhere; }
.paper-takeaway a { font-size: 14px; text-underline-offset: 3px; }
.paper-takeaway + .entry-section { border-top: 0; }
.paper-attribution {
  margin-block: 8px 12px; padding: 9px 12px;
  font-size: 14px; background: var(--subtle); border-radius: var(--radius);
}
.paper-attribution > :is(.detail-credits, .paper-byline, p) { margin: 0; }
.paper-attribution > * + * { margin-block-start: 6px; }
.paper-meta, .paper-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.paper-meta > :is(p, .entry-labels) { margin: 0; }
.paper-meta > p, .paper-actions > a { font-size: 14px; }
.paper-actions { margin-inline-start: auto; justify-content: flex-end; }
.paper-actions > a, .detail-page:has(> .paper-meta) .page-title > .archive-actions > button {
  inline-size: var(--paper-action-width); min-block-size: 36px;
}
.paper-actions > a {
  display: inline-flex; align-items: center; justify-content: center; padding: 4px 12px;
  border: 1px solid var(--accent); border-radius: var(--radius); color: var(--surface); background: var(--accent); text-decoration: none;
}
.paper-actions > a:hover { filter: brightness(.92); }
.paper-meta + .revision { margin-top: 10px; }
.entry-outline { min-width: 0; padding: 12px 12px 8px; border-bottom: 1px solid var(--line); font-size: 14px; }
.entry-outline details + details { margin-top: 5px; }
.entry-outline summary { padding: 4px 7px; color: var(--ink); font-size: 13px; font-weight: 680; }
.entry-outline ul { margin: 3px 0 5px 16px; padding: 0 0 0 6px; list-style: none; border-inline-start: 1px solid var(--line); }
.entry-outline a { display: block; padding: 4px 7px; color: var(--muted); text-decoration: none; border-radius: var(--radius); }
.entry-outline a:hover, .entry-outline a[aria-current="location"] { color: var(--accent); background: var(--active); }
.entry-outline a[aria-current="location"] { font-weight: 650; }
.entry-section { padding-block: 13px; border-top: 1px solid var(--line); }
.entry-section h3[id] { scroll-margin-top: 12px; }
.entry-section h3:target { color: var(--accent); }
:is(.paper-abstract, .paper-resources) h3:target { color: inherit; }
.section-heading, .drawer-heading { display: flex; justify-content: space-between; align-items: center; gap: 8px 12px; }
.section-menu { position: relative; flex: none; }
.section-menu summary { display: grid; place-items: center; list-style: none;
  width: 36px; min-height: 32px; border: 1px solid transparent; border-radius: var(--radius); color: var(--muted); }
.section-menu summary::-webkit-details-marker { display: none; }
.section-menu summary::before { content: ""; width: 3px; height: 3px; border-radius: 50%;
  background: currentColor; box-shadow: -5px 0 currentColor, 5px 0 currentColor; }
.section-menu[open] summary, .section-menu summary:hover { border-color: var(--line); color: var(--accent); background: var(--subtle); }
.section-options { position: absolute; z-index: 5; inset-inline-end: 0; top: calc(100% + 4px);
  display: grid; width: max-content; min-width: 112px; background: var(--surface); padding: 4px;
  border: 1px solid var(--line); border-radius: var(--radius); box-shadow: 0 6px 18px var(--shadow); }
.section-options button.secondary { min-height: 32px; text-align: start; border-color: transparent; color: var(--ink); }
.section-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.section-actions button, .drawer-heading button { min-height: 34px; font-size: 13px; }
.section-text, .entry-section > p { max-width: 75ch; }
.paper-revision :is(.section-text, .entry-section > p, .detail-credits, .paper-byline) { max-inline-size: none; }
.section-text p, .entry-section > p, .comment p, .comment blockquote { white-space: pre-line; overflow-wrap: anywhere; }
.section-text p, .entry-section > p { margin: 8px 0; }
.section-text p + p { margin-top: 12px; }
.abstract-pair { margin-block: 12px; }
.abstract-pair + .abstract-pair { margin-block-start: 20px; }
.abstract-pair p { margin: 0; overflow-wrap: anywhere; }
.abstract-pair p[lang="zh-CN"] { margin-block-start: 5px; color: var(--muted); }
.section-text .katex-display, .feed-text .katex-display { overflow-x: auto; padding-block: 4px; white-space: normal; }
.paper-byline { max-inline-size: 75ch; margin: 0 0 16px; font-size: 14px; }
.paper-byline dl { display: grid; gap: 8px; margin-block: 8px; }
.paper-byline dl > div { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 8px; }
.paper-byline dt { overflow-wrap: anywhere; }
.paper-index, .zotero-card { margin-top: 8px; font-size: 14px; }
.zotero-card button { margin-top: 8px; }
.section-editor, .comments form { display: grid; gap: 8px; margin: 8px 0; }
.section-editor textarea, .comments textarea { width: 100%; resize: vertical; }
.section-editor .math-hint { margin: 0; font-size: 13px; }
.comments form button { justify-self: start; }
.comment-drawer:not([hidden]) {
  position: fixed; inset: 12px 12px auto auto; z-index: 20; display: flex; flex-direction: column;
  width: min(340px, calc(100dvi - 24px)); max-height: calc(100dvh - 24px); padding: 12px;
  overflow: auto; background: var(--surface); border: 1px solid var(--control); border-radius: var(--radius);
}
.comment-list { min-height: 1.5em; overflow: auto; }
.comment { border-inline-start: 2px solid var(--control); padding: 8px 8px; margin: 8px 0; }
.comment time { font-size: 13px; color: var(--muted); }
.comment blockquote { margin: .35em 0; padding-inline-start: 8px; border-inline-start: 2px solid var(--line); }
@media (min-width: 860px) {
  main { padding-top: 32px; }
  .listing-page main { padding-top: 28px; }
  .listing-layout { grid-template-columns: clamp(215px, 20vw, 246px) minmax(0, 1fr); }
  .filter-sidebar {
    position: sticky; inset-block-start: var(--sidebar-inset); z-index: 2;
    max-block-size: calc(100dvh - 2 * var(--sidebar-inset)); overflow-y: auto;
  }
  .filter-sidebar .topic-panel {
    position: static; width: auto; margin-block-start: 5px; box-shadow: none;
  }
  .filter-primary { grid-template-columns: minmax(0, 1fr); }
  .filter-grid { grid-template-columns: minmax(0, 1fr); }
  .listing-tools { margin-top: 0; }
  .revision-layout.has-outline { grid-template-columns: 180px minmax(0, 1fr); }
  .entry-outline { position: sticky; top: 16px; padding: 10px 8px 12px; border-bottom: 0; }
  .has-outline .revision-content { border-inline-start: 1px solid var(--line); }
}
@media (min-width: 960px) {
  .detail-page:has(.comment-drawer:not([hidden])) { margin-inline-end: max(352px, calc((100% - var(--shell) - var(--gutter) * 2) / 2)); }
}
@media (max-width: 959px) {
  .comment-drawer:not([hidden]) { inset: auto 8px 8px; width: min(560px, calc(100% - 16px)); margin-inline: auto; max-height: 66dvh; }
}
@media (max-width: 680px) {
  main { padding-top: 16px; }
  .site-nav { gap: 0 4px; }
  .site-nav a { padding-inline: 8px; font-size: 14px; }
  h1 { font-size: 25px; }
  .filter-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding-inline: 8px; }
  .filter-grid > .topic-control:nth-child(even) .topic-panel { inset-inline: auto 0; }
  .listing-layout { --sidebar-inset: 12px; }
  .filter-primary { gap: 10px; }
  .paper-filter { padding-inline: 4px; gap: 4px; }
  .filter-more > summary { padding-inline: 12px; }
  .actions input { width: 96px; }
  .feed-entry { padding: 12px; }
  .feed-entry > :not(.cardTitle) { margin-inline-start: 0; }
  .entry-select { width: 44px; min-height: 44px; }
  .feed-entry h2 { font-size: 17px; }
  .feed-title-actions { gap: 6px; }
  .feed-detail { display: inline-flex; align-items: center; min-width: 44px; min-height: 44px; }
  .page-title { column-gap: 8px; }
  .page-title > .archive-actions { max-width: 9em; gap: 4px; }
  .detail-page:has(> .paper-meta) .page-title { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .detail-page:has(> .paper-meta) .page-title > .archive-actions { max-width: none; gap: 6px 12px; }
  .feed-text { font-size: 15px; }
  .section-heading { flex-wrap: wrap; }
  .section-actions button, .drawer-heading button { min-height: 40px; }
}
@media (max-width: 480px) {
  .site-brand { flex-basis: 100%; margin-bottom: 6px; }
  .site-nav a { flex: 1; padding-inline: 4px; }
  .filter-primary { grid-template-columns: minmax(0, 1fr) minmax(92px, .45fr); }
}
`;

export const listingTransitionStyles = `
@view-transition { navigation: auto; }
.masthead { view-transition-name: listing-masthead; }
::view-transition { pointer-events: none; }
::view-transition-group(root) { animation-duration: 140ms; }
::view-transition-old(root), ::view-transition-new(root) { animation-timing-function: ease-out; }
::view-transition-group(listing-masthead), ::view-transition-new(listing-masthead) { animation: none; }
::view-transition-old(listing-masthead) { display: none; }
`;
