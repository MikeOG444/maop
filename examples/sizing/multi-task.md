# `tidy` documentation set

Three Markdown pages for the `tidy` command-line tool, specified completely below.

## Delivery

Each page is owned, reviewed and published by a different team on its own schedule, so each page
is a separate assignment, verified on its own against its own criteria. The command reference and
the FAQ are independent of each other. The quickstart may only be written from the verified
command reference and FAQ, because it summarizes them.

## Product facts

- `tidy scan <dir>` lists files older than 30 days and changes nothing.
- `tidy move <dir> --to <archive>` moves those files into the archive folder.
- `tidy undo` reverses the most recent move; only one level is kept.
- `--days <n>` overrides the threshold; `--dry-run` makes move print without moving.
- Hidden files are always skipped; name clashes leave the source in place and are reported.

## Scope

Documentation only: three Markdown pages returned inline. The product facts are the only source.

## Deliverables

1. Command reference: a table with one row per command, its purpose and flags.
2. Troubleshooting FAQ: at least three questions covering hidden files, name clashes and undo.
3. Quickstart: at most 300 words, a safe first run, linking to the other two pages by heading.

## Acceptance criteria

- The command reference has exactly one row for each of scan, move and undo, with their flags.
- The FAQ has at least three questions covering hidden files, name clashes and the undo limit.
- The quickstart is at most 300 words and refers to the other two pages by their headings.
- Every statement is traceable to the product facts.
