---
name: vue
description: >-
  Dan's default Vue preferences for component structure, styling, and packages. Use
  for Vue work where repository instructions and established patterns leave a choice.
tagline: Personal Vue defaults, subordinate to repository conventions
last-updated: 2026-11-30
autoload:
  tools:
    - read
    - write
    - edit
  extensions:
    - .vue
---

## Scope

These are gap-filling preferences, not migration instructions. Written repository
rules and consistent existing patterns win. Apply defaults within the requested
work; do not add unrelated tooling, dependencies, cleanup, or restructuring.

## Organisation and components

- Prefer consistent seams and deep, cohesive modules with simple interfaces over
  splitting code to meet file-size or file-count targets.
- For a new project without an established layout, prefer `src/frontend/`.
- Prefer `<script setup lang="ts">`, followed by `<template>` and then
  `<style scoped>` when those sections are needed. Do not add empty sections.
- Keep imports at the top. Comments explain non-obvious decisions, not the code's
  literal steps; prefer ASCII in code comments unless the content needs Unicode.
- Treat 88 columns as a formatting target, not a hard limit. Readability and the
  repository's formatter take precedence.

## Styling and UI components

Show, don't tell, on existing screens and new ones alike. Remove unnecessary copy
before shortening it; prefer visual hierarchy, previews, and direct feedback over
explanatory text. Default to icon-only buttons in roughly 95% of cases, with
accessible names and hover/focus tooltips. Keep visible labels when icons would be
ambiguous or consequential actions need explicit wording. Preserve essential
errors and recovery guidance; usability and accessibility beat the percentage.

- Prefer regular CSS classes over Tailwind in a new project. Continue using
  Tailwind when the repository already uses it.
- UI component libraries are allowed; a preference for CSS classes is not a ban
  on component libraries.
- When shadcn-vue is deliberately chosen, its Tailwind dependency is an explicit
  exception to the CSS default. Do not introduce it or Tailwind automatically.

## Packages and checks

When the capability is needed and the project has no existing choice, prefer:

- `vue-router` for routing.
- `pinia` for state management.
- `vue-toastification` for toast notifications.
- `vue3-spinners` for spinners.

Reuse facilities already provided by the project or its chosen component library
rather than adding another package for the same capability.

Prefer Prettier, ESLint, and vue-tsc when setting up checks as part of the task.
Use existing project commands first. Do not add or replace a `check` script or
Makefile recipe merely because this skill was loaded.
