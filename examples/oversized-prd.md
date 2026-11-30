# `tidy` launch kit

We are launching the `tidy` command-line tool. This PRD covers three outcomes. All deliverables are
Markdown text returned inline: no code, files, repositories, or web research.

## Product facts

- `tidy scan <dir>` lists files older than 30 days. It changes nothing.
- `tidy move <dir> --to <archive>` moves those files into the archive folder.
- `tidy undo` reverses the most recent move. Only one level of undo is kept.
- `--days <n>` overrides the 30-day threshold on `scan` and `move`.
- `--dry-run` makes `move` print what it would do without doing it.
- Hidden files are always skipped.
- If a file with the same name is already in the archive, `move` leaves the source file in place and reports it. Nothing is ever overwritten.

## Outcomes

1. **User documentation.** First-time users need enough documentation to use tidy safely. Which
   pages that takes is not decided: deciding the set of pages, from the product facts, is part of
   this outcome, and each page is then written separately. Expect a small set (two or three
   short pages).
2. **Launch announcement.** A short announcement (at most 150 words) saying what tidy does and
   that it never overwrites files. It does not depend on the documentation.
3. **Support replies.** Three canned replies for the support team (hidden files, name clashes,
   undo). Each reply must point to the documentation page that covers it, so these are written
   after the documentation is verified.

## Scope

Documentation and launch copy only, all inline Markdown. The product facts are the only source of truth.

## Deliverables

The verified documentation pages, the announcement, and the three support replies.

## Acceptance criteria

- The documentation pages together cover all three commands, every flag, hidden files, name clashes and the undo limit.
- The announcement is at most 150 words and states that tidy never overwrites files.
- Each of the three support replies names the documentation page that covers its topic.
- Every statement in every deliverable is traceable to the product facts.
