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
html:has(.listing-page, .agent-launch) { scrollbar-gutter: stable; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.62 var(--font-body); }
main, .site-nav { max-width: calc(var(--shell) + var(--gutter) * 2); margin-inline: auto; padding-inline: var(--gutter); }
.listing-page { --shell: 1220px; }
main { padding-block: 24px 44px; }
.reader-footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid var(--line); text-align: end; font-size: 14px; }
.reader-footer a { text-decoration: none; }
.reader-footer a:hover { color: var(--ink); }
.traffic-dashboard { max-inline-size: 940px; }
.traffic-meta, .traffic-empty { color: var(--muted); font-size: 14px; }
.traffic-totals { display: flex; gap: 32px; margin: 16px 0 24px; }
.traffic-totals dt { color: var(--muted); font-size: 14px; }
.traffic-totals dd { margin: 0; color: var(--accent); font-size: 28px; font-weight: 700; font-variant-numeric: tabular-nums; }
.traffic-sections { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
.traffic-sections section { padding: 16px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
.traffic-sections h2 { margin: 0 0 12px; }
.traffic-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.traffic-table :is(th, td) { padding: 7px 0; text-align: end; border-bottom: 1px solid var(--line); }
.traffic-table th:first-child { text-align: start; }
.traffic-table tbody th { font-weight: 450; }
.traffic-table tr:last-child :is(th, td) { border-bottom: 0; }
.traffic-ranking { margin: 0; padding-inline-start: 1.45em; }
.traffic-ranking li { padding: 8px 0; border-bottom: 1px solid var(--line); }
.traffic-ranking li:last-child { border-bottom: 0; }
.traffic-ranking li span { margin-inline-start: 8px; font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 690px) { .traffic-sections { grid-template-columns: minmax(0, 1fr); } }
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
.manual-archive-card { max-width: 720px; padding: clamp(16px, 3vw, 28px); }
.manual-archive-form { display: grid; gap: 14px; }
.manual-archive-form textarea { width: 100%; resize: vertical; }
.manual-archive-form details > label, .manual-archive-retry > form { margin-top: 10px; }
.manual-archive-retry, .manual-archive-sources { margin-block: 14px; }
.manual-archive-warnings { margin: 12px 0; padding: 10px 12px 10px 32px; border-radius: var(--radius); background: var(--subtle); }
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
.filter-toggle, .selected-filters { display: none; }
.filter-primary :is(input, select) { width: 100%; min-height: 40px; padding-inline: 10px; color: var(--ink); font-size: 14px; font-weight: 400; }
.filter-actions { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.filter-actions :is(button, a) { display: grid; place-items: center; min-height: 38px; padding: 4px 8px; font-size: 14px; font-weight: 650; white-space: nowrap; }
.filter-actions a { color: var(--accent); text-decoration: none; border: 1px solid #e0c4ba; border-radius: var(--radius); background: var(--active); }
.filter-actions a:hover { background: #f1dcd3; border-color: #cb9d8d; }
.filter-checkbox { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.settings-layout { --settings-control-width: 176px; }
.settings-sidebar { display: grid; gap: 12px; min-width: 0; }
.settings-tabs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; padding: 12px var(--sidebar-inset); }
.settings-tabs a { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; padding: 6px 12px; border-radius: var(--radius); color: var(--ink); white-space: nowrap; text-decoration: none; }
.settings-tabs svg { flex: 0 0 auto; inline-size: 1em; block-size: 1em; color: var(--muted); }
.settings-tabs a:hover { background: var(--subtle); }
.settings-tabs a[aria-current="page"] { background: var(--active); color: var(--accent); font-weight: 650; }
.settings-tabs a[aria-current="page"] svg { color: inherit; }
@media (max-width: 420px) {
  .settings-tabs a { flex-direction: column; gap: 4px; padding-inline: 4px; }
}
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
.tracking-origin { color: var(--muted); display: inline-flex; align-items: center; gap: 4px; }
.tracking-origin-manual { color: var(--hardware-ink); font-weight: 600; }
.tracking-origin svg { inline-size: 0.95em; block-size: 0.95em; flex: none; }
.settings-row small { color: var(--muted); display: block; padding-inline-start: 18px; overflow-wrap: anywhere; }
.repository-badges { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-inline-start: 8px; vertical-align: middle; font-size: 12px; }
.repository-badges .category-badge:not([data-domain]), .tag-option .category-badge {
  color: hsl(var(--category-hue, 0) 38% 25%); background: hsl(var(--category-hue, 0) 42% 92%);
}
.repository-save-status { color: var(--runtime-ink); font-size: 13px; }
.repository-save-status:empty { display: none; }
.repository-save-status[data-error] { color: var(--danger); }
.settings-row .repository-meta { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 0 12px; }
.repository-meta .repository-link { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; color: var(--muted); text-decoration: none; }
.repository-meta .repository-link:is(:hover, :focus-visible) { color: var(--ink); text-decoration: underline; }
.repository-link span { min-width: 0; }
.repository-icon { width: 1em; height: 1em; flex: none; }
.tracking-tags { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; margin: 0; padding: 0; border: 0; }
.tag-add > summary {
  display: flex; align-items: center; min-height: 32px; padding: 3px 9px;
  border: 1px solid var(--line); border-radius: 5px; list-style: none; font-size: 13px; color: var(--muted);
}
.tag-add > summary::-webkit-details-marker { display: none; }
.tag-add[open] > summary, .tag-add > summary:hover { color: var(--accent); border-color: var(--accent); }
.tag-picker {
  position: absolute; z-index: 5; inset-inline-start: 0; top: calc(100% + 5px);
  display: grid; gap: 10px; inline-size: min(36rem, 100%); padding: 12px;
  border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); box-shadow: 0 6px 18px var(--shadow);
}
.tag-picker-search { display: flex; gap: 8px; }
.tag-picker-search input { flex: 1; min-inline-size: 0; }
.tag-picker-options {
  display: flex; flex-wrap: wrap; align-content: flex-start; gap: 6px; margin: 0;
  max-block-size: min(12rem, 32vh); overflow-y: auto;
}
.tag-picker-options:empty, .tag-picker-options:has(> [hidden]):not(:has(> :not([hidden]))) { display: none; }
.tag-picker-options button, .tag-option {
  background: var(--surface); color: var(--ink); border: 1px solid transparent;
  min-height: 30px; padding: 2px; max-inline-size: 100%;
}
.tag-option { position: relative; display: flex; align-items: center; border-radius: var(--radius); cursor: pointer; font-size: 13px; }
.tag-option[hidden] { display: none; }
.tag-picker-options button:is(:hover, :focus-visible), .tag-option:is(:hover, :focus-within, :has(input:checked)) { border-color: var(--accent); }
.tag-picker-options button .repository-badges { margin: 0; }
.tag-picker-options .category-badge { padding-block: 4px; overflow-wrap: anywhere; }
.tag-option input:checked + .category-badge { color: var(--accent); background: var(--active); }
.tracking-tag { border: 1px solid var(--accent); font-size: 13px; color: var(--accent); background: var(--active); overflow-wrap: anywhere; }
.tracking-source { margin: 0; font-size: 14px; }
.repository-scope { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; color: var(--muted); font-size: 13px; }
.repository-scope-options {
  display: flex; max-inline-size: 100%; gap: 2px; padding: 2px;
  border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface);
}
.repository-scope-options label { position: relative; cursor: pointer; }
.repository-scope-options label span {
  display: grid; place-items: center; min-block-size: 30px; padding: 4px 9px;
  border-radius: 3px; text-align: center; line-height: 1.35;
}
.repository-scope-options label:hover span { background: var(--subtle); }
.repository-scope-options input:checked + span { color: var(--accent); background: var(--active); font-weight: 650; }
.repository-scope-options input:focus-visible + span { outline: 2px solid var(--focus); outline-offset: -2px; }
@media (forced-colors: active) {
  .repository-scope-options input:checked + span { outline: 1px solid Highlight; outline-offset: -1px; }
}
.settings-form { display: grid; gap: 10px; padding: 12px 16px; }
[data-paper-topic] + [data-paper-topic] { border-block-start: 1px solid var(--line); }
.award-dashboard { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 16px; font-size: 14px; font-variant-numeric: tabular-nums; overflow-anchor: none; }
.award-dashboard header, .award-settings > * { padding: 14px 16px; }
.award-dashboard header p, .award-update p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
.award-overview dl { display: grid; grid-template-columns: repeat(3, 1fr); margin: 0; }
.award-overview dl div + div { border-inline-start: 1px solid var(--line); padding-inline-start: clamp(12px, 3vw, 36px); }
.award-overview dt { font-size: 13px; color: var(--muted); }
.award-overview dd { margin: 2px 0 0; font-weight: 650; color: var(--accent); font-size: 26px; line-height: 1.2; }
.award-overview figure { margin: 18px 0 0; }
.award-overview figcaption { font-weight: 600; }
.award-overview ol { display: flex; align-items: end; list-style: none; margin: 4px 0 0; padding: 0; overflow-x: auto; }
.award-overview li { flex: 1 0 32px; text-align: center; font-size: 12px; }
.award-overview time { display: block; border-top: 1px solid var(--line); padding-top: 3px; color: var(--muted); }
.award-overview i { display: block; width: min(54%, 36px); min-height: 2px; margin: 3px auto 0; background: var(--accent); border-radius: 3px 3px 0 0; }
.award-columns { display: grid; grid-template-columns: minmax(0, 1fr) repeat(2, 6em); align-items: center; padding: 10px 16px; text-align: end; color: var(--ink); }
.award-columns > :first-child { text-align: start; overflow-wrap: anywhere; }
.award-head { padding-block: 7px; color: var(--muted); background: var(--page); font-size: 13px; grid-template-columns: minmax(0, 1fr) repeat(2, 84px); }
.award-dashboard [id] { scroll-margin-top: 16px; }
.award-dashboard header > div { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.award-dashboard .settings-search { width: min(100%, 19rem); }
.award-dashboard .settings-search :is(input,button), .award-pages :is(input,button) { height: 32px; min-height: 32px; padding: 3px 8px; font-size: 13px; }
.award-author > a { text-decoration: none; }
.award-author > a > :first-child { padding-left: 18px; position: relative; }
.award-author > a > :first-child::before { content: ""; position: absolute; left: 1px; top: 7px; width: 7px; height: 7px; border: solid var(--muted); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
.award-author > a[aria-expanded="true"] > :first-child::before { transform: rotate(45deg); }
.award-author small { display: block; font-size: 13px; color: var(--muted); }
.award-author strong { color: var(--accent); }
.award-author > a:hover { background: var(--page); }
.award-author > div { padding: 0 16px 14px 34px; overflow-wrap: anywhere; }
.award-author h4 { margin: 6px 0 3px; }
.award-author ul { margin: 0; padding: 0; list-style: none; color: var(--muted); font-size: 13px; }
.award-author li + li { margin-top: 5px; }
.award-pages, .award-pages form { display: flex; align-items: center; justify-content: center; gap: 6px; margin: 0; }
.award-pages { flex-wrap: wrap; gap: 4px 14px; padding: 5px 0; color: var(--muted); font-size: 13px; }
.award-pages :is(a,span) { padding: 6px 4px; }
.award-pages a { text-decoration: none; }
.award-pages a:hover { text-decoration: underline; }
.award-pages [aria-disabled] { color: var(--control); }
.award-pages input { width: 5em; }
.award-source > :first-child { display: grid; grid-template-columns: 8em 1fr; align-items: center; }
.award-source strong { color: var(--runtime-ink); }
.award-sources .settings-search { width: min(100%, 26rem); }
.award-sources .settings-search select { min-height: 32px; padding: 3px 6px; font-size: 13px; }
.award-sources .award-author li + li { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--subtle); }
.award-title { font-size: 14px; margin: 2px 0; color: var(--ink); }
.award-title a { color: inherit; }
.award-matched { color: var(--runtime-ink); }
.award-dashboard section[aria-busy="true"] { cursor: progress; }
.award-source i { height: 7px; border-radius: 2px; background: var(--runtime-ink); }
@media (max-width: 480px) {
  .award-dashboard header, .award-settings > *, .award-columns { padding-inline: 12px; }
  .award-columns { grid-template-columns: minmax(0, 1fr) repeat(2, 63px); }
  .award-overview dt { font-size: 12px; }
  .award-overview dd { font-size: 22px; }
  .award-overview li { flex-basis: 27px; font-size: 11px; }
  .award-source > :first-child { display: block; }
  .award-source i { display: block; margin-top: 4px; height: 4px; }
}
.award-settings form { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0; }
.award-settings label { cursor: pointer; font-size: 14px; }
.award-settings button[role="switch"] { flex: none; display: flex; align-items: center; justify-content: flex-start; width: 38px; min-height: 22px; height: 22px; padding: 3px; border: 0; border-radius: 12px; background: var(--control); }
.award-settings button[role="switch"]::after { content: ""; width: 16px; height: 16px; border-radius: 50%; background: white; }
.award-settings button[aria-checked="true"] { background: var(--accent); justify-content: flex-end; }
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
.watch-account-fields label { min-width: 0; font-size: 13px; }
.watch-account-fields input { width: 100%; }
.watch-channels { display: flex; flex-wrap: wrap; gap: 8px 20px; margin: 0; padding: 0; border: 0; }
.settings-form[data-watch-form] { row-gap: 12px; }
.watch-utilities { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.watch-utilities > .tracking-tags { position: static; flex: 1 1 15rem; }
.watch-utilities > .watch-channels { min-inline-size: 0; }
.watch-author-aliases { margin: 0; color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.watch-paper-fields { display: none; }
[data-watch-form]:has([name="arxivEnabled"]:checked:not(:disabled)) .watch-paper-fields { display: grid; }
.watch-note { font-size: 13px; }
.watch-note > textarea { font-size: 14px; }
@supports (field-sizing: content) {
  .settings-fields:has(.paper-terms) > label { grid-template-rows: auto 1fr; }
  .settings-form :is(.paper-terms, .tracking-note, .setup-input-field > textarea) {
    field-sizing: content; block-size: auto; min-block-size: 0; resize: none;
  }
  .settings-form .paper-terms { align-self: stretch; }
  .settings-form .paper-terms:placeholder-shown { min-block-size: calc(2lh + 2px); }
  .settings-form .tracking-note:placeholder-shown { block-size: calc(2lh + 18px); }
  .settings-form .setup-input-field > textarea { min-block-size: calc(1lh + 18px); }
}
.watch-form-organization [data-watch-author] { display: none; }
@media (max-width: 619px) {
  .watch-utilities { flex-direction: column; align-items: stretch; }
  .watch-utilities > .tracking-tags { position: relative; flex: none; }
}
.settings-save { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; }
.settings-save > .tracking-source { flex: 1 1 18rem; min-inline-size: 0; overflow-wrap: anywhere; color: var(--muted); }
.settings-save button:last-child { margin-inline-start: auto; }
.settings-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-inline-start: auto; }
.settings-actions button:last-child { margin-inline-start: 0; }
.model-heading { justify-content: flex-start; gap: 4px 10px; }
.model-heading .model-summary { min-inline-size: 0; padding-block: 2px; font-size: 13px; overflow-wrap: anywhere; }
.settings-list.model-form { max-inline-size: 680px; gap: 14px; padding: 16px; }
.setup-form { display: grid; gap: 16px; }
.setup-form h3 { margin: 0 0 6px; font-size: 16px; }
.setup-form .settings-help { margin: 0; }
.setup-inputs { gap: 16px; padding: 16px; }
.setup-inputs > * + * { border-top: 0; }
.setup-input-field { display: grid; gap: 6px; min-inline-size: 0; }
.setup-input-field > label { font-weight: 600; }
.setup-input-field small { color: var(--muted); font-size: 13px; line-height: 1.5; }
.setup-input-actions { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 16px; }
.setup-input-notes { flex: 1 1 18rem; min-inline-size: 0; }
.setup-input-notes small { display: block; }
.setup-input-actions > button { min-inline-size: 6rem; margin-inline-start: auto; }
@media (max-width: 480px) {
  .setup-input-actions > button { inline-size: 100%; min-block-size: 44px; }
}
.setup-status:empty { display: none; }
.setup-options { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 6px 16px; }
.setup-options:empty { display: none; }
.setup-keyword-group { grid-column: 1 / -1; min-inline-size: 0; margin: 0; padding: 0; border: 0; }
.setup-keyword-group + .setup-keyword-group { margin-block-start: 6px; }
.setup-keyword-group legend { max-inline-size: 100%; padding: 0; margin-block-end: 4px; font-weight: 650; overflow-wrap: anywhere; }
.setup-keyword-choices { display: grid; gap: 4px; }
.setup-option { align-items: flex-start; min-width: 0; padding-block: 3px; overflow-wrap: anywhere; }
.setup-option input { flex: 0 0 auto; margin-top: 3px; }
.setup-option small, .setup-paper-list small { display: block; color: var(--muted); line-height: 1.5; }
.setup-option-evidence { margin-inline-start: 25px; overflow-wrap: anywhere; }
.setup-option-evidence small { display: block; color: var(--muted); }
.setup-option small, .setup-option-evidence small { padding-inline-start: 0; }
.setup-evidence p + p { margin-top: 6px; }
.setup-paper-heading { margin: 8px 0 0; font-size: 14px; }
.setup-paper-list { display: grid; gap: 8px; list-style: none; margin: 0; padding: 0; overflow-wrap: anywhere; }
.setup-paper-list small { padding-inline-start: 0; }
.model-form > * + * { border-top: 0; }
.model-form [hidden] { display: none; }
.model-key-field { display: grid; gap: 4px; min-width: 0; }
.model-key-heading { display: flex; align-items: baseline; gap: 8px; }
.model-key-status { color: var(--runtime-ink); font-size: 13px; }
.model-form [name="apiKey"]::placeholder { color: var(--muted); opacity: 1; }
.model-form [data-model-status] { flex: 1 1 6em; min-inline-size: 0; overflow-wrap: anywhere; }
.settings-candidate { padding: 14px 16px; overflow-wrap: anywhere; }
.candidate-author-position { display: inline-block; margin-inline-start: 6px; font-size: .8rem; font-weight: 400; white-space: nowrap; }
.watch-candidate-form { margin-block-start: 6px; }
.settings-empty { color: var(--muted); padding-block: 10px; }
@media (min-width: 620px) { .settings-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (min-width: 860px) {
  .settings-sidebar { position: sticky; top: 16px; }
  .settings-tabs { grid-template-columns: minmax(0, 1fr); }
  .settings-tabs a { justify-content: flex-start; }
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
.topic-control > details > summary::-webkit-details-marker { display: none; }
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

.agent-launch, .agent-preview, .agent-search {
  position: fixed; inset: auto max(18px, env(safe-area-inset-right)) max(18px, env(safe-area-inset-bottom)) auto;
  margin: 0;
}
.agent-launch {
  z-index: 4; display: grid; place-items: center; inline-size: 52px; block-size: 52px; padding: 0;
  border-radius: 50%; box-shadow: 0 4px 14px var(--shadow);
}
.agent-bubble { position: relative; width: 21px; height: 17px; border: 1.5px solid currentColor; border-radius: 7px; }
.agent-bubble::after {
  content: ''; position: absolute; inset: auto auto -4px 3px; width: 5px; height: 5px;
  background: var(--accent); border-block-end: 1.5px solid currentColor; border-inline-start: 1.5px solid currentColor;
  transform: skewY(-32deg);
}
.agent-preview {
  z-index: 4; visibility: hidden; pointer-events: none;
  bottom: calc(max(18px, env(safe-area-inset-bottom)) + 62px);
  width: max-content; max-width: min(270px, calc(100% - 36px));
  padding: 10px 13px; border: 1px solid var(--line); border-radius: 10px;
  background: var(--surface); box-shadow: 0 5px 16px var(--shadow); font-size: 13px;
}
.agent-preview strong { display: block; color: var(--accent); font-size: 13px; }
.agent-preview span {
  display: -webkit-box; overflow: hidden; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  line-height: 1.45; overflow-wrap: anywhere;
}
.agent-launch:focus-visible + .agent-preview { visibility: visible; }
@media (hover: hover) { .agent-launch:hover + .agent-preview { visibility: visible; } }
.agent-preview:has(+ .agent-search:popover-open) { visibility: hidden; }
body:has(.agent-launch) main { padding-block-end: 88px; }
.agent-search {
  bottom: calc(max(18px, env(safe-area-inset-bottom)) + 62px);
  width: min(var(--agent-panel-width, clamp(280px, var(--agent-free-width, 0px), 400px)), calc(100% - 36px));
  height: min(var(--agent-panel-height, 590px), calc(100dvh - 98px));
  padding: 0; overflow: hidden; border: 1px solid var(--line); border-radius: 16px;
  color: var(--ink); background: var(--surface); box-shadow: 0 12px 36px var(--shadow);
}
.agent-search:popover-open { display: grid; grid-template-rows: auto minmax(0, 1fr) auto auto; }
@media (prefers-reduced-motion: no-preference) {
  .agent-search.agent-enter:popover-open { animation: agent-open 150ms ease-out; }
  @keyframes agent-open { from { opacity: 0; transform: translateY(6px); } }
}
.agent-heading {
  display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 10px 6px 14px;
  background: var(--active); border-bottom: 1px solid var(--line);
}
.agent-heading h2 { margin: 0; font-size: 16px; color: var(--accent); }
.agent-resize {
  position: absolute; z-index: 1; touch-action: none;
}
.agent-resize[data-agent-resize-edge="top"] { inset: 0 0 auto 14px; height: 8px; cursor: ns-resize; }
.agent-resize[data-agent-resize-edge="left"] { inset: 14px auto 0 0; width: 8px; cursor: ew-resize; }
.agent-resize[data-agent-resize-edge="corner"] {
  inset: 0 auto auto 0; width: 14px; height: 14px; min-height: 0; padding: 0;
  background: transparent; border: 0; cursor: nwse-resize;
}
.agent-resize[data-agent-resize-edge="corner"]:not(:disabled):active { background: transparent; }
.agent-resize:focus-visible { outline-offset: -2px; }
.agent-collapse {
  display: grid; place-items: center; flex: none; min-height: 30px; width: 32px; padding: 0;
  border-color: transparent; color: var(--accent); background: transparent;
}
.agent-collapse span { width: 12px; border-top: 2px solid currentColor; }
.agent-collapse:hover { background: var(--surface); }
.agent-context { display: flex; flex-wrap: wrap; gap: 2px 8px; }
.agent-context .edition-date { margin-inline-start: 0; }
.agent-thread { min-inline-size: 0; overflow: auto; overscroll-behavior: contain; padding: 18px; font-size: 14px; scrollbar-width: thin; }
.agent-status { margin: 0 18px 8px; color: var(--danger); font-size: 13px; }
.agent-welcome { padding-block: 8px; }
.agent-welcome p { margin: 0; }
.agent-welcome p:first-child { margin-bottom: 4px; font-size: 18px; font-weight: 650; }
.agent-welcome p + p { color: var(--muted); }
.agent-message {
  width: fit-content; max-width: 91%; margin: 0 0 12px auto; padding: 8px 12px; border-radius: 12px 12px 4px 12px;
  background: var(--active); white-space: pre-wrap; overflow-wrap: anywhere;
}
.agent-reply { margin: 0 0 18px; overflow-wrap: anywhere; }
.agent-reply:last-child { margin-bottom: 0; }
.agent-reply > p { margin: 0 0 5px; }
.agent-results p, .agent-activity, .agent-activity-status { color: var(--muted); }
.agent-thread > div + div { margin-top: 18px; }
.agent-activity, .agent-reply > .agent-activity-status { margin: 0 0 10px; font-size: 13px; }
.agent-sources { margin-top: 8px; color: var(--muted); font-size: 13px; }
.agent-sources summary, .agent-activity summary { width: fit-content; cursor: pointer; }
.agent-sources summary:hover, .agent-activity summary:hover { color: var(--accent); }
.agent-activity ol { margin: 6px 0 0; padding: 4px 0 0; border-top: 1px solid var(--line); list-style: none; }
.agent-activity li { display: flex; justify-content: space-between; gap: 10px; padding-block: 3px; }
.agent-tool-status { flex-shrink: 0; }
.agent-turn-error { color: var(--danger); }
.agent-retry { margin-inline-start: 4px; padding: 2px 8px; min-height: 28px; font-size: 13px; }
.agent-change { margin-block: 0 10px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 6px; }
.agent-change details { margin-block: 4px; }
.agent-change ul { margin-block: 4px 6px; padding-inline-start: 1.3em; }
.agent-change li { white-space: pre-wrap; }
.agent-change p { margin: 4px 0 0; color: var(--muted); }
.agent-change-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 6px; margin-block-start: 8px; }
.agent-answer { line-height: 1.65; }
.agent-answer-plain { white-space: pre-wrap; }
.agent-answer :is(p, ol, ul, pre, blockquote, .agent-table-scroll) { margin: 0 0 .7em; }
.agent-answer :is(h1, h2, h3, h4, h5, h6) { margin: 1.05em 0 .35em; line-height: 1.35; font-size: 1.05em; }
.agent-answer :is(h1, h2) { font-size: 1.16em; }
.agent-answer > :first-child { margin-top: 0; }
.agent-answer ol, .agent-answer ul { padding-inline-start: 1.4em; }
.agent-answer li + li { margin-block-start: .28em; }
.agent-answer blockquote { background: var(--subtle); border-radius: 5px; padding: .6em .75em; color: var(--muted); }
.agent-answer blockquote > :last-child { margin-bottom: 0; }
.agent-answer code { font-size: .91em; background: var(--subtle); border-radius: 4px; padding: .12em .28em; }
.agent-answer pre { max-width: 100%; overflow-x: auto; background: var(--subtle); border-radius: 5px; padding: .65em .8em; }
.agent-answer pre code { padding: 0; overflow-wrap: normal; }
.agent-table-scroll { max-inline-size: 100%; overflow-x: auto; }
.agent-answer table { inline-size: 100%; border-collapse: collapse; }
.agent-answer th, .agent-answer td { border: 1px solid var(--line); padding: .25em .6em; text-align: start; }
.agent-answer th { background: var(--subtle); }
.agent-citation { white-space: nowrap; }
.agent-math-display { display: block; max-width: 100%; overflow-x: auto; }
.agent-results { margin: 8px 0; padding: 0; list-style: none; }
.agent-results li { padding-block: 9px; border-top: 1px solid var(--line); }
.agent-results a { font-weight: 650; }
.agent-results p { margin: 2px 0 0; }
.agent-composer {
  --agent-send-hit: 2.5em;
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px;
  margin: 0 12px 12px; padding: 7px; border: 1px solid var(--line); border-radius: 12px;
  font-size: .875rem; line-height: 1.5;
}
.agent-composer.is-multiline { grid-template-columns: minmax(0, 1fr); }
.agent-composer:focus-within { border-color: var(--focus); }
.agent-composer textarea {
  field-sizing: content; width: 100%; min-height: 1lh; max-height: 6lh;
  padding: 0 .4em; white-space: pre-wrap; overflow-wrap: anywhere;
  overflow: hidden auto; resize: none; border: 0;
}
.agent-composer textarea:placeholder-shown { max-height: 1lh; overflow: hidden; }
.agent-composer textarea::placeholder { white-space: nowrap; text-overflow: ellipsis; }
.agent-composer textarea:focus-visible { outline: none; }
.agent-composer button,
.agent-composer button:not(:disabled):active { background: transparent; border-color: transparent; }
.agent-composer button {
  display: grid; place-items: center; justify-self: end; width: var(--agent-send-hit); height: var(--agent-send-hit);
  min-height: 0; padding: 0; font: inherit;
}
.agent-composer button span {
  position: relative; width: 2em; height: 2em; border-radius: .5em;
  color: var(--surface); background: var(--accent);
}
.agent-composer button span::before, .agent-composer button span::after { content: ''; position: absolute; }
.agent-composer button span::before {
  top: .64em; left: 50%; width: .56em; height: .56em;
  border-top: .11em solid; border-left: .11em solid; transform: translateX(-50%) rotate(45deg);
}
.agent-composer button span::after { top: .64em; left: 50%; height: .75em; border-left: .11em solid; transform: translateX(-50%); }
.agent-composer button[data-agent-running] span::before { inset: 32%; width: auto; height: auto; border: 0; background: currentColor; transform: none; border-radius: 1px; }
.agent-composer button[data-agent-running] span::after { content: none; }
.agent-composer button:disabled span { color: var(--muted); background: var(--subtle); }
.collection-notice { margin-block-end: 8px; }
.list-batch { position: relative; margin: 0 0 10px; min-width: 0; }
.list-batch:has(> .actions:not([hidden])) {
  position: sticky; inset-block-start: 0; z-index: 3;
  padding-block: 8px; margin-block-end: 2px; background: var(--page);
}
.list-batch:first-child:has(> .actions:not([hidden])) { margin-block-start: -8px; }
.list-batch:has(> .actions[hidden]):has(> .status:empty) { margin: 0; }
.list-batch .status { margin: 3px 0 0; font-size: 13px; }
.batch-count, #batch-selection button {
  padding: 0 8px; border: none; background: transparent; color: var(--muted); font-size: 13px;
}
.batch-count { margin-inline-start: auto; font-weight: 600; }
.batch-count::after {
  content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 2px 3px 9px;
  border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg);
}
.batch-count[aria-expanded="true"]::after { transform: rotate(225deg); margin-bottom: 0; }
#batch-selection {
  flex: 0 0 100%; min-inline-size: 0; max-block-size: min(9rem, 22dvh);
  overflow-y: auto; overscroll-behavior: contain; margin: 0; padding: 0; list-style: none;
  border: 1px solid #b9b9c1; border-radius: var(--radius); background: var(--surface);
  box-shadow: 0 2px 3px #2423290a, 0 6px 12px -5px var(--shadow);
  counter-reset: selection;
}
#batch-selection li {
  display: flex; align-items: center; padding-inline-end: 4px; overflow-wrap: anywhere;
  counter-increment: selection;
}
#batch-selection li + li { border-top: 1px solid var(--subtle); }
#batch-selection li:has(a:hover) { background: var(--page); }
#batch-selection li:has(a[aria-current="location"]) {
  background: #f2d9cd; box-shadow: inset 3px 0 var(--accent); color: var(--accent); font-weight: 600;
}
#batch-selection a {
  flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 10px;
  padding: 6px 12px; color: inherit; text-decoration: none; outline-offset: -2px;
}
#batch-selection a::before {
  content: counter(selection, decimal-leading-zero) / "";
  flex: none; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums;
}
#batch-selection a:is(:hover, :focus-visible) { color: var(--accent); text-decoration: underline; }
#batch-selection button { flex: none; width: 32px; min-height: 30px; font-size: 18px; }
.batch-count:hover, #batch-selection button:hover { background: var(--active); color: var(--accent); }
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
.feed-entry[tabindex="-1"]:focus { outline: 2px solid var(--accent); outline-offset: -2px; }
.cardTitle { display: flex; align-items: flex-start; gap: 4px; }
.entry-select { display: grid; place-items: center; width: 36px; min-height: 36px; flex: none; cursor: pointer; }
.feed-heading { min-width: 0; flex: 1; }
.feed-entry > :not(.cardTitle) { margin-inline-start: 40px; }
.feed-entry.read-only-entry > :not(.cardTitle) { margin-inline-start: 0; }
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
.paper-credits dt { color: var(--ink); font-weight: 650; }
.paper-credits dd { margin: 0; overflow-wrap: anywhere; }
.paper-credit-name { color: var(--ink); font-weight: 650; }
.paper-credit-award, .paper-credit-institution {
  border-radius: 3px;
  padding: 1px 4px;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}
