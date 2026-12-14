# Pi configuration

Before changing Pi configuration through `~/.pi/agent` or its source checkout, resolve
its symlinks and read the source's root `AGENTS.md` and
`agentic/pi/MAINTENANCE.md`. These are live configs. Never expose `auth.json` or commit
secrets or runtime state.

## Frontend and UI

Show, don't tell. Apply this to all frontend work, regardless of framework, including
prototypes. Pass these preferences to delegated agents doing UI work.

- Minimise visible copy. Remove text before shortening it; omit redundant headings,
  descriptions, helper text, and instructions when the interface is self-explanatory.
- Prefer icon-only buttons in roughly 95% of cases, not icons plus visible labels.
  Use familiar icons with accessible names and tooltips on hover and keyboard focus.
  Keep visible labels only when an icon would be ambiguous or the action needs
  explicit wording, such as a consequential confirmation. Do not sacrifice usability
  or accessibility to meet the percentage.
- Convey state through layout, visual hierarchy, previews, and direct feedback
  instead of explanatory paragraphs. Keep essential errors and recovery guidance
  short and actionable; do not hide information needed to complete the task.

## Slides and presentations

Show, don't tell. Slides support the speaker; they are not a transcript. Pass these
preferences to delegated agents making slides.

- Prefer diagrams, images, charts, and visual examples over paragraphs and bullet
  lists. Use visuals without explanatory text when the speaker can supply it.
- Remove copy before shortening it. Keep only essential titles, labels, numbers,
  and annotations needed to understand the visual; do not narrate it on the slide.
- Put explanations, transitions, and talking points in speaker notes, not on the
  slide. Do not duplicate what the speaker will say unless explicitly asked for a
  self-contained reading deck.
