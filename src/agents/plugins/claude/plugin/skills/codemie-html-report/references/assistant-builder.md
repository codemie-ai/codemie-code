# Pages for codemie-assistant-builder

Read this only when the codemie-assistant-builder skill invoked this one. Everything in SKILL.md still
holds; this adds what the builder's results page needs. For the placeholder rules and the order of the
scripts (write the source, inject, build), read `analytics.md`; they apply here unchanged.

- **Placeholder.** The page's one data variable is `/*__DATA:builder-results__*/`, for example
  `const RESULTS = /*__DATA:builder-results__*/;`.
- **Data folder.** `<ws>/final-report/data`, which holds `builder-results.json`. The caller names the
  file; its fields are the file itself, so read them from it and render nothing it does not contain.
- **Publishing.** The builder owns publishing: skip Step 5 and ask no publish question.
- **Rendering rule.** Every string from `builder-results.json` is written with `textContent` or created
  text nodes, never with `innerHTML`, `insertAdjacentHTML` or markup built from strings. Only numbers and
  the five verdict values (`pass`, `fail`, `error`, `blocked`, `not_graded`) may select classes.