.paper-credit-award { color: var(--ink); background: #fff4bf; font-weight: 650; }
.paper-credit-institution { color: #334a35; background: #e8efdf; font-weight: 700; }
.project-organization { color: color-mix(in srgb, var(--ink) 55%, var(--muted)); font-weight: 600; }
.project-organization a { color: inherit; text-decoration-color: var(--control); text-underline-offset: 2px; }
.paper-credit-note a { text-decoration-thickness: 1px; }
.detail-credits { margin: 0 0 8px; font-size: 14px; }
.feed-text { text-wrap: pretty; overflow-wrap: anywhere; }
.feed-work { min-width: 0; }
.feed-text p { margin: 8px 0; white-space: pre-line; overflow-wrap: anywhere; }
.feed-text h3 { margin: 8px 0 0; font-size: 15px; }
.feed-background { margin: 14px 0 0; padding: 10px 14px; border-radius: 7px; background: var(--subtle); color: var(--muted); font-size: 14px; }
.feed-background h3 { margin: 0; color: var(--ink); }
.feed-background p { margin-block: 4px; }
.feed-background + .feed-work { margin-top: 16px; }
.feed-figure { margin: 14px 0 10px; }
.figure-preview {
  display: block; width: fit-content; max-width: 100%; cursor: zoom-in;
  border: 1px solid var(--line); border-radius: 7px; overflow: hidden;
}
.figure-preview:hover { border-color: var(--control); }
.figure-preview img { display: block; width: auto; max-width: 100%; height: auto; max-height: 320px; object-fit: contain; object-position: left center; }
.feed-figure figcaption { margin-top: 4px; color: var(--muted); font-size: 12px; }
.feed-figure figcaption a { color: inherit; text-underline-offset: 2px; }
.figure-viewer {
  padding: 12px; max-width: 96vw; max-height: 96dvh; border: 0; border-radius: 9px;
  color: var(--ink); background: var(--surface);
}
.figure-viewer::backdrop { background: rgb(20 20 24 / 66%); }
.figure-viewer img { display: block; max-width: 100%; width: auto; height: auto; max-height: calc(96dvh - 84px); object-fit: contain; cursor: zoom-out; }
.figure-viewer > div { display: flex; align-items: center; justify-content: end; gap: 18px; margin-top: 10px; font-size: 14px; }
.figure-viewer button { min-height: 34px; }
.feed-work > :first-child { margin-block-start: 0; }
.feed-footer { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 14px; margin-top: 10px; }
.feed-footer .entry-labels { margin: 0 0 0 auto; }
.feed-footer .label-picker { inset-inline: auto 0; }
.feed-sources ul { display: flex; flex-wrap: wrap; gap: 4px 12px; list-style: none; margin: 0; padding: 0; min-width: 0; }
.entry-labels, .applied-labels { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.entry-labels { position: relative; margin-block: 4px 0; }
:is(.entry-labels, .tracking-tags) .chip { display: inline-flex; align-items: center; min-height: 30px; padding: 4px 8px; border-radius: var(--radius); }
.label-text { color: var(--accent); background: var(--surface); border: 1px solid var(--control); font-size: 13px; overflow-wrap: anywhere; }
a.label-text { text-decoration: none; }
a.label-text:hover { background: var(--active); text-decoration: underline; }
.label-chip-group { display: inline-flex; position: relative; min-width: 0; max-width: 100%; }
.label-chip-remove {
  position: absolute; z-index: 1; inset-block-start: -10px; inset-inline-end: -6px;
  min-height: 22px; width: 22px; padding: 0; line-height: 1;
  opacity: 0; pointer-events: none;
}
.label-chip-group:is(:hover, :focus-within) .label-chip-remove { opacity: 1; pointer-events: auto; }
@media (hover: none) {
  .entry-labels:has(.label-add[open]) .label-chip-remove { opacity: 1; pointer-events: auto; }
  .tracking-tags:has([data-tracking-tag-add][open]) .label-chip-remove { opacity: 1; pointer-events: auto; }
}
.label-picker { inline-size: min(36rem, calc(100vw - 5rem)); }
.batch-label-add .label-picker { inline-size: min(36rem, 100%); max-block-size: 65dvh; overflow-y: auto; }
.batch-label-add summary { color: var(--accent); }
.label-picker [data-empty-labels] { margin: 0; font-size: 13px; }
.entry-labels [role="status"] { flex-basis: 100%; color: var(--danger); font-size: 14px; }

.detail-page { --shell: 1110px; --paper-action-width: 7.25rem; }
.page-title { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px 20px; align-items: start; margin-bottom: 8px; }
.page-title h1 { margin: 0; overflow-wrap: anywhere; text-wrap: wrap; }
.page-title > .paper-actions { align-self: center; }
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
.paper-attribution > :is(.detail-credits, p) { margin: 0; }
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
.paper-revision :is(.section-text, .entry-section > p, .detail-credits) { max-inline-size: none; }
.section-text p, .entry-section > p, .comment p, .comment blockquote { white-space: pre-line; overflow-wrap: anywhere; }
.section-text p, .entry-section > p { margin: 8px 0; }
.section-text p + p { margin-top: 12px; }
.abstract-pair { margin-block: 12px; }
.abstract-pair + .abstract-pair { margin-block-start: 20px; }
.abstract-pair p { margin: 0; overflow-wrap: anywhere; }
.abstract-pair p[lang="zh-CN"] { margin-block-start: 5px; color: var(--muted); }
.section-text .katex-display, .feed-text .katex-display { overflow-x: auto; padding-block: 4px; white-space: normal; }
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
  .detail-page:has(> .paper-meta) .page-title:not(:has(> .paper-actions)) { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .detail-page:has(> .paper-meta) .page-title > .archive-actions { max-width: none; gap: 6px 12px; }
  .feed-text { font-size: 15px; }
  .section-heading { flex-wrap: wrap; }
  .section-actions button, .drawer-heading button { min-height: 40px; }
}
@media (max-width: 859px) {
  .filters:has(.filter-toggle:not([hidden])) .filter-primary {
    grid-template-columns: minmax(0, 1fr) auto; padding-block: 10px; gap: 8px;
  }
  .filter-toggle { display: block; min-height: 44px; min-width: 76px; font-weight: 650; }
  .filter-search > span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .filter-primary input[type="search"] { min-height: 44px; font-size: 16px; }
  .filters:has(.filter-toggle[aria-expanded="false"]:not([hidden])) :is(.filter-kind, .filter-actions, .tag-filter, .filter-more) { display: none; }
  .filters:has(.filter-toggle:not([hidden])) .filter-kind { grid-column: 1 / -1; }
  .filter-toggle[aria-expanded="false"] + .selected-filters:not(:empty) {
    grid-column: 1 / -1; display: flex; gap: 6px; overflow-x: auto; padding: 4px; margin: -4px;
  }
  .selected-filters button { flex: none; padding-inline: 8px; font-size: 13px; }
  .tag-filter .filter-checkbox { min-height: 40px; overflow-wrap: anywhere; }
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
