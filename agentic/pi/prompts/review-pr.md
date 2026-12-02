---
description: Review a PR without submitting the review
argument-hint: "<pr-number>"
---
Please review PR #$1. Add line-level comments only for actionable errors, mistakes,
or concrete warnings about risks in the changes. Don't post general notes, praise,
style nits, or optional suggestions as GitHub comments; keep those here in chat.
If there are no actionable findings, don't add any GitHub comments. Don't submit
the review yet. Write a summary of what the PR is trying to do to me here in the chat.

If the PR implements anything visual, like updating the frontend or updating an
application, then you should start up a test application for me to test. If you open a
test application then make sure that it's clearly marked which PR it belongs to, visible
when cmd+tabbing.

You should write a checklist for me here in the chat of things I need to check, related
to the PR. You should check all of the items in the checklist that you're able to check,
and ask me to check any items that you're not able to check.

When we're done with the review, stop and delete any test applications you created
during the review, including their temporary files and resources. Closing them is not
enough. Only delete resources you created for this review; preserve pre-existing apps
and data.
