# Launch notes for `tidy`

`tidy` is a small command-line tool that cleans up a downloads folder. We need a
short quickstart page for people trying it for the first time. This document is
the only source of truth; do not research or invent behavior.

## Product facts

- `tidy scan <dir>` lists files older than 30 days. It changes nothing.
- `tidy move <dir> --to <archive>` moves those files into the archive folder.
- `tidy undo` reverses the most recent move. Only one level of undo is kept.
- `--days <n>` overrides the 30-day threshold on `scan` and `move`.
- `--dry-run` makes `move` print what it would do without doing it.
- Hidden files are always skipped.
- If a file with the same name is already in the archive, `move` leaves the
  source file where it is and reports it. Nothing is ever overwritten.
- `tidy undo` with no earlier move prints "nothing to undo" and exits 0.

## What to produce

1. A **command reference**: a Markdown table with one row per command, giving
   what it does and which flags it accepts. It can be written from the product
   facts alone.
2. A **troubleshooting FAQ**: at least three questions and answers about
   surprising behavior (skipped files, name clashes, undo limits). It can also
   be written from the product facts alone.
3. A **quickstart page**: at most 300 words, assembled from the finished command
   reference and the finished FAQ. It shows a safe first run, then links the
   reader to both by section heading. It must agree with them.

Every deliverable is Markdown text returned inline. No code, files,
repositories, or web research are needed.
